import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import { Account } from '../src/mappers/transaction';
import { OAuthService, OAuthTokenRecord, OAuthTokenStore } from '../src/services/oauth';
import { SaldosService } from '../src/services/saldos';
import { SyncService } from '../src/services/sync';

const ITEM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CLIENT_ID = 'muse';
const CLIENT_SECRET = 'segredo-de-teste';
const SECRET_HASH = createHash('sha256').update(CLIENT_SECRET).digest('hex');

class MemoryTokenStore implements OAuthTokenStore {
  records = new Map<string, OAuthTokenRecord>();
  async saveOAuthToken(record: OAuthTokenRecord): Promise<void> {
    this.records.set(record.token_hash, { ...record });
  }
  async findOAuthToken(tokenHash: string): Promise<OAuthTokenRecord | null> {
    return this.records.get(tokenHash) ?? null;
  }
  async deleteExpiredOAuthTokens(nowIso: string): Promise<void> {
    for (const [hash, record] of this.records) {
      if (record.expires_at < nowIso) this.records.delete(hash);
    }
  }
}

function conta(parcial: Partial<Account>): Account {
  return {
    id: 'conta-1', type: 'BANK', subtype: 'CHECKING_ACCOUNT',
    currencyCode: 'BRL', balance: 1908.46, updatedAt: '2026-12-12T11:00:00.000Z',
    ...parcial
  } as Account;
}

function buildApp(accounts: (itemId: string) => Promise<Account[]>) {
  const repository = { list: vi.fn(async () => []) } as unknown as FinanceRepository;
  const sync = { syncItem: vi.fn(async () => 0) } as unknown as SyncService;
  const oauth = new OAuthService(new MemoryTokenStore());
  const saldos = new SaldosService({ accounts });
  const controller = new FinanceController(repository, sync, undefined, oauth, undefined, saldos);
  return createApp(controller, oauth);
}

async function issueToken(app: ReturnType<typeof buildApp>, scope: string) {
  const response = await request(app).post('/oauth/token')
    .type('form')
    .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope });
  expect(response.status).toBe(200);
  return response.body.access_token as string;
}

describe('GET /contas/saldos', () => {
  beforeEach(() => {
    vi.stubEnv('OAUTH_CLIENT_ID', CLIENT_ID);
    vi.stubEnv('OAUTH_CLIENT_SECRET_HASH', SECRET_HASH);
    vi.stubEnv('PLUGGY_ITEM_IDS', `${ITEM_A},${ITEM_B}`);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('exige autenticação (401) e o escopo contas:ler (403)', async () => {
    const app = buildApp(async () => [conta({})]);
    expect((await request(app).get('/contas/saldos')).status).toBe(401);
    const wrongScope = await issueToken(app, 'transacoes:ler');
    const response = await request(app).get('/contas/saldos').auth(wrongScope, { type: 'bearer' });
    expect(response.status).toBe(403);
    expect(response.body.erro.codigo).toBe('insufficient_scope');
  });

  it('saldo positivo e negativo em centavos com sinal; sem balance vira null', async () => {
    const app = buildApp(async (itemId) => itemId === ITEM_A
      ? [conta({})]
      : [conta({ id: 'conta-2', balance: -250.5 }), conta({ id: 'conta-3', balance: null, updatedAt: null })]);
    const token = await issueToken(app, 'contas:ler');
    const response = await request(app).get('/contas/saldos').auth(token, { type: 'bearer' });
    expect(response.status).toBe(200);
    expect(response.body.itens[0].contas[0]).toMatchObject({
      conta_id: 'conta-1', tipo: 'BANK', subtipo: 'CHECKING_ACCOUNT',
      moeda: 'BRL', saldo_centavos: 190846, atualizado_em: '2026-12-12T11:00:00.000Z'
    });
    expect(response.body.itens[1].contas[0].saldo_centavos).toBe(-25050);
    expect(response.body.itens[1].contas[1]).toMatchObject({ saldo_centavos: null, atualizado_em: null });
    // Total: 190846 - 25050 (conta sem saldo fora da soma).
    expect(response.body.total_contas_correntes_brl_centavos).toBe(165796);
    expect(response.body.consultado_em).toBeTruthy();
  });

  it('total soma só contas-correntes em BRL (cartão e outra moeda fora)', async () => {
    const app = buildApp(async () => [
      conta({ id: 'cc', balance: 1000 }),
      conta({ id: 'cartao', type: 'CREDIT', subtype: 'CREDIT_CARD', balance: 1758.27 }),
      conta({ id: 'usd', currencyCode: 'USD', balance: 500 })
    ]);
    const token = await issueToken(app, 'contas:ler');
    const response = await request(app).get('/contas/saldos').auth(token, { type: 'bearer' });
    expect(response.status).toBe(200);
    expect(response.body.itens[0].contas).toHaveLength(3);
    expect(response.body.total_contas_correntes_brl_centavos).toBe(200000); // 2 itens × R$ 1.000
  });

  it('falha em um item não derruba os outros e não expõe detalhe sensível', async () => {
    const app = buildApp(async (itemId) => {
      if (itemId === ITEM_B) throw new Error('Pluggy request failed (500): detalhe interno');
      return [conta({})];
    });
    const token = await issueToken(app, 'contas:ler');
    const response = await request(app).get('/contas/saldos').auth(token, { type: 'bearer' });
    expect(response.status).toBe(200);
    expect(response.body.itens[0].contas).toHaveLength(1);
    expect(response.body.itens[1]).toMatchObject({
      item_id: ITEM_B, erro: { codigo: 'pluggy_unavailable' }
    });
    expect(JSON.stringify(response.body)).not.toContain('detalhe interno');
    expect(response.body.total_contas_correntes_brl_centavos).toBe(190846);
  });
});
