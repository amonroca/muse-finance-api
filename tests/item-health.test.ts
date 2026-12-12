import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import {
  healthStatusFromPluggy,
  ItemHealthRecord,
  ItemHealthService,
  ItemHealthStore
} from '../src/services/item-health';
import { OAuthService, OAuthTokenRecord, OAuthTokenStore } from '../src/services/oauth';
import { PluggyClient, PluggyError, PluggyItemStatus } from '../src/services/pluggy';
import { ReconcileService } from '../src/services/reconcile';
import { SyncService } from '../src/services/sync';

const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_ID = 'muse';
const CLIENT_SECRET = 'segredo-de-teste';
const SECRET_HASH = createHash('sha256').update(CLIENT_SECRET).digest('hex');

class MemoryHealthStore implements ItemHealthStore {
  records = new Map<string, ItemHealthRecord>();
  events: Array<{ eventType: string; itemId: string | null; payload: unknown }> = [];
  fail = false;
  async getItemHealth(itemId: string): Promise<ItemHealthRecord | null> {
    if (this.fail) throw new Error('relation "pluggy_item_health" does not exist');
    return this.records.get(itemId) ?? null;
  }
  async upsertItemHealth(record: ItemHealthRecord): Promise<void> {
    if (this.fail) throw new Error('relation "pluggy_item_health" does not exist');
    this.records.set(record.item_id, { ...record });
  }
  async listItemHealth(): Promise<ItemHealthRecord[]> {
    if (this.fail) throw new Error('relation "pluggy_item_health" does not exist');
    return [...this.records.values()];
  }
  async log(eventType: string, itemId: string | null, payload: unknown): Promise<number> {
    this.events.push({ eventType, itemId, payload });
    return this.events.length;
  }
  async logStatus(): Promise<void> { return undefined; }
  alerts(): number {
    return this.events.filter((event) => event.eventType === 'item/health-alert').length;
  }
}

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

function buildApp(health: MemoryHealthStore, syncImpl: (itemId: string) => Promise<number> = async () => 0) {
  const repository = {
    list: vi.fn(async () => []),
    log: (eventType: string, itemId: string | null, payload: unknown) => health.log(eventType, itemId, payload),
    logStatus: vi.fn(async () => undefined),
    getItemHealth: (itemId: string) => health.getItemHealth(itemId),
    upsertItemHealth: (record: ItemHealthRecord) => health.upsertItemHealth(record),
    listItemHealth: () => health.listItemHealth()
  } as unknown as FinanceRepository;
  const sync = { syncItem: vi.fn(syncImpl) } as unknown as SyncService;
  const oauth = new OAuthService(new MemoryTokenStore());
  return { app: createApp(new FinanceController(repository, sync, undefined, oauth), oauth), sync };
}

async function issueToken(app: ReturnType<typeof buildApp>['app'], scope: string) {
  const response = await request(app).post('/oauth/token')
    .type('form')
    .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope });
  expect(response.status).toBe(200);
  return response.body.access_token as string;
}

