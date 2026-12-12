import {
  CategorizationLayer, Category, CnpjCacheEntry, MemoryEntry, Rule, Transaction
} from '../types/domain';
import { categorize, isCardBillPayment } from './categorization';
import { Counterparty, extractCounterparty } from './counterparty';
import { categoryForCnae, CnpjLookup } from './cnae';

/**
 * Categorização em camadas por contraparte (issue #9), nesta ordem:
 *   1. memória por documento (CPF/CNPJ confirmado uma vez);
 *   2. CNPJ novo -> CNAE via BrasilAPI, com cache permanente: a categoria
 *      sugerida é aplicada de imediato, mas nasce NÃO confirmada na
 *      memória e aparece na fila de revisão até o usuário confirmar ou
 *      corrigir (a correção vira memória manual e prevalece);
 *   3. memória por nome do estabelecimento normalizado;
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

  constructor(
    private readonly store: CounterpartyStore,
    private readonly cnpjLookup: CnpjLookup,
    options: { maxCnpjLookups?: number } = {}
  ) {
    this.lookupsLeft = options.maxCnpjLookups ?? 20;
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

    // Camada 1: memória por documento (inclui sugestão de CNAE ainda
    // não confirmada, reportada como camada 'cnae').
    if (contraparte.document) {
      const entry = this.memory.get(`documento:${contraparte.document}`);
      if (entry) {
        return {
          categoria: entry.category,
          camada: entry.source === 'cnae_sugestao' && !entry.confirmed ? 'cnae' : 'documento',
          contraparte
        };
      }
      // Camada 2: CNPJ novo -> sugestão por CNAE.
      if (contraparte.documentKind === 'cnpj') {
        const suggested = await this.suggestFromCnae(contraparte);
        if (suggested) return { categoria: suggested, camada: 'cnae', contraparte };
      }
    }

    // Camada 3: memória por nome do estabelecimento.
    if (contraparte.merchantKey) {
      const entry = this.memory.get(`estabelecimento:${contraparte.merchantKey}`);
      if (entry) return { categoria: entry.category, camada: 'estabelecimento', contraparte };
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
      } catch (error) {
        // Falha transitória não é cacheada: tenta de novo na próxima sync.
        console.warn(`Consulta BrasilAPI falhou para CNPJ ${cnpj}`, error instanceof Error ? error.message : error);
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
      await this.persist(() => this.store.upsertCnpjCache(cached!));
    }
    if (!cached.suggested_category) return null;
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
    await this.persist(() => this.store.upsertMemory(entry));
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
