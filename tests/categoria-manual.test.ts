import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinanceRepository } from '../src/repositories/finance';
import { supabase } from '../src/db/supabase';
import { LayeredCategorizer, CounterpartyStore } from '../src/services/layered-categorization';
import { CnpjInfo, CnpjLookup } from '../src/services/cnae';
import {
  formatRelatorioCategorias, reclassifyCategorias, CategoriasStore
} from '../src/services/reclassify-categorias';
import { ExchangeRateService } from '../src/services/exchange-rate';
import { PluggyClient } from '../src/services/pluggy';
import { SyncService } from '../src/services/sync';
import { CnpjCacheEntry, MemoryEntry, Transaction } from '../src/types/domain';

vi.mock('../src/db/supabase', () => ({ supabase: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(supabase).mockReset();
});

const CNPJ = '33000167000101';

const transaction = (overrides: Partial<Transaction> = {}): Transaction => ({
  id: 'pluggy-tx-1', external_id: '1', item_id: 'item', account_id: 'account',
  data_hora: '2026-12-09T15:34:00Z', descricao: 'Compra', estabelecimento: null,
  valor_centavos: 1000, origem: 'conta_corrente', forma_pagamento: 'pix',
  categoria: 'Outros', tipo: 'debito', parcela_atual: null, parcela_total: null,
  raw_payload: { teste: true },
  ...overrides
});

describe('upsert via RPC preservando categoria manual (issue #17)', () => {
  it('chama o RPC sem marcador manual nem tombstone no payload', async () => {
    const rpc = vi.fn(async () => ({ error: null }));
    vi.mocked(supabase).mockReturnValue({ rpc } as never);

    await new FinanceRepository().upsert([transaction({
      categoria_manual: true,
      categoria_manual_em: '2026-12-10T09:00:00-03:00',
      excluida_em: '2026-12-10T10:00:00-03:00',
      exclusao_fonte: 'webhook'
    })]);

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0]?.[0]).toBe('upsert_muse_transactions');
    const payload = rpc.mock.calls[0]?.[1] as { p_transacoes: Record<string, unknown>[] };
    expect(payload.p_transacoes).toHaveLength(1);
    expect(payload.p_transacoes[0]).not.toHaveProperty('categoria_manual');
    expect(payload.p_transacoes[0]).not.toHaveProperty('categoria_manual_em');
    expect(payload.p_transacoes[0]).not.toHaveProperty('excluida_em');
    expect(payload.p_transacoes[0]).toMatchObject({ id: 'pluggy-tx-1', categoria: 'Outros' });
  });

  it('fatia lotes de 100 como antes', async () => {
    const rpc = vi.fn(async () => ({ error: null }));
    vi.mocked(supabase).mockReturnValue({ rpc } as never);
    const rows = Array.from({ length: 250 }, (_, index) =>
      transaction({ id: `pluggy-tx-${index}`, external_id: String(index) }));

    await new FinanceRepository().upsert(rows);

    expect(rpc).toHaveBeenCalledTimes(3);
    const tamanhos = rpc.mock.calls.map(
      (call) => (call[1] as { p_transacoes: unknown[] }).p_transacoes.length
    );
    expect(tamanhos).toEqual([100, 100, 50]);
  });

  it('sem a migração 011, cai para o upsert antigo com warning único', async () => {
    const rpc = vi.fn(async () => ({
      error: { code: 'PGRST202', message: 'Could not find the function public.upsert_muse_transactions' }
    }));
    const upsert = vi.fn(async () => ({ error: null }));
    vi.mocked(supabase).mockReturnValue({ rpc, from: vi.fn(() => ({ upsert })) } as never);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const repository = new FinanceRepository();

    await repository.upsert([transaction()]);
    await repository.upsert([transaction({ id: 'pluggy-tx-2', external_id: '2' })]);

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledOnce();
    expect(JSON.stringify(warning.mock.calls)).toContain('011');
  });

  it('sem 011 e sem 010, a degradação de forma vale no caminho antigo', async () => {
    const rpc = vi.fn(async () => ({
      error: { code: '42883', message: 'function public.upsert_muse_transactions(jsonb) does not exist' }
    }));
    const upsert = vi.fn()
      .mockResolvedValueOnce({ error: { code: '23514', message: 'check, linha sensivel' } })
      .mockResolvedValueOnce({ error: null });
    vi.mocked(supabase).mockReturnValue({ rpc, from: vi.fn(() => ({ upsert })) } as never);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await new FinanceRepository().upsert([transaction({ forma_pagamento: 'boleto' })]);

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ forma_pagamento: 'debito' })
    ]);
  });

  it('erro que não é RPC ausente nem check de forma propaga', async () => {
    const error = { code: '08006', message: 'conexao caiu' };
    const rpc = vi.fn(async () => ({ error }));
    const from = vi.fn();
    vi.mocked(supabase).mockReturnValue({ rpc, from } as never);

    await expect(new FinanceRepository().upsert([transaction()])).rejects.toBe(error);
    expect(from).not.toHaveBeenCalled();
  });
});

