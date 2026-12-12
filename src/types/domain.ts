export const categories = [
  'Mercado', 'Restaurante', 'Delivery', 'Combustível', 'Farmácia', 'Transporte', 'Lazer',
  'Compras', 'Casa', 'Saúde', 'Educação', 'Outros', 'Excluir', 'Aluguel', 'Escola',
  'Dízimo', 'Gás', 'Transporte escolar', 'Faculdade', 'Telefone', 'Assinaturas', 'Jogos'
] as const;
export type Category = typeof categories[number];
export type Origin = 'conta_corrente' | 'cartao_credito';
export type TransactionType = 'debito' | 'credito';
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
  forma_pagamento: 'pix' | 'debito' | 'dinheiro' | 'cartao';
  categoria: Category;
  tipo: TransactionType;
  parcela_atual: number | null;
  parcela_total: number | null;
  raw_payload: unknown;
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