describe('ItemHealthService', () => {
  it.each([
    ['needs_attention', 'Reautenticar'],
    ['error', 'Verificar o item']
  ] as const)('mantém a orientação de %s quando a verificação fica stale', async (status, orientacao) => {
    const store = new MemoryHealthStore();
    store.records.set(ITEM, {
      item_id: ITEM, status, detalhe: null, pluggy_status: null,
      ultima_verificacao: '2026-12-12T08:00:00.000Z',
      ultima_sincronizacao_ok: null, estado_desde: '2026-12-12T08:00:00.000Z',
      falhas_consecutivas: 1
    });
    const health = new ItemHealthService(store, () => new Date('2026-12-12T12:00:00.001Z'));

    const result = await health.health();
    expect(result.itens[0]).toMatchObject({ status: 'stale' });
    expect(result.itens[0]?.acao_recomendada).toContain(orientacao);
  });

  it('inclui itens configurados sem registro e detecta verificações antigas', async () => {
    const store = new MemoryHealthStore();
    let clock = new Date('2026-12-12T12:00:00Z');
    const health = new ItemHealthService(store, () => clock);
    const outro = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    expect(await health.health([ITEM, outro, ITEM])).toMatchObject({
      ok: false,
      itens: [
        { item_id: ITEM, status: 'desconhecido', ultima_verificacao: null, estado_desde: null },
        { item_id: outro, status: 'desconhecido' }
      ]
    });
    await health.record({ itemId: ITEM, status: 'ok', sincronizou: true, fonte: 'reconcile' });
    expect(await health.health([ITEM, outro])).toMatchObject({
      ok: false, itens: [{ item_id: ITEM, status: 'ok' }, { item_id: outro, status: 'desconhecido' }]
    });
    clock = new Date('2026-12-12T14:00:00Z');
    expect((await health.health([ITEM])).ok).toBe(true);
    clock = new Date('2026-12-12T14:00:00.001Z');
    expect(await health.health([ITEM])).toMatchObject({ ok: false, itens: [{ status: 'stale' }] });
    expect(store.records.get(ITEM)?.status).toBe('ok');
  });

  it('transição ok -> needs_attention alerta uma vez; permanência só sobe o contador', async () => {
    const store = new MemoryHealthStore();
    let clock = new Date('2026-12-11T22:05:00-03:00');
    const health = new ItemHealthService(store, () => clock);

    await health.record({ itemId: ITEM, status: 'ok', sincronizou: true, fonte: 'reconcile' });
    expect(store.alerts()).toBe(0);

    clock = new Date('2026-12-11T23:05:00-03:00');
    await health.record({ itemId: ITEM, status: 'needs_attention', detalhe: 'MFA', pluggyStatus: 'WAITING_USER_INPUT', fonte: 'reconcile' });
    expect(store.alerts()).toBe(1);
    expect(store.records.get(ITEM)).toMatchObject({
      status: 'needs_attention',
      falhas_consecutivas: 1,
      estado_desde: '2026-12-12T02:05:00.000Z',
      ultima_sincronizacao_ok: '2026-12-12T01:05:00.000Z'
    });

    // As 10 reconciliações seguintes da noite: sem alerta novo.
    for (let hour = 0; hour < 10; hour++) {
      clock = new Date(clock.getTime() + 3_600_000);
      await health.record({ itemId: ITEM, status: 'needs_attention', detalhe: 'MFA', fonte: 'reconcile' });
    }
    expect(store.alerts()).toBe(1);
    expect(store.records.get(ITEM)).toMatchObject({
      falhas_consecutivas: 11,
      estado_desde: '2026-12-12T02:05:00.000Z'
    });
  });

  it('volta a ok limpa o contador e registra recuperação', async () => {
    const store = new MemoryHealthStore();
    const health = new ItemHealthService(store);
    await health.record({ itemId: ITEM, status: 'error', detalhe: 'boom', fonte: 'webhook' });
    await health.record({ itemId: ITEM, status: 'error', detalhe: 'boom', fonte: 'reconcile' });
    expect(store.records.get(ITEM)?.falhas_consecutivas).toBe(2);

    await health.record({ itemId: ITEM, status: 'ok', sincronizou: true, fonte: 'reconcile' });
    const record = store.records.get(ITEM)!;
    expect(record.status).toBe('ok');
    expect(record.falhas_consecutivas).toBe(0);
    expect(record.ultima_sincronizacao_ok).not.toBeNull();
    expect(store.events.map((event) => event.eventType))
      .toEqual(['item/health-alert', 'item/health-recovered']);
  });

  it('managed_externally é estado normal: sem alerta, zera falhas e recupera de needs_attention', async () => {
    const store = new MemoryHealthStore();
    const health = new ItemHealthService(store);
    // Alarme falso da issue #31: item Meu Pluggy preso em needs_attention.
    await health.record({ itemId: ITEM, status: 'needs_attention', detalhe: 'MeuPluggy item cant be updated', fonte: 'reconcile' });
    expect(store.alerts()).toBe(1);

    await health.record({ itemId: ITEM, status: 'managed_externally', detalhe: 'Item gerenciado pelo Meu Pluggy', pluggyStatus: 'UPDATED', sincronizou: true, fonte: 'reconcile' });
    await health.record({ itemId: ITEM, status: 'managed_externally', sincronizou: true, fonte: 'reconcile' });

    const record = store.records.get(ITEM)!;
    expect(record.status).toBe('managed_externally');
    expect(record.falhas_consecutivas).toBe(0);
    expect(record.ultima_sincronizacao_ok).not.toBeNull();
    expect(store.alerts()).toBe(1); // nenhum alerta novo
    expect(store.events.map((event) => event.eventType))
      .toEqual(['item/health-alert', 'item/health-recovered']);

    const view = await health.health();
    expect(view.ok).toBe(true);
    expect(view.itens[0]).toMatchObject({ status: 'managed_externally' });
    expect(view.itens[0]?.acao_recomendada).toContain('Nenhuma ação necessária');
    expect(view.itens[0]?.acao_recomendada).toContain('24h');
  });

  it('sem a tabela (migração 005 pendente), registrar nunca lança', async () => {
    const store = new MemoryHealthStore();
    store.fail = true;
    const health = new ItemHealthService(store);
    await expect(
      health.record({ itemId: ITEM, status: 'needs_attention', fonte: 'reconcile' })
    ).resolves.toBeUndefined();
    await expect(health.health()).rejects.toThrow('pluggy_item_health');
  });

  it('mapeia status crus da Pluggy', () => {
    expect(healthStatusFromPluggy('UPDATED')).toBe('ok');
    expect(healthStatusFromPluggy('UPDATING')).toBe('updating');
    expect(healthStatusFromPluggy('WAITING_USER_INPUT')).toBe('needs_attention');
    expect(healthStatusFromPluggy('LOGIN_ERROR')).toBe('needs_attention');
    expect(healthStatusFromPluggy('INVALID_CREDENTIALS')).toBe('needs_attention');
    expect(healthStatusFromPluggy('OUTDATED')).toBe('error');
    expect(healthStatusFromPluggy('ALGO_NOVO')).toBe('desconhecido');
    expect(healthStatusFromPluggy(null)).toBe('desconhecido');
  });
});

