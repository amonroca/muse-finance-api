import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinanceRepository } from '../src/repositories/finance';
import { ContaIgnorada, PluggyClient } from '../src/services/pluggy';
import { SyncService } from '../src/services/sync';

const ids = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('contas Pluggy ignoradas', () => {
  it('registra e relata contas fora do filtro em todas as páginas, sem dados sensíveis', async () => {
    vi.stubEnv('PLUGGY_CLIENT_ID', 'cliente-teste');
    vi.stubEnv('PLUGGY_CLIENT_SECRET', 'segredo-teste');
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const path = String(url);
      if (path.endsWith('/auth')) return Response.json({ apiKey: 'chave-teste' });
      if (path.includes('/items/')) return Response.json({ id: ids[0], connector: { id: 1 } });
      if (path.includes('/accounts?')) {
        const page = new URL(path).searchParams.get('page');
        return Response.json(page === '1' ? { totalPages: 2, results: [
          { id: ids[0], type: 'BANK', subtype: 'CHECKING_ACCOUNT' },
          { id: ids[1], type: 'BANK', subtype: 'SAVINGS_ACCOUNT', name: 'nome privado', number: '123456' },
          { id: ids[2], type: 'CREDIT', subtype: 'CREDIT_CARD' }
        ] } : { totalPages: 2, results: [
          { id: ids[3], type: 'BANK', subtype: null },
          { id: ids[4], type: 'OTHER', subtype: 'outro dado privado' },
          { id: 'identificador privado', type: 'BANK' }
        ] });
      }
      if (path.includes('/v2/transactions?')) return Response.json({ results: [], next: null });
      throw new Error('URL inesperada');
    });
    vi.stubGlobal('fetch', fetchMock);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const repository = {
      rules: vi.fn(async () => []), upsert: vi.fn(async () => undefined),
      memoryEntries: vi.fn(async () => []), cnpjCacheEntries: vi.fn(async () => [])
    } as unknown as FinanceRepository;
    const ignoradas: ContaIgnorada[] = [];

    await new SyncService(new PluggyClient(), repository).syncItem(ids[0]!, undefined, undefined, ignoradas);

    expect(ignoradas).toEqual([
      { conta_id: ids[1], motivo: 'tipo_ou_subtipo_nao_suportado' },
      { conta_id: ids[3], motivo: 'subtipo_ausente' },
      { conta_id: ids[4], motivo: 'tipo_ou_subtipo_nao_suportado' },
      { conta_id: null, motivo: 'subtipo_ausente' }
    ]);
    expect(warning.mock.calls).toEqual(ignoradas.map((conta) => [{ evento: 'conta_ignorada', ...conta }]));
    const transacoes = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/v2/transactions?'));
    expect(transacoes.map((url) => new URL(url).searchParams.get('accountId'))).toEqual([ids[0], ids[2]]);
  });
});
