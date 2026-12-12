import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluggyClient, PluggyError } from '../src/services/pluggy';

beforeEach(() => {
  vi.stubEnv('PLUGGY_CLIENT_ID', 'cliente-teste');
  vi.stubEnv('PLUGGY_CLIENT_SECRET', 'segredo-teste');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('cliente Pluggy', () => {
  describe('retry de erros transitórios', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    it.each([
      ['segundos', '3'],
      ['data HTTP', 'Thu, 01 Jan 1970 00:00:03 GMT']
    ])('respeita Retry-After em %s para 429', async (_tipo, retryAfter) => {
      vi.setSystemTime(0);
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': retryAfter } }))
        .mockResolvedValueOnce(Response.json({ id: 'item', status: 'UPDATED' }));
      vi.stubGlobal('fetch', fetchMock);
      const resultado = new PluggyClient().itemStatus('item');
      await vi.advanceTimersByTimeAsync(2999);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await expect(resultado).resolves.toMatchObject({ status: 'UPDATED' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('aplica backoff exponencial com jitter para 5xx até obter sucesso', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockResolvedValueOnce(new Response('', { status: 500 }))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(Response.json({ id: 'item', status: 'UPDATED' }));
      vi.stubGlobal('fetch', fetchMock);
      const resultado = new PluggyClient().itemStatus('item');
      await vi.advanceTimersByTimeAsync(499);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(501);
      await expect(resultado).resolves.toMatchObject({ status: 'UPDATED' });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it.each([
      new DOMException('timeout', 'TimeoutError'),
      new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
    ])('repete timeout de rede e obtém sucesso', async (erro) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockRejectedValueOnce(erro)
        .mockResolvedValueOnce(Response.json({ id: 'item', status: 'UPDATED' }));
      vi.stubGlobal('fetch', fetchMock);
      const resultado = new PluggyClient().itemStatus('item');
      await vi.runAllTimersAsync();
      await expect(resultado).resolves.toMatchObject({ status: 'UPDATED' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('repete timeout durante a leitura do corpo da resposta', async () => {
      const resposta = Response.json({ id: 'item', status: 'UPDATED' });
      vi.spyOn(resposta, 'json').mockRejectedValueOnce(new DOMException('timeout', 'AbortError'));
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockResolvedValueOnce(resposta)
        .mockResolvedValueOnce(Response.json({ id: 'item', status: 'UPDATED' }));
      vi.stubGlobal('fetch', fetchMock);
      const resultado = new PluggyClient().itemStatus('item');
      await vi.runAllTimersAsync();
      await expect(resultado).resolves.toMatchObject({ status: 'UPDATED' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('não repete falhas de rede que não sejam timeout', async () => {
      const erro = new TypeError('falha de rede');
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockRejectedValueOnce(erro);
      vi.stubGlobal('fetch', fetchMock);
      await expect(new PluggyClient().itemStatus('item')).rejects.toBe(erro);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('não repete erro 400', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockResolvedValueOnce(Response.json({ code: 'INVALIDO' }, { status: 400 }));
      vi.stubGlobal('fetch', fetchMock);
      await expect(new PluggyClient().itemStatus('item')).rejects.toMatchObject({ status: 400, code: 'INVALIDO' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('propaga o último erro HTTP após esgotar três tentativas', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockResolvedValueOnce(new Response('', { status: 500 }))
        .mockResolvedValueOnce(new Response('', { status: 502 }))
        .mockResolvedValueOnce(Response.json({ code: 'INDISPONIVEL' }, { status: 503 }));
      vi.stubGlobal('fetch', fetchMock);
      const resultado = expect(new PluggyClient().itemStatus('item')).rejects.toMatchObject({ status: 503, code: 'INDISPONIVEL' });
      await vi.runAllTimersAsync();
      await resultado;
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('propaga o timeout original após esgotar três tentativas', async () => {
      const erro = new DOMException('timeout', 'TimeoutError');
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockRejectedValue(erro);
      vi.stubGlobal('fetch', fetchMock);
      const resultado = expect(new PluggyClient().itemStatus('item')).rejects.toBe(erro);
      await vi.runAllTimersAsync();
      await resultado;
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('repete falhas transitórias também na autenticação', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-teste' }))
        .mockResolvedValueOnce(Response.json({ id: 'item', status: 'UPDATED' }));
      vi.stubGlobal('fetch', fetchMock);
      const resultado = new PluggyClient().itemStatus('item');
      await vi.runAllTimersAsync();
      await expect(resultado).resolves.toMatchObject({ status: 'UPDATED' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('mantém uma única renovação após 401 mesmo com erro transitório', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-antiga' }))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(new Response('', { status: 401 }))
        .mockResolvedValueOnce(Response.json({ apiKey: 'chave-nova' }))
        .mockResolvedValueOnce(new Response('', { status: 401 }));
      vi.stubGlobal('fetch', fetchMock);
      const resultado = expect(new PluggyClient().itemStatus('item')).rejects.toMatchObject({ status: 401 });
      await vi.runAllTimersAsync();
      await resultado;
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });
  });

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