describe('reconciliação alimentando a saúde', () => {
  it('needs_attention da reconciliação vira estado persistido com alerta', async () => {
    const store = new MemoryHealthStore();
    const health = new ItemHealthService(store);
    const item = (status: string): PluggyItemStatus => ({ id: ITEM, status, executionStatus: status });
    const pluggy = {
      requestItemUpdate: vi.fn(async () => ({ ...item('WAITING_USER_INPUT'), error: { code: 'MFA', message: 'token necessário' } })),
      itemStatus: vi.fn(async () => item('WAITING_USER_INPUT'))
    } as unknown as PluggyClient;
    const sync = { syncItem: vi.fn(async () => 0) } as unknown as SyncService;
    const service = new ReconcileService(pluggy, sync, { health, sleep: async () => undefined, pollIntervalMs: 1 });

    await service.reconcile([ITEM]);
    await service.reconcile([ITEM]);

    expect(store.records.get(ITEM)).toMatchObject({ status: 'needs_attention', falhas_consecutivas: 2 });
    expect(store.alerts()).toBe(1);
  });

  it('item Meu Pluggy na reconciliação vira managed_externally, coleta e não alerta', async () => {
    const store = new MemoryHealthStore();
    const health = new ItemHealthService(store);
    const pluggy = {
      requestItemUpdate: vi.fn(async () => {
        throw new PluggyError(400, null, 'Pluggy request failed (400): MeuPluggy item cant be updated');
      }),
      itemStatus: vi.fn(async (): Promise<PluggyItemStatus> => ({ id: ITEM, status: 'UPDATED', executionStatus: 'SUCCESS' }))
    } as unknown as PluggyClient;
    const sync = { syncItem: vi.fn(async () => 3) } as unknown as SyncService;
    const service = new ReconcileService(pluggy, sync, { health, sleep: async () => undefined, pollIntervalMs: 1 });

    const [result] = await service.reconcile([ITEM]);
    await service.reconcile([ITEM]);

    expect(result).toMatchObject({ outcome: 'managed_externally', transacoes_processadas: 3, error: null });
    expect(sync.syncItem).toHaveBeenCalledTimes(2);
    const record = store.records.get(ITEM)!;
    expect(record.status).toBe('managed_externally');
    expect(record.falhas_consecutivas).toBe(0);
    expect(record.ultima_sincronizacao_ok).not.toBeNull();
    expect(record.detalhe).toContain('Meu Pluggy');
    expect(store.alerts()).toBe(0);
    expect((await health.health()).ok).toBe(true);
  });
});

