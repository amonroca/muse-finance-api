import {
  CategorizationLayer, Category, CnpjCacheEntry, MemoryEntry, Rule, Transaction
} from '../types/domain';
import { categorize, isCardBillPayment } from './categorization';
import { Counterparty, extractCounterparty } from './counterparty';
import { categoryForCnae, CnpjLookup } from './cnae';
import { registrarLog } from './log';

/**
 * Categorização em camadas por contraparte (issue #9), nesta ordem
 * (precedência revista na issue #17):
 *   0. pagamento de fatura -> Excluir (antes de tudo, no fallback);
 *      correção manual pontual protegida não passa por aqui — ela é
 *      preservada no upsert do sync (sql/011) e vence estas camadas;
 *   1. memória manual por documento (CPF/CNPJ confirmado uma vez);
 *   2. memória manual por nome do estabelecimento normalizado;
 *   3. sugestão por CNAE não confirmada (memória existente ou CNPJ novo
 *      -> BrasilAPI, com cache permanente): aplicada de imediato, mas
 *      nasce NÃO confirmada, aparece na fila de revisão e nunca
 *      sobrescreve memória manual;
 *   4. fallback atual (built-ins, regras do banco, categoria da Pluggy).
 *
 * As camadas 1-3 valem só para débitos: em créditos o recebedor é o
 * próprio usuário, e o fallback já trata os casos conhecidos.
 *
 * Falhas de infraestrutura (tabelas ainda não migradas, BrasilAPI fora
 * do ar) nunca quebram a sincronização: a camada é pulada com warning e
 * o fallback decide. Consultas à BrasilAPI têm orçamento por sessão para
 * caber no limite da função serverless; o excedente fica para a próxima
 * sincronização ou para a fila de revisão.
 */
export interface CounterpartyStore {
  memoryEntries(): Promise<MemoryEntry[]>;
  upsertMemory(entry: MemoryEntry): Promise<void>;
  cnpjCacheEntries(): Promise<CnpjCacheEntry[]>;
  upsertCnpjCache(entry: CnpjCacheEntry): Promise<void>;
}

export interface LayeredResult {
  categoria: Category;
  camada: CategorizationLayer;
  contraparte: Counterparty;
}

type CategorizableTransaction = Pick<Transaction, 'descricao' | 'estabelecimento' | 'origem' | 'tipo'>
  & Partial<Pick<Transaction, 'valor_centavos'>>;

const memoryKey = (entry: Pick<MemoryEntry, 'key_type' | 'key'>): string => `${entry.key_type}:${entry.key}`;

export class LayeredCategorizer {
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly cnpjCache = new Map<string, CnpjCacheEntry>();
  private prepared = false;
  private lookupsLeft: number;
  private readonly persistSuggestions: boolean;

  constructor(
    private readonly store: CounterpartyStore,
    private readonly cnpjLookup: CnpjLookup,
    options: { maxCnpjLookups?: number; persistSuggestions?: boolean } = {}
  ) {
    this.lookupsLeft = options.maxCnpjLookups ?? 20;
    // Issue #17: dry-run do reclassify não pode gravar memória nem
    // cache de CNAE. Quem chama em modo somente leitura passa
    // persistSuggestions: false; a sugestão continua valendo na
    // sessão, só não persiste.
    this.persistSuggestions = options.persistSuggestions ?? true;
  }

  /** Carrega memória e cache uma vez por sincronização. */
  async prepare(): Promise<void> {
    if (this.prepared) return;
    this.prepared = true;
    try {
      const [memory, cache] = await Promise.all([this.store.memoryEntries(), this.store.cnpjCacheEntries()]);
      for (const entry of memory) this.memory.set(memoryKey(entry), entry);
      for (const entry of cache) this.cnpjCache.set(entry.cnpj, entry);
    } catch (error) {
      console.warn('Categorização em camadas indisponível (migração 003 aplicada?)', error instanceof Error ? error.message : error);
    }
  }

