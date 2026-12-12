import { z } from 'zod';
import { requiredEnv } from '../config/env';
import { accountSchema, Account } from '../mappers/transaction';

const baseUrl = 'https://api.pluggy.ai';
const maxTentativas = 3;
const maxEspera = 2 ** 31 - 1;
const pageSchema = z.object({ results: z.array(accountSchema), totalPages: z.number().int().nonnegative() });
const transactionPageSchema = z.object({ results: z.array(z.unknown()), next: z.string().nullable() });
const itemStatusSchema = z.object({
  id: z.string(),
  status: z.string(),
  executionStatus: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).nullable().optional()
}).passthrough();

async function fetchPluggy(url: string, init: RequestInit, timeout: number): Promise<{ response: Response; payload?: unknown }> {
  for (let tentativa = 1; ; tentativa++) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
      if (response.ok) return { response, payload: await response.json() };
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
      const timeoutRede = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'
        || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT');
      if (!timeoutRede || tentativa >= maxTentativas) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 1000 * 2 ** (tentativa - 1)));
      continue;
    }

    if ((response.status !== 429 && (response.status < 500 || response.status > 599)) || tentativa >= maxTentativas) return { response };
    const retryAfter = response.headers.get('Retry-After')?.trim();
    const esperaServidor = retryAfter && /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : retryAfter ? Date.parse(retryAfter) - Date.now() : 0;
    if (esperaServidor > maxEspera) return { response };
    const espera = Math.max(Number.isFinite(esperaServidor) ? esperaServidor : 0, Math.random() * 1000 * 2 ** (tentativa - 1));
    await response.body?.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, espera));
  }
}

export type PluggyItemStatus = z.infer<typeof itemStatusSchema>;
export interface ContaIgnorada {
  conta_id: string | null;
  motivo: 'subtipo_ausente' | 'tipo_ou_subtipo_nao_suportado';
}

/** Erro de uma chamada à Pluggy, com o status HTTP e o código de erro da Pluggy quando houver. */
export class PluggyError extends Error {
  constructor(readonly status: number, readonly code: string | null, message: string) {
    super(message);
    this.name = 'PluggyError';
  }
}

export class PluggyClient {
  private apiKey: string | undefined;
  private expiresAt = 0;

  private async authenticate(): Promise<string> {
    if (this.apiKey && Date.now() < this.expiresAt) return this.apiKey;
    const { response, payload } = await fetchPluggy(`${baseUrl}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: requiredEnv('PLUGGY_CLIENT_ID'), clientSecret: requiredEnv('PLUGGY_CLIENT_SECRET') }) }, 15000);
    if (!response.ok) throw new Error(`Pluggy authentication failed (${response.status})`);
    const auth = z.object({ apiKey: z.string().min(1) }).parse(payload);
    this.apiKey = auth.apiKey;
    this.expiresAt = Date.now() + 110 * 60 * 1000;
    return auth.apiKey;
  }
  private async request(path: string, init: { method?: string; body?: unknown } = {}, retry = true): Promise<unknown> {
    const key = await this.authenticate();
    const { response, payload } = await fetchPluggy(`${baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'X-API-KEY': key, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined
    }, 30000);
    if (response.status === 401 && retry) { this.apiKey = undefined; return this.request(path, init, false); }
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { code?: unknown; codeDescription?: unknown; message?: unknown } | null;
      // A Pluggy expõe o código do erro ora em `code`, ora em
      // `codeDescription` (ex.: MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED).
      const code = typeof payload?.code === 'string' ? payload.code
        : typeof payload?.codeDescription === 'string' ? payload.codeDescription
        : null;
      const detail = typeof payload?.message === 'string' ? `: ${payload.message}` : '';
      throw new PluggyError(response.status, code, `Pluggy request failed (${response.status}${code ? ` ${code}` : ''})${detail}`);
    }
    return payload;
  }
  private async get(path: string): Promise<unknown> {
    return this.request(path);
  }
  /** Status atual do item (UPDATED, UPDATING, WAITING_USER_INPUT, LOGIN_ERROR, OUTDATED...). */
  async itemStatus(itemId: string): Promise<PluggyItemStatus> {
    return itemStatusSchema.parse(await this.get(`/items/${encodeURIComponent(itemId)}`));
  }
  /**
   * Pede à Pluggy uma nova coleta do item usando as credenciais armazenadas
   * (PATCH /items/{id} com corpo vazio). É o equivalente via API da
   * sincronização manual no portal Meu Pluggy. Pode responder 409
   * (CLIENT_IS_UPDATING_BEFORE_ALLOWED_FREQUENCY) se o intervalo mínimo entre
   * atualizações ainda não passou, ou 400 quando um parâmetro de MFA é exigido.
   */
  async requestItemUpdate(itemId: string): Promise<PluggyItemStatus> {
    return itemStatusSchema.parse(await this.request(`/items/${encodeURIComponent(itemId)}`, { method: 'PATCH', body: {} }));
  }
  async assertItem(itemId: string): Promise<void> {
    const item = z.object({ id: z.string(), connector: z.object({ id: z.union([z.number(), z.string()]) }) }).parse(await this.get(`/items/${encodeURIComponent(itemId)}`));
    if (item.id !== itemId) throw new Error('Pluggy item mismatch');
    if (process.env.PLUGGY_CONNECTOR_ID && String(item.connector.id) !== process.env.PLUGGY_CONNECTOR_ID) throw new Error('Item belongs to another connector');
  }
  async accounts(itemId: string, aoIgnorar?: (conta: ContaIgnorada) => void): Promise<Account[]> {
    const accounts: Account[] = [];
    let page = 1;
    let totalPages: number;
    do {
      const result = pageSchema.parse(await this.get(`/accounts?${new URLSearchParams({ itemId, page: String(page), pageSize: '500' })}`));
      for (const account of result.results) {
        if ((account.type === 'BANK' && account.subtype === 'CHECKING_ACCOUNT') || (account.type === 'CREDIT' && account.subtype === 'CREDIT_CARD')) {
          accounts.push(account);
        } else {
          const conta: ContaIgnorada = {
            conta_id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(account.id) ? account.id : null,
            motivo: account.subtype == null ? 'subtipo_ausente' : 'tipo_ou_subtipo_nao_suportado'
          };
          console.warn({ evento: 'conta_ignorada', ...conta });
          aoIgnorar?.(conta);
        }
      }
      totalPages = result.totalPages;
      page++;
    } while (page <= totalPages);
    return accounts;
  }
  async *transactions(accountId: string, dateFrom?: string): AsyncGenerator<unknown[]> {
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