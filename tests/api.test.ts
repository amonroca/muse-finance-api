import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository, PageQuery } from '../src/repositories/finance';
import { SyncService } from '../src/services/sync';
import { Transaction } from '../src/types/domain';

const rows: Transaction[] = ['a', 'b', 'c'].map((id) => ({
  id, external_id: id, item_id: 'item', account_id: 'account', data_hora: '2026-12-09T15:34:00.123456+00:00', descricao: id, estabelecimento: null,
  valor_centavos: 100, origem: 'conta_corrente', forma_pagamento: 'pix', categoria: 'Outros', tipo: 'debito', parcela_atual: null, parcela_total: null, raw_payload: null
}));
const list = vi.fn(async (query: PageQuery) => {
  const filtered = query.cursorId ? rows.filter((row) => row.id > query.cursorId!) : rows;
  return (query.since || query.cursorTime ? filtered : filtered.slice(-query.limit)).slice(0, query.limit);
});
const repository = { list, log: vi.fn(async () => 1), logStatus: vi.fn(async () => undefined) } as unknown as FinanceRepository;
const sync = { syncItem: vi.fn(async () => 3) } as unknown as SyncService;
const app = createApp(new FinanceController(repository, sync));

beforeEach(() => { process.env.MUSE_API_TOKEN = 'secret'; delete process.env.MUSE_API_TOKEN_PREVIOUS; delete process.env.PLUGGY_WEBHOOK_SECRET; list.mockClear(); });
afterEach(() => { delete process.env.MUSE_API_TOKEN; delete process.env.MUSE_API_TOKEN_PREVIOUS; delete process.env.PLUGGY_WEBHOOK_SECRET; });

