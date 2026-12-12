import { mapTransaction } from '../mappers/transaction';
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
          let normalized = raw;
          if (raw.currencyCode === 'USD') {
            normalized = {
              ...raw,
              amount: await this.exchangeRate.usdToBrl(raw.amount, raw.date),
              currencyCode: 'BRL'
            };
          }
          const mapped = mapTransaction(normalized, account, itemId, rules, raw);
          const layered = await this.layered.categorize(
            mapped, raw, rules, [raw.subcategory, raw.category, raw.merchant?.category]
          );
          mapped.categoria = layered.categoria;
          transactions.push(mapped);
        }
        await this.repository.upsert(transactions);
        total += transactions.length;
      }
    }
    return total;
  }
}