describe('webhooks e endpoint /saude/itens', () => {
  beforeEach(() => {
    process.env.OAUTH_CLIENT_ID = CLIENT_ID;
    process.env.OAUTH_CLIENT_SECRET_HASH = SECRET_HASH;
    process.env.PLUGGY_WEBHOOK_SECRET = 'webhook-secret';
    delete process.env.MUSE_API_TOKEN;
    delete process.env.MUSE_API_TOKEN_PREVIOUS;
  });
  afterEach(() => {
    delete process.env.OAUTH_CLIENT_ID;
    delete process.env.OAUTH_CLIENT_SECRET_HASH;
    delete process.env.PLUGGY_WEBHOOK_SECRET;
    delete process.env.MUSE_API_TOKEN;
  });

  it('webhook item/error atualiza o estado (login/MFA vira needs_attention)', async () => {
    const store = new MemoryHealthStore();
    const { app } = buildApp(store);
    const response = await request(app).post('/webhooks/pluggy')
      .set('X-Webhook-Secret', 'webhook-secret')
      .send({ event: 'item/error', itemId: ITEM, error: { code: 'LOGIN_ERROR', message: 'credenciais inválidas' } });
    expect(response.status).toBe(200);
    expect(store.records.get(ITEM)).toMatchObject({ status: 'needs_attention', falhas_consecutivas: 1 });
    expect(store.records.get(ITEM)?.detalhe).toContain('LOGIN_ERROR');
    expect(store.alerts()).toBe(1);
  });

  it('evento desconhecido é registrado e ignorado, sem tocar a saúde', async () => {
    const store = new MemoryHealthStore();
    const { app } = buildApp(store);
    await new ItemHealthService(store).record({ itemId: ITEM, status: 'needs_attention', fonte: 'reconcile' });
    const response = await request(app).post('/webhooks/pluggy')
      .set('X-Webhook-Secret', 'webhook-secret')
      .send({ event: 'item/alguma-coisa-nova', itemId: ITEM });
    expect(response.status).toBe(200);
    expect(store.records.get(ITEM)?.status).toBe('needs_attention');
  });

  it('GET /saude/itens exige o escopo saude:ler e devolve ação recomendada', async () => {
    const store = new MemoryHealthStore();
    const { app } = buildApp(store);
    await new ItemHealthService(store).record({
      itemId: ITEM, status: 'needs_attention', detalhe: 'MFA', pluggyStatus: 'WAITING_USER_INPUT', fonte: 'reconcile'
    });

    const wrongScope = await issueToken(app, 'transacoes:ler');
    expect((await request(app).get('/saude/itens').set('Authorization', `Bearer ${wrongScope}`)).status).toBe(403);
    expect((await request(app).get('/saude/itens')).status).toBe(401);

    const token = await issueToken(app, 'saude:ler');
    const response = await request(app).get('/saude/itens').set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(false);
    expect(response.body.itens).toHaveLength(1);
    expect(response.body.itens[0]).toMatchObject({ item_id: ITEM, status: 'needs_attention', falhas_consecutivas: 1 });
    expect(response.body.itens[0].acao_recomendada).toContain('Meu Pluggy');
  });

  it('GET /saude/itens inclui itens configurados mesmo com tabela vazia', async () => {
    vi.stubEnv('PLUGGY_ITEM_IDS', ITEM);
    try {
      const { app } = buildApp(new MemoryHealthStore());
      const token = await issueToken(app, 'saude:ler');
      const response = await request(app).get('/saude/itens').auth(token, { type: 'bearer' });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        ok: false, itens: [{ item_id: ITEM, status: 'desconhecido', ultima_verificacao: null }]
      });
    } finally { vi.unstubAllEnvs(); }
  });

  it('sem a tabela, /saude/itens responde 503 e o webhook continua funcionando', async () => {
    const store = new MemoryHealthStore();
    store.fail = true;
    const { app } = buildApp(store);
    const token = await issueToken(app, 'saude:ler');
    const response = await request(app).get('/saude/itens').set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(503);
    expect(response.body.erro).toEqual({ codigo: 'temporarily_unavailable', mensagem: expect.stringContaining('005') });

    const webhook = await request(app).post('/webhooks/pluggy')
      .set('X-Webhook-Secret', 'webhook-secret')
      .send({ event: 'item/updated', itemId: ITEM });
    expect(webhook.status).toBe(200);
  });
});