describe('guardas de escrita de categoria e memória (issue #17)', () => {
  it('updateCategory só grava onde categoria_manual = false', async () => {
    const eq = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
    const update = vi.fn(() => ({ eq }));
    vi.mocked(supabase).mockReturnValue({ from: vi.fn(() => ({ update })) } as never);

    await new FinanceRepository().updateCategory('pluggy-tx-1', 'Mercado');

    expect(update).toHaveBeenCalledWith({ categoria: 'Mercado' });
    expect(eq).toHaveBeenCalledWith('id', 'pluggy-tx-1');
    const segundoEq = eq.mock.results[0]?.value.eq as ReturnType<typeof vi.fn>;
    expect(segundoEq).toHaveBeenCalledWith('categoria_manual', false);
  });

  it('updateCategory sem a migração 011 explica a causa', async () => {
    const eq = vi.fn(() => ({
      eq: vi.fn(async () => ({ error: { code: '42703', message: 'column does not exist' } }))
    }));
    vi.mocked(supabase).mockReturnValue({
      from: vi.fn(() => ({ update: vi.fn(() => ({ eq })) }))
    } as never);

    await expect(new FinanceRepository().updateCategory('pluggy-tx-1', 'Mercado'))
      .rejects.toThrow('sql/011');
  });

  it('sugestão de CNAE não sobrescreve memória; manual sobrescreve', async () => {
    const upsert = vi.fn(async () => ({ error: null }));
    vi.mocked(supabase).mockReturnValue({ from: vi.fn(() => ({ upsert })) } as never);
    const repository = new FinanceRepository();
    const base: MemoryEntry = {
      key_type: 'documento', key: CNPJ, document_kind: 'cnpj',
      display_name: 'Loja Exemplo', category: 'Mercado',
      source: 'cnae_sugestao', confirmed: false
    };

    await repository.upsertMemory(base);
    expect(upsert.mock.calls[0]?.[1]).toEqual({
      onConflict: 'key_type,key', ignoreDuplicates: true
    });

    await repository.upsertMemory({ ...base, source: 'manual', confirmed: true });
    expect(upsert.mock.calls[1]?.[1]).toEqual({
      onConflict: 'key_type,key', ignoreDuplicates: false
    });
  });
});

class FakeCounterpartyStore implements CounterpartyStore {
  memory: MemoryEntry[] = [];
  cache: CnpjCacheEntry[] = [];
  upsertMemoryCalls: MemoryEntry[] = [];
  upsertCacheCalls: CnpjCacheEntry[] = [];
  async memoryEntries() { return this.memory; }
  async upsertMemory(entry: MemoryEntry) {
    this.upsertMemoryCalls.push(entry);
    this.memory = [...this.memory.filter(
      (e) => !(e.key_type === entry.key_type && e.key === entry.key)), entry];
  }
  async cnpjCacheEntries() { return this.cache; }
  async upsertCnpjCache(entry: CnpjCacheEntry) {
    this.upsertCacheCalls.push(entry);
    this.cache = [...this.cache.filter((e) => e.cnpj !== entry.cnpj), entry];
  }
}