describe('API Muse', () => {
  it('retorna métricas do sync manual sem contar duplicadas e ignoradas como processadas', async () => {
    vi.mocked(sync.syncItem).mockImplementationOnce(async (_item, _date, metrics, contas) => {
      Object.assign(metrics!, { inseridas: 2, atualizadas: 1, ignoradas: 3, duplicadas: 4 });
      contas!.push({ conta_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', motivo: 'subtipo_ausente' });
      return 10;
    });
    const response = await request(app).post('/sync/item/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
      .set('Authorization', ['Bearer', process.env.MUSE_API_TOKEN].join(' '));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      item_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', transacoes_processadas: 3,
      transacoes_inseridas: 2, transacoes_atualizadas: 1, transacoes_ignoradas: 3, transacoes_duplicadas: 4,
      contas_ignoradas: { quantidade: 1, contas: [{ conta_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', motivo: 'subtipo_ausente' }] }
    });
  });
  it('padroniza erros de autenticação, entrada, rota, webhook e servidor', async () => {
    const unauthorized = await request(app).get('/transacoes');
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body).toEqual({ erro: { codigo: 'unauthorized', mensagem: 'Unauthorized' } });
    const invalid = await request(app).get('/transacoes?limite=0').set('Authorization', `Bearer ${process.env.MUSE_API_TOKEN}`);
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({ erro: { codigo: 'invalid_request', mensagem: 'Parâmetros de paginação inválidos' } });
    const missing = await request(app).get('/inexistente');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ erro: { codigo: 'not_found', mensagem: expect.any(String) } });
    const malformed = await request(app).post('/oauth/token').set('Content-Type', 'application/json').send('{');
    expect(malformed.status).toBe(400);
    expect(malformed.body.erro).toEqual({ codigo: 'invalid_request', mensagem: expect.any(String) });
    const review = await request(app).post('/revisao/categorias/confirmar').set('Authorization', `Bearer ${process.env.MUSE_API_TOKEN}`).send({});
    expect(review.status).toBe(400);
    expect(review.body.erro).toEqual({ codigo: 'invalid_request', mensagem: 'Payload inválido' });
    const webhook = await request(app).post('/webhooks/pluggy').send({});
    expect(webhook.status).toBe(503);
    expect(webhook.body.erro).toEqual({ codigo: 'temporarily_unavailable', mensagem: expect.any(String) });
    list.mockRejectedValueOnce(new Error('database details'));
    const failed = await request(app).get('/transacoes').set('Authorization', `Bearer ${process.env.MUSE_API_TOKEN}`);
    expect(failed.status).toBe(500);
    expect(failed.body.erro).toEqual({ codigo: 'internal_error', mensagem: 'Internal Server Error' });
  });
  it('ignora parâmetros desconhecidos sem alterar a resposta', async () => {
    const baseline = await request(app).get('/transacoes?limite=2').set('Authorization', `Bearer ${process.env.MUSE_API_TOKEN}`);
    const response = await request(app).get('/transacoes?limite=2&extra=valor').set('Authorization', `Bearer ${process.env.MUSE_API_TOKEN}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(baseline.body);
  });
  it('exige Bearer válido e aceita token anterior na rotação', async () => {
    expect((await request(app).get('/transacoes')).status).toBe(401);
    expect((await request(app).get('/transacoes').set('Authorization', 'Bearer wrong')).status).toBe(401);
    process.env.MUSE_API_TOKEN_PREVIOUS = 'old';
    expect((await request(app).get('/transacoes').set('Authorization', 'Bearer old')).status).toBe(200);
  });
  it('pagina empates sem perder registros e preserva precisão no cursor', async () => {
    const first = await request(app).get('/transacoes').query({ desde: '2026-12-09T15:34:00Z', limite: '2' }).set('Authorization', 'Bearer secret');
    expect(first.status).toBe(200);
    expect(first.body.transacoes.map((row: Transaction) => row.id)).toEqual(['a', 'b']);
    expect(first.body.transacoes[0].data_hora).toBe('2026-12-09T12:34:00.123-03:00');
    const second = await request(app).get('/transacoes').query({ cursor: first.body.cursor, limite: '2' }).set('Authorization', 'Bearer secret');
    expect(second.status).toBe(200);
    expect(list.mock.calls[1]?.[0].cursorTime).toBe('2026-12-09T15:34:00.123456+00:00');
    expect(second.body.transacoes.map((row: Transaction) => row.id)).toEqual(['c']);
    expect(second.body.cursor).toBeNull();
  });
  it('retorna os mais recentes em ordem crescente sem desde', async () => {
    const response = await request(app).get('/transacoes').query({ limite: '2' }).set('Authorization', 'Bearer secret');
    expect(response.body.transacoes.map((row: Transaction) => row.id)).toEqual(['b', 'c']);
    expect(response.body.cursor).toBeNull();
  });
  it('rejeita parâmetros e cursor inválidos', async () => {
    expect((await request(app).get('/transacoes?limite=0').set('Authorization', 'Bearer secret')).status).toBe(400);
    expect((await request(app).get('/transacoes?cursor=abc').set('Authorization', 'Bearer secret')).status).toBe(400);
  });
  it('rejeita webhook quando o segredo está ausente ou vazio', async () => {
    vi.mocked(repository.log).mockClear();
    vi.mocked(sync.syncItem).mockClear();
    for (const secret of [undefined, '']) {
      if (secret === undefined) delete process.env.PLUGGY_WEBHOOK_SECRET;
      else process.env.PLUGGY_WEBHOOK_SECRET = secret;
      const payload = { event: 'item/updated', itemId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
      expect((await request(app).post('/webhooks/pluggy').send(payload)).status).toBe(503);
      expect((await request(app).post('/webhooks/pluggy').set('X-Webhook-Secret', 'anything').send(payload)).status).toBe(503);
    }
    expect(repository.log).not.toHaveBeenCalled();
    expect(sync.syncItem).not.toHaveBeenCalled();
  });
  it('verifica segredo do webhook quando configurado', async () => {
    process.env.PLUGGY_WEBHOOK_SECRET = 'webhook-secret';
    expect((await request(app).post('/webhooks/pluggy').send({ event: 'item/updated' })).status).toBe(401);
    expect((await request(app).post('/webhooks/pluggy').set('X-Webhook-Secret', 'wrong').send({ event: 'item/updated' })).status).toBe(401);
    expect((await request(app).post('/webhooks/pluggy').set('X-Webhook-Secret', 'webhook-secret').send({ event: 'item/updated', itemId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).status).toBe(200);
  });
});