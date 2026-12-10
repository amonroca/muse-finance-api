import { z } from 'zod';
import { requiredEnv } from '../config/env';
import { accountSchema, Account, pluggyTransactionSchema, PluggyTransaction } from '../mappers/transaction';

const baseUrl = 'https://api.pluggy.ai';
const pageSchema = z.object({ results: z.array(accountSchema), totalPages: z.number().int().nonnegative() });
const transactionPageSchema = z.object({ results: z.array(pluggyTransactionSchema), next: z.string().nullable() });

export class PluggyClient {
  private apiKey: string | undefined;
  private expiresAt = 0;

  private async authenticate(): Promise<string> {
    if (this.apiKey && Date.now() < this.expiresAt) return this.apiKey;
    const response = await fetch(`${baseUrl}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: requiredEnv('PLUGGY_CLIENT_ID'), clientSecret: requiredEnv('PLUGGY_CLIENT_SECRET') }), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Pluggy authentication failed (${response.status})`);
    const payload = z.object({ apiKey: z.string().min(1) }).parse(await response.json());
    this.apiKey = payload.apiKey;
    this.expiresAt = Date.now() + 110 * 60 * 1000;
    return payload.apiKey;
  }
  private async get(path: string, retry = true): Promise<unknown> {
    const key = await this.authenticate();
    const response = await fetch(`${baseUrl}${path}`, { headers: { 'X-API-KEY': key }, signal: AbortSignal.timeout(30000) });
    if (response.status === 401 && retry) { this.apiKey = undefined; return this.get(path, false); }
    if (!response.ok) throw new Error(`Pluggy request failed (${response.status})`);
    return response.json();
  }
  async assertItem(itemId: string): Promise<void> {
    const item = z.object({ id: z.string(), connector: z.object({ id: z.union([z.number(), z.string()]) }) }).parse(await this.get(`/items/${encodeURIComponent(itemId)}`));
    if (item.id !== itemId) throw new Error('Pluggy item mismatch');
    if (process.env.PLUGGY_CONNECTOR_ID && String(item.connector.id) !== process.env.PLUGGY_CONNECTOR_ID) throw new Error('Item belongs to another connector');
  }
  async accounts(itemId: string): Promise<Account[]> {
    const accounts: Account[] = [];
    let page = 1;
    let totalPages: number;
    do {
      const result = pageSchema.parse(await this.get(`/accounts?${new URLSearchParams({ itemId, page: String(page), pageSize: '500' })}`));
      accounts.push(...result.results.filter((account) => (account.type === 'BANK' && account.subtype === 'CHECKING_ACCOUNT') || (account.type === 'CREDIT' && account.subtype === 'CREDIT_CARD')));
      totalPages = result.totalPages;
      page++;
    } while (page <= totalPages);
    return accounts;
  }
  async *transactions(accountId: string, dateFrom?: string): AsyncGenerator<PluggyTransaction[]> {
    const params = new URLSearchParams({ accountId });
    if (dateFrom) params.set('dateFrom', dateFrom);
    let query: string | null = `?${params.toString()}`;
    const seen = new Set<string>();
    while (query !== null) {
      if (!query.startsWith('?') || seen.has(query)) throw new Error('Invalid Pluggy pagination cursor');
      seen.add(query);
      const page = transactionPageSchema.parse(await this.get(`/v2/transactions${query}`));
      yield page.results;
      query = page.next;
    }
  }
}