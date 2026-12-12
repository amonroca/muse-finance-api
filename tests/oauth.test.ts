import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import { hashToken, OAuthService, OAuthTokenRecord, OAuthTokenStore } from '../src/services/oauth';
import { SyncService } from '../src/services/sync';

const CLIENT_ID = 'muse';
const CLIENT_SECRET = 'segredo-do-cliente';
const SECRET_HASH = createHash('sha256').update(CLIENT_SECRET).digest('hex');

class MemoryStore implements OAuthTokenStore {
  records = new Map<string, OAuthTokenRecord>();
  fail = false;
  async saveOAuthToken(record: OAuthTokenRecord): Promise<void> {
    if (this.fail) throw new Error('relation "oauth_access_tokens" does not exist');
    this.records.set(record.token_hash, { ...record });
  }
  async findOAuthToken(tokenHash: string): Promise<OAuthTokenRecord | null> {
    if (this.fail) throw new Error('relation "oauth_access_tokens" does not exist');
    return this.records.get(tokenHash) ?? null;
  }
  async deleteExpiredOAuthTokens(nowIso: string): Promise<void> {
    if (this.fail) throw new Error('relation "oauth_access_tokens" does not exist');
    for (const [hash, record] of this.records) {
      if (record.expires_at < nowIso) this.records.delete(hash);
    }
  }
}

function buildApp(store: MemoryStore) {
  const repository = {
    list: vi.fn(async () => []),
    log: vi.fn(async () => 1),
    logStatus: vi.fn(async () => undefined),
    recentDebits: vi.fn(async () => []),
    memoryEntries: vi.fn(async () => []),
    cnpjCacheEntries: vi.fn(async () => [])
  } as unknown as FinanceRepository;
  const sync = { syncItem: vi.fn(async () => 0) } as unknown as SyncService;
  const oauth = new OAuthService(store);
  return createApp(new FinanceController(repository, sync, undefined, oauth), oauth);
}

async function issueToken(app: ReturnType<typeof buildApp>, scope?: string) {
  const response = await request(app).post('/oauth/token')
    .type('form')
    .send({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      ...(scope ? { scope } : {})
    });
  expect(response.status).toBe(200);
  return response.body.access_token as string;
}

let store: MemoryStore;
let app: ReturnType<typeof buildApp>;

beforeEach(() => {
  process.env.OAUTH_CLIENT_ID = CLIENT_ID;
  process.env.OAUTH_CLIENT_SECRET_HASH = SECRET_HASH;
  process.env.MUSE_API_TOKEN = 'token-fixo';
  delete process.env.MUSE_API_TOKEN_PREVIOUS;
  store = new MemoryStore();
  app = buildApp(store);
});
afterEach(() => {
  delete process.env.OAUTH_CLIENT_ID;
  delete process.env.OAUTH_CLIENT_SECRET_HASH;
  delete process.env.MUSE_API_TOKEN;
  delete process.env.MUSE_API_TOKEN_PREVIOUS;
});

