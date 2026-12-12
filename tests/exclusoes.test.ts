import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import { OAuthService } from '../src/services/oauth';
import { SyncService } from '../src/services/sync';
import { DeletedTransaction } from '../src/types/domain';

const rows: DeletedTransaction[] = [
  {
    id: 'pluggy-tx-a', excluida_em: '2026-12-12T15:00:00.000Z', restaurada_em: null,
    data_hora: '2026-12-09T15:34:00.000Z', descricao: 'Loja A', valor_centavos: 1000, tipo: 'debito'
  },
  {
    id: 'pluggy-tx-b', excluida_em: null, restaurada_em: '2026-12-12T16:00:00.000Z',
    data_hora: '2026-12-10T15:34:00.000Z', descricao: 'Loja B', valor_centavos: 2000, tipo: 'debito'
  }
];
const listDeleted = vi.fn(async (_desde: string | null, _limite: number) => rows);
const repository = {
  list: vi.fn(async () => []),
  listDeleted,
  log: vi.fn(async () => 1),
  logStatus: vi.fn(async () => undefined)
} as unknown as FinanceRepository;
const sync = { syncItem: vi.fn(async () => 0) } as unknown as SyncService;
// OAuth simulado: token mfa_ com escopo configurável por teste.
const oauth = { validateToken: vi.fn(async (_token: string) => ['transacoes:ler']) } as unknown as OAuthService;
const app = createApp(new FinanceController(repository, sync, undefined, oauth), oauth);

beforeEach(() => {
  process.env.MUSE_API_TOKEN = 'secret';
  vi.clearAllMocks();
  vi.mocked(oauth.validateToken).mockResolvedValue(['transacoes:ler'] as never);
});
afterEach(() => { delete process.env.MUSE_API_TOKEN; });

describe('GET /transacoes/excluidas (issue #11)', () => {
  it('exige autenticação e o escopo transacoes:ler', async () => {
    expect((await request(app).get('/transacoes/excluidas')).status).toBe(401);

    vi.mocked(oauth.validateToken).mockResolvedValueOnce(['saude:ler'] as never);
    const semEscopo = await request(app).get('/transacoes/excluidas')
      .set('Authorization', 'Bearer mfa_token-teste');
    expect(semEscopo.status).toBe(403);
    expect(semEscopo.body.erro).toEqual({
      codigo: 'insufficient_scope', mensagem: 'Escopo necessário: transacoes:ler'
    });
    expect(listDeleted).not.toHaveBeenCalled();

    const comEscopo = await request(app).get('/transacoes/excluidas')
      .set('Authorization', 'Bearer mfa_token-teste');
    expect(comEscopo.status).toBe(200);
  });

  it('retorna exclusões e restaurações com snapshot, sem desde e com limite padrão', async () => {
    const response = await request(app).get('/transacoes/excluidas')
      .set('Authorization', 'Bearer secret');
    expect(response.status).toBe(200);
    expect(listDeleted).toHaveBeenCalledWith(null, 100);
    expect(response.body).toEqual({
      excluidas: [
        {
          id: 'pluggy-tx-a', excluida_em: '2026-12-12T12:00:00.000-03:00', restaurada_em: null,
          data_hora: '2026-12-09T12:34:00.000-03:00', descricao: 'Loja A',
          valor_centavos: 1000, tipo: 'debito'
        },
        {
          id: 'pluggy-tx-b', excluida_em: null, restaurada_em: '2026-12-12T13:00:00.000-03:00',
          data_hora: '2026-12-10T12:34:00.000-03:00', descricao: 'Loja B',
          valor_centavos: 2000, tipo: 'debito'
        }
      ]
    });
  });

  it('encaminha desde e limite para o repositório (watermark inclusivo)', async () => {
    const response = await request(app)
      .get('/transacoes/excluidas?desde=2026-12-12T12%3A00%3A00-03%3A00&limite=1')
      .set('Authorization', 'Bearer secret');
    expect(response.status).toBe(200);
    expect(listDeleted).toHaveBeenCalledWith('2026-12-12T12:00:00-03:00', 1);
  });

  it('rejeita desde e limite inválidos no envelope existente', async () => {
    for (const query of ['desde=ontem', 'desde=2026-12-12', 'limite=0', 'limite=501', 'limite=-1', 'limite=abc']) {
      const response = await request(app).get(`/transacoes/excluidas?${query}`)
        .set('Authorization', 'Bearer secret');
      expect(response.status).toBe(400);
      expect(response.body.erro).toEqual({
        codigo: 'invalid_request', mensagem: 'Parâmetros de paginação inválidos'
      });
    }
    expect(listDeleted).not.toHaveBeenCalled();
  });

  it('sem a migração 009 responde 503 explicando, sem expor detalhes', async () => {
    listDeleted.mockRejectedValueOnce(new Error('function list_muse_excluidas does not exist'));
    const erro = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await request(app).get('/transacoes/excluidas')
      .set('Authorization', 'Bearer secret');
    expect(response.status).toBe(503);
    expect(response.body.erro).toEqual({
      codigo: 'temporarily_unavailable',
      mensagem: 'Feed de exclusões indisponível; verifique a migração 009 no Supabase.'
    });
    expect(JSON.stringify(response.body)).not.toContain('list_muse_excluidas');
    erro.mockRestore();
  });
});
