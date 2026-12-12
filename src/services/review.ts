import {
  categories, Category, CnpjCacheEntry, CounterpartyKeyType, MemoryEntry, Transaction
} from '../types/domain';
import { extractCounterparty, normalizeDocument, normalizeMerchantName } from './counterparty';
import { BadRequest } from './pagination';

/**
 * Fila de revisão da categorização em camadas (issue #9, camada 5).
 *
 * Lista, agrupado por contraparte, o que ainda precisa de decisão:
 * - débitos em 'Outros' cuja contraparte (documento ou estabelecimento)
 *   não tem memória confirmada, com a sugestão de CNAE quando houver
 *   cache para o CNPJ;
 * - sugestões de CNAE já aplicadas mas ainda não confirmadas.
 *
 * Confirmar grava memória manual (camadas 1/2) e vale conforme a
 * janela do próximo sync recategorizar cada transação (webhook 45
 * dias, reconciliação 90 dias, sync manual completo). Confirmar é
 * memória de grupo: não marca cada transação como correção manual
 * protegida (categoria_manual, issue #17) nem altera transação já
 * protegida.
 */
export interface ReviewStore {
  memoryEntries(): Promise<MemoryEntry[]>;
  upsertMemory(entry: MemoryEntry): Promise<void>;
  cnpjCacheEntries(): Promise<CnpjCacheEntry[]>;
  recentDebits(limit: number): Promise<Transaction[]>;
}

export interface ReviewExample {
  descricao: string;
  estabelecimento: string | null;
  valor_centavos: number;
  data_hora: string;
}

export interface ReviewItem {
  chave_tipo: CounterpartyKeyType | 'descricao';
  chave: string;
  documento_tipo: 'cpf' | 'cnpj' | null;
  nome_exibicao: string | null;
  /** 'desconhecido' = em Outros; 'sugestao_cnae' = aplicada, aguardando confirmação. */
  situacao: 'desconhecido' | 'sugestao_cnae';
  categoria_atual: Category;
  sugestao: {
    categoria: Category | null;
    razao_social: string | null;
    cnae_fiscal: number | null;
    cnae_descricao: string | null;
  } | null;
  transacoes: number;
  total_centavos: number;
  exemplos: ReviewExample[];
  /** Grupos por descrição não são confirmáveis aqui; crie uma regra. */
  confirmavel: boolean;
}

const SCAN_LIMIT = 5000;
const MAX_EXAMPLES = 3;

export class ReviewService {
  constructor(private readonly store: ReviewStore) {}

