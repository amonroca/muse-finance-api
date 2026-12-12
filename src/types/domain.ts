export const categories = [
  'Mercado', 'Restaurante', 'Delivery', 'Combustível', 'Farmácia', 'Transporte', 'Lazer',
  'Compras', 'Casa', 'Saúde', 'Educação', 'Outros', 'Excluir', 'Aluguel', 'Escola',
  'Dízimo', 'Gás', 'Transporte escolar', 'Faculdade', 'Telefone', 'Assinaturas', 'Jogos'
] as const;
export type Category = typeof categories[number];
export type Origin = 'conta_corrente' | 'cartao_credito';
export type TransactionType = 'debito' | 'credito';
/**
 * Forma de pagamento exposta ao cliente (issue #10). Os valores
 * detalhados (`boleto`, `ted`, `tarifa`, `saque`, `convenio`) só
 * aparecem em débitos de conta corrente; `debito` é compra no débito
 * e fallback, `cartao` é compra de cartão de crédito (pela origem).
 */
export type PaymentMethod =
  | 'pix' | 'debito' | 'dinheiro' | 'cartao'
  | 'boleto' | 'ted' | 'tarifa' | 'saque' | 'convenio';
export interface Rule {
  id: number;
  priority: number;
  match_field: 'descricao' | 'estabelecimento' | 'origem' | 'tipo' | 'keyword';
  match_type: 'contains' | 'equals' | 'starts_with';
  pattern: string;
  target_category: Category;
  active: boolean;
}
export interface Transaction {
  id: string;
  external_id: string;
  item_id: string;
  account_id: string;
  data_hora: string;
  descricao: string;
  estabelecimento: string | null;
  valor_centavos: number;
  origem: Origin;
  forma_pagamento: PaymentMethod;
  categoria: Category;
  tipo: TransactionType;
  parcela_atual: number | null;
  parcela_total: number | null;
  raw_payload: unknown;
  /**
   * Tombstone de exclusão na Pluggy (issue #11, sql/009). Opcionais porque
   * o mapeamento de transações novas não os produz e bancos sem a migração
   * não têm as colunas; só aparecem em linhas lidas do banco.
   */
  excluida_em?: string | null;
  restaurada_em?: string | null;
  exclusao_fonte?: 'webhook' | 'manual' | null;
  /**
   * Correção manual de categoria (issue #17, sql/011). Opcionais pelo
   * mesmo motivo do tombstone: o mapeamento não os produz e bancos sem
   * a migração não têm as colunas. Linha manual preserva a categoria no
   * upsert do sync. Desde a fase 2a, o marcador é exposto em
   * GET /transacoes (false/null pré-011).
   */
  categoria_manual?: boolean;
  categoria_manual_em?: string | null;
  /**
   * Evento de desfazer e fonte do último evento manual (issue #17,
   * fase 2a, sql/012). `categoria_manual_desfeita_em` é retido ao
   * desfazer para o feed de correções enxergar a desproteção — limpar
   * só o marcador apagaria o próprio evento. `categoria_manual_fonte`
   * diz quem originou o último evento (`api` ou `app`), para a
   * sincronização ignorar o próprio eco.
   */
  categoria_manual_desfeita_em?: string | null;
  categoria_manual_fonte?: CategoriaManualFonte | null;
}
/** Fonte de uma correção manual de categoria (issue #17, fase 2a). */
export type CategoriaManualFonte = 'api' | 'app';
/** Estado manual devolvido pelos endpoints de correção (issue #17). */
export interface CategoriaManualEstado {
  id: string;
  categoria: Category;
  categoria_manual: boolean;
  categoria_manual_em: string | null;
}
/** Linha do feed GET /transacoes/correcoes-manuais (issue #17). */
export interface CorrecaoManual {
  id: string;
  categoria: Category;
  categoria_manual: boolean;
  categoria_manual_em: string | null;
  categoria_manual_desfeita_em: string | null;
  categoria_manual_fonte: CategoriaManualFonte | null;
  data_hora: string;
  descricao: string;
  valor_centavos: number;
  tipo: TransactionType;
}
/** Linha do feed GET /transacoes/excluidas (issue #11). */
export interface DeletedTransaction {
  id: string;
  excluida_em: string | null;
  restaurada_em: string | null;
  data_hora: string;
  descricao: string;
  valor_centavos: number;
  tipo: TransactionType;
}
/** Categorização em camadas por contraparte (issue #9). */
export type CounterpartyKeyType = 'documento' | 'estabelecimento';
export type DocumentKind = 'cpf' | 'cnpj';
export type MemorySource = 'manual' | 'cnae_sugestao';
export type CategorizationLayer = 'documento' | 'cnae' | 'estabelecimento' | 'fallback';

export interface MemoryEntry {
  key_type: CounterpartyKeyType;
  /** Documento só com dígitos, ou nome do estabelecimento normalizado. */
  key: string;
  document_kind: DocumentKind | null;
  display_name: string | null;
  category: Category;
  source: MemorySource;
  /** Sugestões de CNAE nascem não confirmadas e aparecem na fila de revisão. */
  confirmed: boolean;
}

export interface CnpjCacheEntry {
  cnpj: string;
  razao_social: string | null;
  nome_fantasia: string | null;
  cnae_fiscal: number | null;
  cnae_descricao: string | null;
  suggested_category: Category | null;
}