describe('POST /oauth/token', () => {
  it('emite token opaco de 30 minutos e guarda só o hash', async () => {
    const response = await request(app).post('/oauth/token')
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body.token_type).toBe('Bearer');
    expect(response.body.expires_in).toBe(1800);
    expect(response.body.scope).toBe('transacoes:ler sync:executar revisao:ler revisao:confirmar saude:ler categorias:corrigir contas:ler');
    const token = response.body.access_token as string;
    expect(token.startsWith('mfa_')).toBe(true);
    const [record] = [...store.records.values()];
    expect(record!.token_hash).toBe(hashToken(token));
    expect(JSON.stringify(record)).not.toContain(token);
    expect(new Date(record!.expires_at).getTime() - Date.now()).toBeGreaterThan(29 * 60 * 1000);
  });

  it('aceita JSON e credenciais via Authorization: Basic', async () => {
    const json = await request(app).post('/oauth/token')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: 'transacoes:ler' });
    expect(json.status).toBe(200);
    expect(json.body.scope).toBe('transacoes:ler');

    const basic = await request(app).post('/oauth/token')
      .set('Authorization', `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`)
      .type('form')
      .send({ grant_type: 'client_credentials' });
    expect(basic.status).toBe(200);
  });

  it('aceita client_secret no cabeçalho X-Client-Secret, com client_id no corpo', async () => {
    const response = await request(app).post('/oauth/token')
      .set('X-Client-Secret', CLIENT_SECRET)
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, scope: 'transacoes:ler' });
    expect(response.status).toBe(200);
    expect(response.body.token_type).toBe('Bearer');
    expect(response.body.expires_in).toBe(1800);
    expect(response.body.scope).toBe('transacoes:ler');
    expect(store.records.size).toBe(1);
  });

  it('X-Client-Secret tem precedência: secret do corpo é ignorado', async () => {
    // Cabeçalho certo + corpo errado: emite (o corpo não é verificado).
    const headerWins = await request(app).post('/oauth/token')
      .set('X-Client-Secret', CLIENT_SECRET)
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: 'errado' });
    expect(headerWins.status).toBe(200);

    // Cabeçalho errado + corpo certo: recusa (não combina as duas fontes).
    const headerWrong = await request(app).post('/oauth/token')
      .set('X-Client-Secret', 'errado')
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(headerWrong.status).toBe(401);
    expect(headerWrong.body.erro).toEqual({ codigo: 'invalid_client', mensagem: expect.any(String) });
    expect(store.records.size).toBe(1);
  });

  it('rejeita X-Client-Secret errado e sem client_id explícito', async () => {
    const wrongSecret = await request(app).post('/oauth/token')
      .set('X-Client-Secret', 'errado')
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID });
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body.erro.codigo).toBe('invalid_client');

    const missingClientId = await request(app).post('/oauth/token')
      .set('X-Client-Secret', CLIENT_SECRET)
      .type('form')
      .send({ grant_type: 'client_credentials' });
    expect(missingClientId.status).toBe(400);
    expect(missingClientId.body.erro.codigo).toBe('invalid_request');
    expect(store.records.size).toBe(0);
  });

  it('falhas via X-Client-Secret contam no rate limiting', async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await request(app).post('/oauth/token')
        .set('X-Client-Secret', 'errado')
        .type('form')
        .send({ grant_type: 'client_credentials', client_id: CLIENT_ID });
      expect(response.status).toBe(401);
    }
    const blocked = await request(app).post('/oauth/token')
      .set('X-Client-Secret', CLIENT_SECRET)
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeTruthy();
    expect(store.records.size).toBe(0);
  });

  it('rejeita credencial errada, grant inválido e escopo não permitido', async () => {
    const wrongSecret = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: 'errado' });
    expect(wrongSecret.status).toBe(400);
    expect(wrongSecret.body.erro.codigo).toBe('invalid_client');

    const wrongBasic = await request(app).post('/oauth/token')
      .set('Authorization', `Basic ${Buffer.from(`${CLIENT_ID}:errado`).toString('base64')}`)
      .type('form').send({ grant_type: 'client_credentials' });
    expect(wrongBasic.status).toBe(401);
    expect(wrongBasic.body.erro.codigo).toBe('invalid_client');
    expect(wrongBasic.headers['www-authenticate']).toContain('Basic');

    const wrongGrant = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'password', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(wrongGrant.status).toBe(400);
    expect(wrongGrant.body.erro.codigo).toBe('unsupported_grant_type');

    const wrongScope = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: 'admin' });
    expect(wrongScope.status).toBe(400);
    expect(wrongScope.body.erro.codigo).toBe('invalid_scope');
    expect(store.records.size).toBe(0);

    // Escopo de correção pontual (issue #17, fase 2a) emite sozinho.
    const corrigir = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: 'categorias:corrigir' });
    expect(corrigir.status).toBe(200);
    expect(corrigir.body.scope).toBe('categorias:corrigir');
  });

  it('falha fechada sem variáveis configuradas', async () => {
    delete process.env.OAUTH_CLIENT_ID;
    delete process.env.OAUTH_CLIENT_SECRET_HASH;
    const response = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(response.status).toBe(503);
    expect(response.body.erro.codigo).toBe('temporarily_unavailable');
    expect(store.records.size).toBe(0);
  });

  it('falha fechada sem a tabela da migração 004', async () => {
    store.fail = true;
    const response = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(response.status).toBe(503);
    expect(response.body.erro.codigo).toBe('temporarily_unavailable');
  });

  it('limita tentativas falhas repetidas do mesmo IP', async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await request(app).post('/oauth/token').type('form')
        .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: 'errado' });
      expect(response.status).toBe(400);
    }
    const blocked = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeTruthy();
  });
});

