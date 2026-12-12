import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import { PluggyClient, PluggyError, PluggyItemStatus } from '../src/services/pluggy';
import { configuredItemIds, ReconcileService } from '../src/services/reconcile';
import { SyncService } from '../src/services/sync';

const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const item = (status: string, executionStatus = 'SUCCESS'): PluggyItemStatus => ({ id: ITEM, status, executionStatus });

function fakePluggy(overrides: Partial<PluggyClient>): PluggyClient {
  return overrides as unknown as PluggyClient;
}
function fakeSync(impl: (itemId: string) => Promise<number>): SyncService {
  return { syncItem: vi.fn(impl) } as unknown as SyncService;
}
// Relógio fixo: a janela de 90 dias a partir de 2026-12-12 começa em 2026-09-13.
const instant = { sleep: async () => undefined, pollIntervalMs: 1, now: () => Date.parse('2026-12-12T15:00:00Z') };

describe('ReconcileService', () => {
  it('pede atualização, aguarda UPDATING terminar e sincroniza', async () => {
    const statuses = [item('UPDATING', 'LOGIN_IN_PROGRESS'), item('UPDATED')];
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => item('UPDATING', 'CREATED')),
      itemStatus: vi.fn(async () => statuses.shift()!)
    });
    const sync = fakeSync(async () => 7);
    const [result] = await new ReconcileService(pluggy, sync, instant).reconcile([ITEM]);
    expect(result).toMatchObject({ item_id: ITEM, outcome: 'updated', status: 'UPDATED', transacoes_processadas: 7, error: null });
    expect(result?.contas_ignoradas).toEqual({ quantidade: 0, contas: [] });
    expect(sync.syncItem).toHaveBeenCalledWith(ITEM, '2026-09-13', undefined, []);
  });

  it('409 (intervalo mínimo) não é falha: sincroniza o que já foi coletado', async () => {
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => {
        throw new PluggyError(409, 'CLIENT_IS_UPDATING_BEFORE_ALLOWED_FREQUENCY', 'too soon');
      }),
      itemStatus: vi.fn(async () => item('UPDATED'))
    });
    const sync = fakeSync(async () => 2);
    const [result] = await new ReconcileService(pluggy, sync, instant).reconcile([ITEM]);
    expect(result).toMatchObject({ outcome: 'skipped_too_soon', transacoes_processadas: 2, error: null });
  });

  it('MFA (WAITING_USER_INPUT) vira needs_attention e não sincroniza', async () => {
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => ({ ...item('WAITING_USER_INPUT', 'WAITING_USER_INPUT'), error: { code: 'MFA', message: 'token necessário' } })),
      itemStatus: vi.fn(async () => item('WAITING_USER_INPUT'))
    });
    const sync = fakeSync(async () => 0);
    const [result] = await new ReconcileService(pluggy, sync, instant).reconcile([ITEM]);
    expect(result).toMatchObject({ outcome: 'needs_attention', status: 'WAITING_USER_INPUT', transacoes_processadas: null, contas_ignoradas: null });
    expect(sync.syncItem).not.toHaveBeenCalled();
  });

  it('400 ao pedir atualização (parâmetro MFA) vira needs_attention', async () => {
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => {
        throw new PluggyError(400, 'CONNECTOR_REQUIRED_PARAMETER_VALIDATION_ERROR', 'mfa required');
      }),
      itemStatus: vi.fn(async () => item('UPDATED'))
    });
    const [result] = await new ReconcileService(pluggy, fakeSync(async () => 0), instant).reconcile([ITEM]);
    expect(result?.outcome).toBe('needs_attention');
  });

  it('item Meu Pluggy (400 MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED) vira managed_externally e sincroniza o disponível', async () => {
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => {
        throw new PluggyError(400, 'MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED', 'Pluggy request failed (400 MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED): MeuPluggy item cant be updated');
      }),
      itemStatus: vi.fn(async () => item('UPDATED'))
    });
    const sync = fakeSync(async () => 5);
    const [result] = await new ReconcileService(pluggy, sync, instant).reconcile([ITEM]);
    expect(result).toMatchObject({ outcome: 'managed_externally', status: 'UPDATED', transacoes_processadas: 5, error: null });
    expect(sync.syncItem).toHaveBeenCalledWith(ITEM, '2026-09-13', undefined, []);
  });

  it('inclui contas ignoradas no resultado por item', async () => {
    const pluggy = fakePluggy({ requestItemUpdate: vi.fn(async () => item('UPDATED')) });
    const conta = { conta_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', motivo: 'tipo_ou_subtipo_nao_suportado' as const };
    const sync = { syncItem: vi.fn(async (_id, _data, _metricas, contas) => {
      contas.push(conta);
      return 0;
    }) } as unknown as SyncService;
    const [result] = await new ReconcileService(pluggy, sync, instant).reconcile([ITEM]);
    expect(result?.contas_ignoradas).toEqual({ quantidade: 1, contas: [conta] });
  });

  it('item Meu Pluggy reconhecido pela mensagem, sem código na resposta', async () => {
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => {
        throw new PluggyError(400, null, 'Pluggy request failed (400): MeuPluggy item cant be updated');
      }),
      itemStatus: vi.fn(async () => item('UPDATED'))
    });
    const [result] = await new ReconcileService(pluggy, fakeSync(async () => 1), instant).reconcile([ITEM]);
    expect(result).toMatchObject({ outcome: 'managed_externally', transacoes_processadas: 1, error: null });
  });

  it('item Meu Pluggy com erro de login refletido continua needs_attention de verdade', async () => {
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => {
        throw new PluggyError(400, 'MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED', 'MeuPluggy item cant be updated');
      }),
      itemStatus: vi.fn(async () => ({ ...item('LOGIN_ERROR'), error: { code: 'LOGIN_ERROR', message: 'credenciais inválidas' } }))
    });
    const sync = fakeSync(async () => 0);
    const [result] = await new ReconcileService(pluggy, sync, instant).reconcile([ITEM]);
    expect(result).toMatchObject({ outcome: 'needs_attention', status: 'LOGIN_ERROR', transacoes_processadas: null });
    expect(sync.syncItem).not.toHaveBeenCalled();
  });

  it('erro em um item não impede os demais', async () => {
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async (id: string) => {
        if (id === ITEM) throw new PluggyError(500, null, 'boom');
        return { id: other, status: 'UPDATED', executionStatus: 'SUCCESS' };
      }),
      itemStatus: vi.fn(async () => item('UPDATED'))
    });
    const results = await new ReconcileService(pluggy, fakeSync(async () => 1), instant).reconcile([ITEM, other]);
    expect(results.map((r) => r.outcome)).toEqual(['error', 'updated']);
  });

  it('UPDATING além do orçamento vira pending (webhook sincroniza depois)', async () => {
    let clock = 0;
    const pluggy = fakePluggy({
      requestItemUpdate: vi.fn(async () => item('UPDATING')),
      itemStatus: vi.fn(async () => item('UPDATING'))
    });
    const sync = fakeSync(async () => 0);
    const service = new ReconcileService(pluggy, sync, {
      waitBudgetMs: 10, pollIntervalMs: 5,
      sleep: async (ms) => { clock += ms; },
      now: () => clock
    });
    const [result] = await service.reconcile([ITEM]);
    expect(result).toMatchObject({ outcome: 'pending', status: 'UPDATING', transacoes_processadas: null });
    expect(sync.syncItem).not.toHaveBeenCalled();
  });
});

