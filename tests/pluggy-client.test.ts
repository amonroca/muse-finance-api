import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluggyClient, PluggyError } from '../src/services/pluggy';

beforeEach(() => {
  vi.stubEnv('PLUGGY_CLIENT_ID', 'cliente-teste');
  vi.stubEnv('PLUGGY_CLIENT_SECRET', 'segredo-teste');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('cliente Pluggy', () => {
  it('renova a autenticação após 401 e reutiliza a nova chave', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ apiKey: 'chave-antiga' }))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(Response.json({ apiKey: 'chave-nova' }))
      .mockResolvedValueOnce(Response.json({ id: 'item', status: 'UPDATED' }))
      .mockResolvedValueOnce(Response.json({ id: 'item', status: 'UPDATED' }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new PluggyClient();
    await client.itemStatus('item');
    await client.itemStatus('item');
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls[1]?.[1].headers['X-API-KEY']).toBe('chave-antiga');
    expect(fetchMock.mock.calls[3]?.[1].headers['X-API-KEY']).toBe('chave-nova');
    expect(fetchMock.mock.calls[4]?.[1].headers['X-API-KEY']).toBe('chave-nova');
  });

  it.each([{ code: 'ERRO' }, { codeDescription: 'ERRO' }])('propaga código e status de erro HTTP', async (payload) => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
      .mockResolvedValueOnce(Response.json(payload, { status: 400 })));
    await expect(new PluggyClient().requestItemUpdate('item')).rejects.toMatchObject({
      name: 'PluggyError', status: 400, code: 'ERRO'
    } satisfies Partial<PluggyError>);
  });

  it('percorre páginas de transações preservando cursor e data', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
      .mockResolvedValueOnce(Response.json({ results: [{ id: 'a' }], next: '?cursor=proximo' }))
      .mockResolvedValueOnce(Response.json({ results: [{ id: 'b' }], next: null }));
    vi.stubGlobal('fetch', fetchMock);
    const pages = [];
    for await (const page of new PluggyClient().transactions('conta', '2026-01-01')) pages.push(page);
    expect(pages).toEqual([[{ id: 'a' }], [{ id: 'b' }]]);
    expect(fetchMock.mock.calls[1]?.[0]).toContain('accountId=conta&dateFrom=2026-01-01');
    expect(fetchMock.mock.calls[2]?.[0]).toContain('/v2/transactions?cursor=proximo');
  });

  it.each(['cursor-invalido', '?accountId=conta'])('rejeita cursor inválido ou repetido: %s', async (next) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
      .mockResolvedValueOnce(Response.json({ results: [], next }));
    vi.stubGlobal('fetch', fetchMock);
    const collect = async () => {
      for await (const _page of new PluggyClient().transactions('conta')) { /* percorre páginas */ }
    };
    await expect(collect()).rejects.toThrow('Invalid Pluggy pagination cursor');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