describe('rotas protegidas por escopo', () => {
  it('aceita token OAuth2 com o escopo da rota', async () => {
    const token = await issueToken(app, 'transacoes:ler');
    const response = await request(app).get('/transacoes').set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
  });

  it('retorna 403 quando o token não tem o escopo da rota', async () => {
    const token = await issueToken(app, 'transacoes:ler');
    const sync = await request(app)
      .post('/sync/item/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
      .set('Authorization', `Bearer ${token}`);
    expect(sync.status).toBe(403);
    expect(sync.body.erro).toEqual({ codigo: 'insufficient_scope', mensagem: 'Escopo necessário: sync:executar' });
    expect(sync.headers['www-authenticate']).toContain('insufficient_scope');
    const review = await request(app).get('/revisao/categorias').set('Authorization', `Bearer ${token}`);
    expect(review.status).toBe(403);
  });

  it('retorna 401 para token expirado, revogado ou inexistente', async () => {
    const expired = await issueToken(app);
    store.records.get(hashToken(expired))!.expires_at = new Date(Date.now() - 1000).toISOString();
    const expiredResponse = await request(app).get('/transacoes').set('Authorization', `Bearer ${expired}`);
    expect(expiredResponse.status).toBe(401);
    expect(expiredResponse.headers['www-authenticate']).toContain('invalid_token');

    const revoked = await issueToken(app);
    store.records.get(hashToken(revoked))!.revoked_at = new Date().toISOString();
    expect((await request(app).get('/transacoes').set('Authorization', `Bearer ${revoked}`)).status).toBe(401);

    expect((await request(app).get('/transacoes').set('Authorization', 'Bearer mfa_inexistente')).status).toBe(401);
    expect((await request(app).get('/transacoes')).status).toBe(401);
  });

  it('token fixo continua aceito na transição, com todos os escopos', async () => {
    expect((await request(app).get('/transacoes').set('Authorization', 'Bearer token-fixo')).status).toBe(200);
    expect((await request(app).get('/revisao/categorias').set('Authorization', 'Bearer token-fixo')).status).toBe(200);
    process.env.MUSE_API_TOKEN_PREVIOUS = 'token-antigo';
    expect((await request(app).get('/transacoes').set('Authorization', 'Bearer token-antigo')).status).toBe(200);
  });

  it('sem MUSE_API_TOKEN, só OAuth2 funciona', async () => {
    delete process.env.MUSE_API_TOKEN;
    expect((await request(app).get('/transacoes').set('Authorization', 'Bearer token-fixo')).status).toBe(401);
    const token = await issueToken(app, 'transacoes:ler');
    expect((await request(app).get('/transacoes').set('Authorization', `Bearer ${token}`)).status).toBe(200);
  });

  it('degrada sem a tabela: OAuth2 503, token fixo intacto', async () => {
    const token = await issueToken(app);
    store.fail = true;
    expect((await request(app).get('/transacoes').set('Authorization', `Bearer ${token}`)).status).toBe(503);
    expect((await request(app).get('/transacoes').set('Authorization', 'Bearer token-fixo')).status).toBe(200);
  });

  it('emissão apaga tokens expirados oportunisticamente', async () => {
    store.records.set('a'.repeat(64), {
      token_hash: 'a'.repeat(64),
      client_id: CLIENT_ID,
      scopes: ['transacoes:ler'],
      expires_at: new Date(Date.now() - 60_000).toISOString()
    });
    await issueToken(app);
    expect(store.records.has('a'.repeat(64))).toBe(false);
    expect(store.records.size).toBe(1);
  });
});