describe('configuredItemIds', () => {
  it('lê UUIDs separados por vírgula e ignora inválidos', () => {
    expect(configuredItemIds({ PLUGGY_ITEM_IDS: `${ITEM}, lixo ,bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb` }))
      .toEqual([ITEM, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']);
    expect(configuredItemIds({})).toEqual([]);
  });
});

describe('endpoint /cron/reconcile', () => {
  const repository = { log: vi.fn(async () => 1), logStatus: vi.fn(async () => undefined) } as unknown as FinanceRepository;
  const reconcile = { reconcile: vi.fn(async () => [{ item_id: ITEM, outcome: 'updated', status: 'UPDATED', execution_status: 'SUCCESS', transacoes_processadas: 3, error: null }]) } as unknown as ReconcileService;
  const app = createApp(new FinanceController(repository, fakeSync(async () => 0), reconcile));

  beforeEach(() => { vi.clearAllMocks(); delete process.env.CRON_SECRET; delete process.env.PLUGGY_ITEM_IDS; });
  afterEach(() => { delete process.env.CRON_SECRET; delete process.env.PLUGGY_ITEM_IDS; });

  it('sem CRON_SECRET configurado, fecha o endpoint (fail-closed)', async () => {
    expect((await request(app).get('/cron/reconcile').set('Authorization', 'Bearer qualquer')).status).toBe(503);
  });

  it('exige Bearer igual ao CRON_SECRET', async () => {
    process.env.CRON_SECRET = 'segredo-cron';
    process.env.PLUGGY_ITEM_IDS = ITEM;
    expect((await request(app).get('/cron/reconcile')).status).toBe(401);
    expect((await request(app).get('/cron/reconcile').set('Authorization', 'Bearer errado')).status).toBe(401);
    const ok = await request(app).get('/cron/reconcile').set('Authorization', 'Bearer segredo-cron');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, itens: [{ item_id: ITEM, outcome: 'updated' }] });
    expect(repository.log).toHaveBeenCalledWith('cron/reconcile-summary', null, {
      itens: [{ item_id: ITEM, outcome: 'updated' }], sincronizados: 1, falhas: 0, ignorados: 0
    });
  });

  it('persiste resultados e contagens sem detalhes de erro ou contas', async () => {
    process.env.CRON_SECRET = 'segredo-cron';
    process.env.PLUGGY_ITEM_IDS = ITEM;
    vi.mocked(reconcile.reconcile).mockResolvedValueOnce([
      { item_id: ITEM, outcome: 'error', status: null, execution_status: null, transacoes_processadas: null, contas_ignoradas: null, error: 'detalhe sensível' },
      { item_id: ITEM, outcome: 'pending', status: 'UPDATING', execution_status: null, transacoes_processadas: null, contas_ignoradas: null, error: null },
      { item_id: ITEM, outcome: 'needs_attention', status: 'LOGIN_ERROR', execution_status: null, transacoes_processadas: null, contas_ignoradas: null, error: 'detalhe sensível' },
      { item_id: ITEM, outcome: 'updated', status: 'UPDATED', execution_status: 'SUCCESS', transacoes_processadas: 1, contas_ignoradas: null, error: null },
      { item_id: ITEM, outcome: 'skipped_too_soon', status: 'UPDATED', execution_status: 'SUCCESS', transacoes_processadas: 1, contas_ignoradas: null, error: null },
      { item_id: ITEM, outcome: 'managed_externally', status: 'UPDATED', execution_status: 'SUCCESS', transacoes_processadas: 1, contas_ignoradas: null, error: null }
    ]);
    const response = await request(app).post('/cron/reconcile').auth(process.env.CRON_SECRET, { type: 'bearer' });
    expect(response.body.ok).toBe(false);
    expect(repository.log).toHaveBeenCalledWith('cron/reconcile-summary', null, {
      itens: [
        { item_id: ITEM, outcome: 'error' }, { item_id: ITEM, outcome: 'pending' },
        { item_id: ITEM, outcome: 'needs_attention' }, { item_id: ITEM, outcome: 'updated' },
        { item_id: ITEM, outcome: 'skipped_too_soon' }, { item_id: ITEM, outcome: 'managed_externally' }
      ],
      sincronizados: 3, falhas: 2, ignorados: 1
    });
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'failed');
  });

  it('falha ao registrar o resumo não altera a resposta', async () => {
    process.env.CRON_SECRET = 'segredo-cron';
    process.env.PLUGGY_ITEM_IDS = ITEM;
    vi.mocked(repository.log).mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('detalhe sensível'));
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const response = await request(app).get('/cron/reconcile').auth(process.env.CRON_SECRET, { type: 'bearer' });
      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(aviso).toHaveBeenCalledWith(expect.objectContaining({ evento: 'cron/reconcile-summary' }));
      expect(JSON.stringify(aviso.mock.calls)).not.toContain('detalhe sensível');
    } finally { aviso.mockRestore(); }
  });

  it('sem PLUGGY_ITEM_IDS responde 503', async () => {
    process.env.CRON_SECRET = 'segredo-cron';
    const response = await request(app).post('/cron/reconcile').set('Authorization', 'Bearer segredo-cron');
    expect(response.status).toBe(503);
  });
});
