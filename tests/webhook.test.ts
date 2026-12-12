import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import { ItemHealthService } from '../src/services/item-health';
import { dataInicialJanela, JANELA_RECONCILIACAO_DIAS, JANELA_WEBHOOK_DIAS, SyncService } from '../src/services/sync';

const itemId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const repository = {
  log: vi.fn(async () => 1),
  logStatus: vi.fn(async () => undefined),
  markDeleted: vi.fn(async (_itemId: string, _ids: string[], _fonte: string, _agora: string) => 0)
};
const sync = { syncItem: vi.fn(async (_itemId: string, _dateFrom?: string) => 0) };
// Relógio fixo: a janela de 45 dias a partir de 2026-12-12 começa em 2026-10-28.
const app = createApp(new FinanceController(
  repository as unknown as FinanceRepository,
  sync as unknown as SyncService,
  undefined,
  undefined,
  () => new Date('2026-12-12T15:00:00Z')
));

beforeEach(() => {
  vi.stubEnv('PLUGGY_WEBHOOK_SECRET', 'segredo-teste');
  vi.stubEnv('PLUGGY_CLIENT_ID', 'cliente-teste');
  vi.clearAllMocks();
  vi.spyOn(ItemHealthService.prototype, 'record').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function enviar(payload: object) {
  return request(app).post('/webhooks/pluggy').set('X-Webhook-Secret', 'segredo-teste').send(payload);
}

describe('processamento de webhook Pluggy', () => {
  it('rejeita payload inválido e cliente diferente sem processar', async () => {
    expect((await enviar({ event: 'item/updated', itemId: 'inválido' })).status).toBe(400);
    expect((await enviar({ event: 'item/updated', itemId, clientId: 'outro' })).status).toBe(403);
    expect(repository.log).not.toHaveBeenCalled();
    expect(sync.syncItem).not.toHaveBeenCalled();
  });

  it('sincroniza eventos relevantes e registra sucesso', async () => {
    const payload = { event: 'transactions/created', itemId, clientId: 'cliente-teste', status: 'UPDATED' };
    const response = await enviar(payload);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(repository.log).toHaveBeenCalledWith(payload.event, itemId, payload);
    expect(sync.syncItem).toHaveBeenCalledWith(itemId, '2026-10-28');
    expect(ItemHealthService.prototype.record).toHaveBeenCalledWith({
      itemId, status: 'ok', detalhe: null, pluggyStatus: 'UPDATED', sincronizou: true, fonte: 'webhook'
    });
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'completed');
  });

  it.each(['item/updated', 'transactions/created', 'transactions/updated'])(
    'evento %s sincroniza a janela de 45 dias, não o histórico completo', async (event) => {
      expect((await enviar({ event, itemId })).status).toBe(200);
      expect(sync.syncItem).toHaveBeenCalledWith(itemId, '2026-10-28');
    });

  it('item/created mantém o sync completo (backfill inicial)', async () => {
    expect((await enviar({ event: 'item/created', itemId })).status).toBe(200);
    expect(sync.syncItem).toHaveBeenCalledWith(itemId, undefined);
  });

  it('webhook concorrente do mesmo item é ignorado sem segundo sync; item diferente não é bloqueado', async () => {
    const outroItem = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    let liberarSync!: () => void;
    sync.syncItem.mockImplementationOnce(
      () => new Promise<number>((resolve) => { liberarSync = () => resolve(0); }));
    const primeira = enviar({ event: 'transactions/created', itemId }).then((response) => response);
    await vi.waitFor(() => expect(sync.syncItem).toHaveBeenCalledTimes(1));

    const duplicada = await enviar({ event: 'transactions/updated', itemId });
    expect(duplicada.status).toBe(200);
    expect(duplicada.body).toEqual({ ok: true });
    expect(sync.syncItem).toHaveBeenCalledTimes(1);
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'ignored');
    expect(ItemHealthService.prototype.record).not.toHaveBeenCalled();

    const outro = await enviar({ event: 'transactions/created', itemId: outroItem });
    expect(outro.status).toBe(200);
    expect(sync.syncItem).toHaveBeenCalledTimes(2);
    expect(sync.syncItem).toHaveBeenLastCalledWith(outroItem, '2026-10-28');

    liberarSync();
    expect((await primeira).status).toBe(200);
    expect(sync.syncItem).toHaveBeenCalledTimes(2);
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'completed');
  });

  it('registra falha do sync sem expor detalhes na resposta', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    sync.syncItem.mockRejectedValueOnce(new Error('detalhe privado'));
    const response = await enviar({ event: 'item/updated', itemId });
    expect(response.status).toBe(500);
    expect(JSON.stringify(response.body)).not.toContain('detalhe privado');
    expect(ItemHealthService.prototype.record).toHaveBeenCalledWith({
      itemId, status: 'error', detalhe: 'detalhe privado', pluggyStatus: null, fonte: 'webhook'
    });
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'failed');
    expect(log).toHaveBeenCalledWith({
      mensagem: 'Falha ao processar requisição', rota: '/webhooks/pluggy', item: itemId, evento: 'item/updated'
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('detalhe privado');
  });

  it('registra e ignora evento desconhecido sem sincronizar ou alterar saúde', async () => {
    expect((await enviar({ event: 'evento/desconhecido', itemId })).status).toBe(200);
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'ignored');
    expect(sync.syncItem).not.toHaveBeenCalled();
    expect(ItemHealthService.prototype.record).not.toHaveBeenCalled();
  });

  it('transactions/deleted marca tombstone restrito ao item, sem sync nem saúde', async () => {
    repository.markDeleted.mockResolvedValueOnce(2);
    const payload = {
      event: 'transactions/deleted', itemId, clientId: 'cliente-teste',
      accountId: 'conta-1', transactionIds: ['tx-1', 'tx-2', 'tx-1']
    };
    const response = await enviar(payload);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    // Ids deduplicados, fonte webhook, instante do relógio injetado.
    expect(repository.markDeleted).toHaveBeenCalledWith(
      itemId, ['tx-1', 'tx-2'], 'webhook', '2026-12-12T15:00:00.000Z');
    expect(sync.syncItem).not.toHaveBeenCalled();
    expect(ItemHealthService.prototype.record).not.toHaveBeenCalled();
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'completed');
  });

  it('transactions/deleted com id desconhecido ou já excluído é no-op completed', async () => {
    repository.markDeleted.mockResolvedValueOnce(0);
    const response = await enviar({ event: 'transactions/deleted', itemId, transactionIds: ['desconhecida'] });
    expect(response.status).toBe(200);
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'completed');
    expect(sync.syncItem).not.toHaveBeenCalled();
  });

  it('transactions/deleted aceita chunk grande de ids', async () => {
    const transactionIds = Array.from({ length: 1000 }, (_, index) => `tx-${index}`);
    const response = await enviar({ event: 'transactions/deleted', itemId, transactionIds });
    expect(response.status).toBe(200);
    expect(repository.markDeleted).toHaveBeenCalledWith(
      itemId, transactionIds, 'webhook', '2026-12-12T15:00:00.000Z');
  });

  it('rejeita transactions/deleted e item/deleted inválidos sem processar', async () => {
    const invalidos = [
      { event: 'transactions/deleted', itemId: 'inválido', transactionIds: ['tx-1'] },
      { event: 'transactions/deleted', itemId },
      { event: 'transactions/deleted', itemId, transactionIds: 'tx-1' },
      { event: 'transactions/deleted', itemId, transactionIds: [] },
      { event: 'transactions/deleted', itemId, transactionIds: [''] },
      { event: 'transactions/deleted', itemId, transactionIds: [123] },
      { event: 'transactions/deleted', itemId, transactionIds: Array.from({ length: 5001 }, (_, i) => `tx-${i}`) },
      { event: 'item/deleted', itemId: 'inválido' },
      { event: 'item/deleted' }
    ];
    for (const payload of invalidos) {
      expect((await enviar(payload)).status).toBe(400);
    }
    expect(repository.log).not.toHaveBeenCalled();
    expect(repository.markDeleted).not.toHaveBeenCalled();
    expect(sync.syncItem).not.toHaveBeenCalled();
  });

  it('item/deleted só alerta na saúde, sem apagar nem sincronizar', async () => {
    const response = await enviar({ event: 'item/deleted', itemId, clientId: 'cliente-teste' });
    expect(response.status).toBe(200);
    expect(ItemHealthService.prototype.record).toHaveBeenCalledWith({
      itemId, status: 'error',
      detalhe: 'Item excluído na Pluggy: histórico mantido; remova o item de PLUGGY_ITEM_IDS ou reconecte o item.',
      pluggyStatus: null, fonte: 'webhook'
    });
    expect(repository.markDeleted).not.toHaveBeenCalled();
    expect(sync.syncItem).not.toHaveBeenCalled();
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'completed');
  });

  it('falha ao marcar tombstone registra failed e retorna 500 para a Pluggy reenviar', async () => {
    repository.markDeleted.mockRejectedValueOnce(new Error('coluna excluida_em não existe'));
    const response = await enviar({ event: 'transactions/deleted', itemId, transactionIds: ['tx-1'] });
    expect(response.status).toBe(500);
    expect(JSON.stringify(response.body)).not.toContain('excluida_em');
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'failed');
  });

  it.each([
    ['INVALID_CREDENTIALS', 'needs_attention'],
    ['OTHER_ERROR', 'error']
  ])('registra evento de erro %s como %s', async (code, status) => {
    expect((await enviar({ event: 'item/error', itemId, error: { code, message: 'falha' } })).status).toBe(200);
    expect(ItemHealthService.prototype.record).toHaveBeenCalledWith({
      itemId, status, detalhe: `${code}: falha`, pluggyStatus: null, fonte: 'webhook'
    });
    expect(repository.logStatus).toHaveBeenCalledWith(1, 'completed');
    expect(sync.syncItem).not.toHaveBeenCalled();
  });
});

describe('janelas de sincronização (issue #4)', () => {
  it('constantes: webhook 45 dias, reconciliação 90 dias', () => {
    expect(JANELA_WEBHOOK_DIAS).toBe(45);
    expect(JANELA_RECONCILIACAO_DIAS).toBe(90);
  });

  it('dataInicialJanela subtrai os dias em UTC, cruzando mês e ano', () => {
    expect(dataInicialJanela(45, new Date('2026-12-12T15:00:00Z'))).toBe('2026-10-28');
    expect(dataInicialJanela(90, new Date('2026-12-12T15:00:00Z'))).toBe('2026-09-13');
    expect(dataInicialJanela(45, new Date('2026-01-15T00:00:00Z'))).toBe('2025-12-01');
    expect(dataInicialJanela(1, new Date('2024-03-01T23:59:59Z'))).toBe('2024-02-29');
  });
});
