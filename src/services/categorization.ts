import { categories, Category, Rule, Transaction } from '../types/domain';

const normalize = (value: string): string => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

const categoryMap: Record<string, Category> = {
  'supermarket': 'Mercado', 'groceries': 'Mercado', 'supermercado': 'Mercado',
  'restaurants': 'Restaurante', 'restaurant': 'Restaurante', 'food and drink': 'Restaurante',
  'delivery': 'Delivery', 'food delivery': 'Delivery', 'gas stations': 'Combustível', 'fuel': 'Combustível',
  'pharmacy': 'Farmácia', 'pharmacies': 'Farmácia', 'transportation': 'Transporte', 'transport': 'Transporte',
  'entertainment': 'Lazer', 'shopping': 'Compras', 'home': 'Casa', 'home improvement': 'Casa',
  'health': 'Saúde', 'healthcare': 'Saúde', 'education': 'Educação'
};

const builtInCategories: Array<{ patterns: string[]; category: Category }> = [
  { patterns: ['AMON GOES ROCA', 'CRED PIX CHAVE', 'RENTAB.INVEST', 'AJUSTE CRED'], category: 'Excluir' },
  { patterns: ['PJBANK'], category: 'Aluguel' },
  { patterns: ['ISAAC'], category: 'Escola' },
  { patterns: ['ASSOC. BRAS', 'IGREJA DE JESUS'], category: 'Dízimo' },
  { patterns: ['COMGAS'], category: 'Gás' },
  { patterns: ['ARIANA SUELLEN'], category: 'Transporte escolar' },
  { patterns: ['BYU PATHWAY'], category: 'Faculdade' },
  { patterns: ['FUNDACAO PARA O VESTI'], category: 'Educação' },
  { patterns: ['CLARO'], category: 'Telefone' },
  { patterns: ['ASSAI', 'MARIA DOS PAES', 'M.M FRANSANO'], category: 'Mercado' },
  { patterns: ['UBER'], category: 'Transporte' },
  { patterns: ['SHOPEE', 'MODA MUNDIAL'], category: 'Compras' },
  { patterns: ['INGRESSE'], category: 'Lazer' },
  { patterns: ['SPOTIFY', 'APPLE.COM/BILL'], category: 'Assinaturas' },
  { patterns: ['PLAYSTATION', 'FORTNITE', 'MICROSOFT', 'NINTENDO'], category: 'Jogos' }
];

/**
 * Pagamento de fatura de cartão, nos dois caminhos que a categorização
 * já tratava como `Excluir` (issue #17, fase 2a — decisão explícita de
 * incluir o segundo):
 * 1. débito em conta com descrição iniciada por pagamento/pgto/pagto
 *    contendo fatura e cartão;
 * 2. origem cartão de crédito com pagamento de boleto registrado —
 *    é a fatura sendo paga vista do lado do cartão.
 * Fatura fica acima até da correção manual pontual: o endpoint de
 * correção recusa com 409 e o upsert do sync (sql/012) grava `Excluir`
 * limpando o marcador, para nunca contar a fatura duas vezes. A regra
 * é duplicada em SQL (`muse_eh_pagamento_fatura`, sql/012) — mudou
 * aqui, mude lá.
 */
export function isCardBillPayment(
  transaction: Pick<Transaction, 'descricao' | 'tipo'> & Partial<Pick<Transaction, 'origem'>>
): boolean {
  const description = normalize(transaction.descricao);
  if (transaction.tipo === 'debito'
    && /^(?:pagamento|pgto|pagto)\b/.test(description)
    && /\bfatura\b/.test(description)
    && /\bcartao\b/.test(description)) return true;
  return transaction.origem === 'cartao_credito'
    && ['PAGAMENTO DE BOLETO', 'PGTO.BOLETO REGISTRADO']
      .some((pattern) => description.includes(normalize(pattern)));
}

export function categorize(
  transaction: Pick<Transaction, 'descricao' | 'estabelecimento' | 'origem' | 'tipo'> & Partial<Pick<Transaction, 'valor_centavos'>>,
  rules: Rule[],
  pluggyCategories: (string | null | undefined)[]
): Category {
  const description = normalize(transaction.descricao);

  if (isCardBillPayment(transaction)) return 'Excluir';

  for (const entry of builtInCategories) {
    if (entry.patterns.some((pattern) => description.includes(normalize(pattern)))) return entry.category;
  }

  for (const rule of [...rules].filter((entry) => entry.active).sort ( (left, right) => left.priority - right.priority || left.id - right.id)) {
    const values = rule.match_field === 'keyword' ? [transaction.descricao, transaction.estabelecimento ?? ''] : [transaction[rule.match_field] ?? ''];
    const pattern = normalize(rule.pattern);
    if (!pattern || !categories.includes(rule.target_category)) continue;
    if (values.some((value) => {
      const field = normalize(value);
      return rule.match_type === 'equals' ? field === pattern : rule.match_type === 'starts_with' ? field.startsWith(pattern) : field.includes(pattern);
    })) return rule.target_category;
  }
  for (const category of pluggyCategories) {
    if (!category) continue;
    const value = normalize(category);
    const official = categories.find((entry) => normalize(entry) === value);
    if (official) return official;
    if (categoryMap[value]) return categoryMap[value];
  }
  return 'Outros';
}