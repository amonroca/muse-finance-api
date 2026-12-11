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