  async pending(): Promise<ReviewItem[]> {
    const [memory, cache, debits] = await Promise.all([
      this.store.memoryEntries(),
      this.store.cnpjCacheEntries(),
      this.store.recentDebits(SCAN_LIMIT)
    ]);
    const memoryByKey = new Map(memory.map((entry) => [`${entry.key_type}:${entry.key}`, entry]));
    const cacheByCnpj = new Map(cache.map((entry) => [entry.cnpj, entry]));
    const groups = new Map<string, ReviewItem>();

    const groupFor = (item: Omit<ReviewItem, 'transacoes' | 'total_centavos' | 'exemplos'>): ReviewItem => {
      const id = `${item.situacao}:${item.chave_tipo}:${item.chave}`;
      let group = groups.get(id);
      if (!group) {
        group = { ...item, transacoes: 0, total_centavos: 0, exemplos: [] };
        groups.set(id, group);
      }
      return group;
    };

    for (const transaction of debits) {
      const counterparty = extractCounterparty(transaction.raw_payload);
      const documentEntry = counterparty.document
        ? memoryByKey.get(`documento:${counterparty.document}`)
        : undefined;

      if (documentEntry && documentEntry.source === 'cnae_sugestao' && !documentEntry.confirmed) {
        const cached = cacheByCnpj.get(counterparty.document!);
        const group = groupFor({
          chave_tipo: 'documento',
          chave: counterparty.document!,
          documento_tipo: 'cnpj',
          nome_exibicao: documentEntry.display_name ?? counterparty.displayName,
          situacao: 'sugestao_cnae',
          categoria_atual: documentEntry.category,
          sugestao: {
            categoria: documentEntry.category,
            razao_social: cached?.razao_social ?? null,
            cnae_fiscal: cached?.cnae_fiscal ?? null,
            cnae_descricao: cached?.cnae_descricao ?? null
          },
          confirmavel: true
        });
        group.transacoes++;
        group.total_centavos += transaction.valor_centavos;
        if (group.exemplos.length < MAX_EXAMPLES) group.exemplos.push(exampleOf(transaction));
        continue;
      }

      if (transaction.categoria !== 'Outros') continue;
      const merchantEntry = counterparty.merchantKey
        ? memoryByKey.get(`estabelecimento:${counterparty.merchantKey}`)
        : undefined;
      if (documentEntry?.confirmed || merchantEntry?.confirmed) continue;

      const cached = counterparty.documentKind === 'cnpj'
        ? cacheByCnpj.get(counterparty.document!)
        : undefined;
      const group = counterparty.document
        ? groupFor({
            chave_tipo: 'documento',
            chave: counterparty.document,
            documento_tipo: counterparty.documentKind,
            nome_exibicao: counterparty.displayName,
            situacao: 'desconhecido',
            categoria_atual: 'Outros',
            sugestao: cached
              ? {
                  categoria: cached.suggested_category,
                  razao_social: cached.razao_social,
                  cnae_fiscal: cached.cnae_fiscal,
                  cnae_descricao: cached.cnae_descricao
                }
              : null,
            confirmavel: true
          })
        : counterparty.merchantKey
          ? groupFor({
              chave_tipo: 'estabelecimento',
              chave: counterparty.merchantKey,
              documento_tipo: null,
              nome_exibicao: counterparty.displayName ?? transaction.estabelecimento,
              situacao: 'desconhecido',
              categoria_atual: 'Outros',
              sugestao: null,
              confirmavel: true
            })
          : groupFor({
              chave_tipo: 'descricao',
              chave: transaction.descricao.trim().toUpperCase().slice(0, 80),
              documento_tipo: null,
              nome_exibicao: transaction.descricao,
              situacao: 'desconhecido',
              categoria_atual: 'Outros',
              sugestao: null,
              confirmavel: false
            });
      group.transacoes++;
      group.total_centavos += transaction.valor_centavos;
      if (group.exemplos.length < MAX_EXAMPLES) group.exemplos.push(exampleOf(transaction));
    }

    return [...groups.values()].sort(
      (left, right) => right.transacoes - left.transacoes || right.total_centavos - left.total_centavos
    );
  }

  async confirm(input: {
    chave_tipo: CounterpartyKeyType;
    chave: string;
    categoria: Category;
    nome_exibicao?: string | null;
  }): Promise<MemoryEntry> {
    if (!categories.includes(input.categoria)) throw new BadRequest('categoria inválida');
    let entry: MemoryEntry;
    if (input.chave_tipo === 'documento') {
      const document = normalizeDocument(input.chave);
      if (!document) throw new BadRequest('documento inválido (esperado CPF ou CNPJ válido)');
      entry = {
        key_type: 'documento',
        key: document.document,
        document_kind: document.kind,
        display_name: input.nome_exibicao?.trim() || null,
        category: input.categoria,
        source: 'manual',
        confirmed: true
      };
    } else {
      const key = normalizeMerchantName(input.chave);
      if (!key) throw new BadRequest('estabelecimento inválido');
      entry = {
        key_type: 'estabelecimento',
        key,
        document_kind: null,
        display_name: input.nome_exibicao?.trim() || input.chave.trim(),
        category: input.categoria,
        source: 'manual',
        confirmed: true
      };
    }
    await this.store.upsertMemory(entry);
    return entry;
  }
}

const exampleOf = (transaction: Transaction): ReviewExample => ({
  descricao: transaction.descricao,
  estabelecimento: transaction.estabelecimento,
  valor_centavos: transaction.valor_centavos,
  data_hora: transaction.data_hora
});
