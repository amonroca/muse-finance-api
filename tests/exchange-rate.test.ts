import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExchangeRateService } from '../src/services/exchange-rate';
import { FinanceRepository } from '../src/repositories/finance';
import { supabase } from '../src/db/supabase';

vi.mock('../src/db/supabase', () => ({ supabase: vi.fn() }));

class FakeStore {
  rates = new Map<string, string>();
  async getExchangeRate(date: string) { return this.rates.get(date) ?? null; }
  async saveExchangeRate(date: string, rate: string) { this.rates.set(date, rate); }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('cache de câmbio PTAX', () => {
  it('persiste a cotação e a reutiliza em outra instância sem consultar o BCB', async () => {
    const store = new FakeStore();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ value: [{ cotacaoVenda: 5.1234 }] })));
    vi.stubGlobal('fetch', fetchMock);

    expect(await new ExchangeRateService(store).usdToBrl('-12.34', '2025-03-07T12:00:00Z')).toBe('63.22');
    expect(store.rates.get('2025-03-07')).toBe('5.1234');
    expect(await new ExchangeRateService(store).usdToBrl('-12.34', '2025-03-07T12:00:00Z')).toBe('63.22');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toContain("@data='03-07-2025'");
  });

  it('busca dias anteriores sem armazenar cotações indisponíveis', async () => {
    const store = new FakeStore();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [{ cotacaoVenda: 5.25 }] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [] })));
    vi.stubGlobal('fetch', fetchMock);

    expect(await new ExchangeRateService(store).usdToBrl(2, '2025-03-09')).toBe('10.50');
    expect([...store.rates.entries()]).toEqual([['2025-03-07', '5.25']]);
    expect(await new ExchangeRateService(store).usdToBrl(2, '2025-03-09')).toBe('10.50');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toContain("@data='03-07-2025'");
  });

  it('continua convertendo e usa cache em memória quando leitura e gravação falham', async () => {
    const store = {
      getExchangeRate: vi.fn(async () => { throw new Error('tabela ausente'); }),
      saveExchangeRate: vi.fn(async () => { throw new Error('tabela ausente'); })
    };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ value: [{ cotacaoVenda: 4.99 }] })));
    vi.stubGlobal('fetch', fetchMock);
    const service = new ExchangeRateService(store);

    expect(await service.usdToBrl(10, '2025-03-07')).toBe('49.90');
    expect(await service.usdToBrl(10, '2025-03-07')).toBe('49.90');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.getExchangeRate).toHaveBeenCalledTimes(1);
    expect(store.saveExchangeRate).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(2);
  });

  it('mantém os erros do BCB e não armazena falhas ou cotações inválidas', async () => {
    const store = new FakeStore();
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockImplementation(async () => new Response(JSON.stringify({ value: [{ cotacaoVenda: 0 }] })));
    vi.stubGlobal('fetch', fetchMock);
    const service = new ExchangeRateService(store);

    await expect(service.usdToBrl(1, '2025-03-07')).rejects.toThrow('Falha ao consultar cotacao USD/BRL (503)');
    await expect(service.usdToBrl(1, '2025-03-07')).rejects.toThrow('Cotacao USD/BRL nao encontrada nos ultimos 10 dias');
    expect(store.rates.size).toBe(0);
    await expect(service.usdToBrl(1, 'inválida')).rejects.toThrow('Data invalida para conversao USD/BRL');
  });

  it('consulta e grava a data exata na tabela sem sobrescrever cotação existente', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: { cotacao_venda: '5.1234' }, error: null });
    const eq = vi.fn().mockReturnValue({ maybeSingle });
    const select = vi.fn().mockReturnValue({ eq });
    const upsert = vi.fn().mockResolvedValue({ error: null });
    const from = vi.fn().mockReturnValue({ select, upsert });
    vi.mocked(supabase).mockReturnValue({ from } as never);
    const repository = new FinanceRepository();

    expect(await repository.getExchangeRate('2025-03-07')).toBe('5.1234');
    await repository.saveExchangeRate('2025-03-07', '5.1234');
    expect(from).toHaveBeenCalledWith('exchange_rate_cache');
    expect(eq).toHaveBeenCalledWith('data', '2025-03-07');
    expect(upsert).toHaveBeenCalledWith(
      { data: '2025-03-07', cotacao_venda: '5.1234' },
      { onConflict: 'data', ignoreDuplicates: true }
    );
  });

  it('usa cotação persistida válida e consulta o BCB quando ela é inválida', async () => {
    const store = new FakeStore();
    store.rates.set('2025-03-07', '5');
    store.rates.set('2025-03-06', '0');
    const fetchMock = vi.fn(async () => Response.json({ value: [{ cotacaoVenda: 4.5 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const service = new ExchangeRateService(store);

    expect(await service.usdToBrl(2, '2025-03-07')).toBe('10.00');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await service.usdToBrl(2, '2025-03-06')).toBe('9.00');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(store.rates.get('2025-03-06')).toBe('4.5');
  });

  it('propaga erros de leitura e gravação do repositório', async () => {
    const error = new Error('erro do banco');
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error });
    const eq = vi.fn().mockReturnValue({ maybeSingle });
    const select = vi.fn().mockReturnValue({ eq });
    const upsert = vi.fn().mockResolvedValue({ error });
    vi.mocked(supabase).mockReturnValue({ from: vi.fn().mockReturnValue({ select, upsert }) } as never);
    const repository = new FinanceRepository();

    await expect(repository.getExchangeRate('2025-03-07')).rejects.toBe(error);
    await expect(repository.saveExchangeRate('2025-03-07', '5')).rejects.toBe(error);
  });
});