const debit = {
  descricao: 'PIX ENVIADO', estabelecimento: null,
  origem: 'conta_corrente' as const, tipo: 'debito' as const
};
const payloadLoja = {
  merchant: { name: 'Farmácia Central' },
  paymentData: {
    paymentMethod: 'PIX',
    receiver: { name: 'Loja Exemplo LTDA', documentNumber: CNPJ }
  }
};
const lookupMercado = vi.fn(async (): Promise<CnpjInfo> => ({
  razaoSocial: 'Supermercado Exemplo LTDA', nomeFantasia: null,
  cnaeFiscal: 4711302, cnaeDescricao: 'Comércio varejista'
}));

describe('precedência e dry-run nas camadas (issue #17)', () => {
  it('memória manual por estabelecimento vence sugestão de CNAE nova', async () => {
    const store = new FakeCounterpartyStore();
    store.memory.push({
      key_type: 'estabelecimento', key: 'FARMACIA CENTRAL', document_kind: null,
      display_name: 'Farmácia Central', category: 'Farmácia',
      source: 'manual', confirmed: true
    });
    const lookup = vi.fn(lookupMercado);
    const layered = new LayeredCategorizer(store, { lookup });

    const result = await layered.categorize(debit, payloadLoja, [], []);

    expect(result).toMatchObject({ categoria: 'Farmácia', camada: 'estabelecimento' });
    expect(lookup).not.toHaveBeenCalled();
    expect(store.upsertMemoryCalls).toHaveLength(0);
  });

  it('memória manual por estabelecimento vence sugestão de CNAE já gravada', async () => {
    const store = new FakeCounterpartyStore();
    store.memory.push(
      {
        key_type: 'documento', key: CNPJ, document_kind: 'cnpj',
        display_name: 'Supermercado Exemplo LTDA', category: 'Mercado',
        source: 'cnae_sugestao', confirmed: false
      },
      {
        key_type: 'estabelecimento', key: 'FARMACIA CENTRAL', document_kind: null,
        display_name: 'Farmácia Central', category: 'Farmácia',
        source: 'manual', confirmed: true
      }
    );
    const layered = new LayeredCategorizer(store, { lookup: lookupMercado });

    const result = await layered.categorize(debit, payloadLoja, [], []);

    expect(result).toMatchObject({ categoria: 'Farmácia', camada: 'estabelecimento' });
  });

  it('dry-run (persistSuggestions: false) sugere sem gravar memória nem cache', async () => {
    const store = new FakeCounterpartyStore();
    const lookup = vi.fn(lookupMercado);
    const layered = new LayeredCategorizer(store, { lookup }, { persistSuggestions: false });

    const first = await layered.categorize(debit, payloadLoja, [], []);
    const second = await layered.categorize(debit, payloadLoja, [], []);

    expect(first).toMatchObject({ categoria: 'Mercado', camada: 'cnae' });
    expect(second).toMatchObject({ categoria: 'Mercado', camada: 'cnae' });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(store.upsertMemoryCalls).toHaveLength(0);
    expect(store.upsertCacheCalls).toHaveLength(0);
  });
});

