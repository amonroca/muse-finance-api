import { mapTransaction, pluggyTransactionSchema } from '../mappers/transaction';
import { FinanceRepository } from '../repositories/finance';
import { PluggyClient } from './pluggy';
import { ExchangeRateService } from './exchange-rate';
import { BrasilApiClient } from './cnae';
import { LayeredCategorizer } from './layered-categorization';

export class SyncService {
  constructor(
    private readonly pluggy: PluggyClient,
    private readonly repository: FinanceRepository,
    private readonly exchangeRate = new ExchangeRateService(),
    private readonly layered = new LayeredCategorizer(repository, new BrasilApiClient())
  ) {}
  async syncItem(itemId: string, dateFrom?: string): Promise<number> {
    await this.pluggy.assertItem(itemId);
    const [accounts, rules] = await Promise.all([this.pluggy.accounts(itemId), this.repository.rules()]);
    await this.layered.prepare();
    let total = 0;
    for (const account of accounts) {
      for await (const page of this.pluggy.transactions(account.id, dateFrom)) {
        const transactions = [];
        for (const raw of page) {
          const parsed = pluggyTransactionSchema.safeParse(raw);
          if (!parsed.success) {
            const transactionId = typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string' ? raw.id : 'unknown';
            console.warn('Skipping invalid Pluggy transaction', { transactionId, reason: parsed.error.message });
            continue;
          }
          try {
            const transaction = parsed.data;
            const normalized = transaction.currencyCode === 'USD'
              ? { ...transaction, amount: await this.exchangeRate.usdToBrl(transaction.amount, transaction.date), currencyCode: 'BRL' }
              : transaction;
            const mapped = mapTransaction(normalized, account, itemId, rules, raw);
            const layered = await this.layered.categorize(
              mapped, raw, rules, [transaction.subcategory, transaction.category, transaction.merchant?.category]
            );
            mapped.categoria = layered.categoria;
            transactions.push(mapped);
          } catch (error) {
            console.warn('Skipping invalid Pluggy transaction', {
              transactionId: parsed.data.id,
              reason: error instanceof Error ? error.message : String(error)
            });
          }
        }
        await this.repository.upsert(transactions);
        total += transactions.length;
      }
    }
    return total;
  }
}