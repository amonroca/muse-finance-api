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

export function categorize(transaction: Pick<Transaction, 'descricao' | 'estabelecimento' | 'origem' | 'tipo'>, rules: Rule[], pluggyCategories: (string | null | undefined)[]): Category {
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