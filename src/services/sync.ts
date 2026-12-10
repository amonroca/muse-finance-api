import { mapTransaction } from '../mappers/transaction';
import { FinanceRepository } from '../repositories/finance';
import { PluggyClient } from './pluggy';
import { ExchangeRateService } from './exchange-rate';

export class SyncService {
  constructor(private readonly pluggy: PluggyClient, private readonly repository: FinanceRepository, private readonly exchangeRate = new ExchangeRateService()) {}
  async syncItem(itemId: string, dateFrom?: string): Promise<number> {
    await this.pluggy.assertItem(itemId);
    const [accounts, rules] = await Promise.all([this.pluggy.accounts(itemId), this.repository.rules()]);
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
          transactions.push(mapTransaction(normalized, account, itemId, rules, raw));
        }
        await this.repository.upsert(transactions);
        total += transactions.length;
      }
    }
    return total;
  }
}