  async categorize(
    transaction: CategorizableTransaction,
    rawPayload: unknown,
    rules: Rule[],
    pluggyCategories: (string | null | undefined)[]
  ): Promise<LayeredResult> {
    const contraparte = extractCounterparty(rawPayload);
    // Issue #10: a coluna estabelecimento pode trazer o nome do
    // recebedor, mas a categorização não pode mudar por isso — o
    // fallback enxerga só merchant.name, como antes. Sem payload
    // (expurgado pela retenção), vale o estabelecimento já gravado.
    const estabelecimentoFallback = rawPayload !== null && typeof rawPayload === 'object'
      ? contraparte.merchantName
      : transaction.estabelecimento;
    const fallback = (): LayeredResult => ({
      categoria: categorize(
        { ...transaction, estabelecimento: estabelecimentoFallback }, rules, pluggyCategories
      ),
      camada: 'fallback',
      contraparte
    });
    if (transaction.tipo !== 'debito' || isCardBillPayment(transaction)) return fallback();
    await this.prepare();

    const manual = (entry: MemoryEntry | undefined): boolean =>
      entry !== undefined && (entry.source === 'manual' || entry.confirmed);
    const documentEntry = contraparte.document
      ? this.memory.get(`documento:${contraparte.document}`)
      : undefined;
    const merchantEntry = contraparte.merchantKey
      ? this.memory.get(`estabelecimento:${contraparte.merchantKey}`)
      : undefined;

    // Camada 1: memória manual por documento.
    if (manual(documentEntry)) {
      return { categoria: documentEntry!.category, camada: 'documento', contraparte };
    }
    // Camada 2: memória manual por estabelecimento vence sugestão de
    // CNAE não confirmada (issue #17) — antes ela perdia.
    if (manual(merchantEntry)) {
      return { categoria: merchantEntry!.category, camada: 'estabelecimento', contraparte };
    }
    // Camada 3: sugestão de CNAE ainda não confirmada, já na memória
    // ou gerada agora para CNPJ novo.
    if (documentEntry) {
      return { categoria: documentEntry.category, camada: 'cnae', contraparte };
    }
    if (contraparte.document && contraparte.documentKind === 'cnpj') {
      const suggested = await this.suggestFromCnae(contraparte);
      if (suggested) return { categoria: suggested, camada: 'cnae', contraparte };
    }
    if (merchantEntry) {
      return { categoria: merchantEntry.category, camada: 'estabelecimento', contraparte };
    }

    // Camada 4: fallback atual.
    return fallback();
  }

  private async suggestFromCnae(contraparte: Counterparty): Promise<Category | null> {
    const cnpj = contraparte.document!;
    let cached = this.cnpjCache.get(cnpj);
    if (!cached) {
      if (this.lookupsLeft <= 0) return null;
      this.lookupsLeft--;
      let info;
      try {
        info = await this.cnpjLookup.lookup(cnpj);
      } catch {
        // Falha transitória não é cacheada: tenta de novo na próxima sync.
        registrarLog('aviso', 'Consulta BrasilAPI falhou', { evento: 'brasilapi/consulta' });
        return null;
      }
      cached = {
        cnpj,
        razao_social: info?.razaoSocial ?? null,
        nome_fantasia: info?.nomeFantasia ?? null,
        cnae_fiscal: info?.cnaeFiscal ?? null,
        cnae_descricao: info?.cnaeDescricao ?? null,
        suggested_category: categoryForCnae(info?.cnaeFiscal)
      };
      this.cnpjCache.set(cnpj, cached);
      if (this.persistSuggestions) {
        await this.persist(() => this.store.upsertCnpjCache(cached!));
      }
    }
    if (!cached.suggested_category) return null;
    // Guarda em memória (issue #17): se já existe memória manual para
    // este documento, a sugestão não a substitui nem na sessão. A
    // guarda no banco fica no repositório (ignoreDuplicates).
    const existente = this.memory.get(`documento:${cnpj}`);
    if (existente && (existente.source === 'manual' || existente.confirmed)) {
      return existente.category;
    }
    const entry: MemoryEntry = {
      key_type: 'documento',
      key: cnpj,
      document_kind: 'cnpj',
      display_name: cached.razao_social ?? contraparte.displayName,
      category: cached.suggested_category,
      source: 'cnae_sugestao',
      confirmed: false
    };
    this.memory.set(memoryKey(entry), entry);
    if (this.persistSuggestions) {
      await this.persist(() => this.store.upsertMemory(entry));
    }
    return entry.category;
  }

  private async persist(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      console.warn('Falha ao persistir categorização em camadas', error instanceof Error ? error.message : error);
    }
  }
}