describe('reclassify de categorias com guardas (issue #17)', () => {
  const row = (overrides: Partial<Transaction>): Transaction => transaction({
    raw_payload: { merchant: { name: 'Loja Nova' } },
    descricao: 'COMPRA SHOPEE',
    ...overrides
  });

  class FakeCategoriasStore implements CategoriasStore {
    updates: Array<{ id: string; categoria: string }> = [];
    cursors: Array<{ data_hora: string; id: string } | null> = [];
    constructor(private readonly rows: Transaction[]) {}
    async transactionsCategoriasPageAfter(
      cursor: { data_hora: string; id: string } | null, limit: number
    ) {
      this.cursors.push(cursor);
      const start = cursor
        ? this.rows.findIndex((r) => r.id === cursor.id) + 1
        : 0;
      return this.rows.slice(start, start + limit);
    }
    async updateCategory(id: string, categoria: Transaction['categoria']) {
      this.updates.push({ id, categoria });
    }
  }

  const layeredSemLookup = () => new LayeredCategorizer(
    new FakeCounterpartyStore(),
    { lookup: vi.fn(async () => { throw new Error('não deveria consultar'); }) },
    { persistSuggestions: false }
  );

  it('pula manual, excluída e sem payload; conta e não grava no dry-run', async () => {
    const store = new FakeCategoriasStore([
      row({ id: 'a', data_hora: '2026-12-01T10:00:00Z', categoria_manual: true, categoria_manual_em: '2026-12-02T09:00:00Z' }),
      row({ id: 'b', data_hora: '2026-12-01T11:00:00Z', excluida_em: '2026-12-03T09:00:00Z' }),
      row({ id: 'c', data_hora: '2026-12-01T12:00:00Z', raw_payload: null }),
      row({ id: 'd', data_hora: '2026-12-01T13:00:00Z' })
    ]);

    const relatorio = await reclassifyCategorias(
      store, layeredSemLookup(), [], { apply: false, pageSize: 2 }
    );

    expect(relatorio.analisadas).toBe(4);
    expect(relatorio.manuaisPuladas).toBe(1);
    expect(relatorio.excluidasPuladas).toBe(1);
    expect(relatorio.semPayload).toBe(1);
    expect(relatorio.mudancas).toBe(1);
    expect(relatorio.transicoes.get('Outros -> Compras (fallback)')).toBe(1);
    expect(store.updates).toHaveLength(0);
    // Paginação por cursor: segunda página após a última linha da primeira.
    expect(store.cursors).toEqual([
      null,
      { data_hora: '2026-12-01T11:00:00Z', id: 'b' },
      { data_hora: '2026-12-01T13:00:00Z', id: 'd' }
    ]);
    const texto = formatRelatorioCategorias(relatorio, false);
    expect(texto).toContain('Correções manuais puladas (protegidas): 1');
    expect(texto).toContain('Categorias que mudariam: 1');
  });

  it('apply grava só a linha automática que muda', async () => {
    const store = new FakeCategoriasStore([
      row({ id: 'a', categoria_manual: true, categoria_manual_em: '2026-12-02T09:00:00Z' }),
      row({ id: 'd' })
    ]);

    const relatorio = await reclassifyCategorias(
      store, layeredSemLookup(), [], { apply: true }
    );

    expect(relatorio.mudancas).toBe(1);
    expect(store.updates).toEqual([{ id: 'd', categoria: 'Compras' }]);
  });
});

describe('métrica do sync com categoria manual (issue #17)', () => {
  it('linha protegida idêntica no resto conta como duplicada, não atualizada', async () => {
    const record = {
      id: 'a', accountId: 'conta', date: '2026-01-01T00:00:00Z',
      description: 'Loja', amount: -10, currencyCode: 'BRL', type: 'DEBIT'
    };
    const pluggy = {
      assertItem: vi.fn(),
      accounts: vi.fn(async () => [{ id: 'conta', type: 'BANK' }]),
      transactions: async function* () { yield [record]; }
    };
    // Estado gravado: igual ao mapeado, exceto a categoria manual.
    const gravada = transaction({
      id: 'pluggy-tx-a', external_id: 'a', account_id: 'conta',
      data_hora: '2026-01-01T00:00:00Z', descricao: 'Loja',
      valor_centavos: 1000, forma_pagamento: 'debito', categoria: 'Mercado',
      raw_payload: record, categoria_manual: true,
      categoria_manual_em: '2026-01-02T09:00:00Z'
    });
    const repository = {
      rules: vi.fn(async () => []),
      transactionsByIds: vi.fn(async () => [gravada]),
      upsert: vi.fn(async (_rows: Transaction[]) => undefined),
      restoreTransactions: vi.fn(async () => 0)
    };
    const layered = { prepare: vi.fn(), categorize: vi.fn(async () => ({ categoria: 'Outros' })) };
    const service = new SyncService(
      pluggy as unknown as PluggyClient,
      repository as unknown as FinanceRepository,
      {} as ExchangeRateService,
      layered as unknown as LayeredCategorizer
    );
    const metrics = { inseridas: 0, atualizadas: 0, ignoradas: 0, duplicadas: 0 };

    await service.syncItem('item', undefined, metrics);

    expect(metrics).toEqual({ inseridas: 0, atualizadas: 0, ignoradas: 0, duplicadas: 1 });
  });
});
