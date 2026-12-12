import { afterEach, describe, expect, it, vi } from 'vitest';
import { FinanceRepository } from '../src/repositories/finance';
import { ExchangeRateService } from '../src/services/exchange-rate';
import { LayeredCategorizer } from '../src/services/layered-categorization';
import { PluggyClient } from '../src/services/pluggy';
import { SyncService } from '../src/services/sync';
import { Transaction } from '../src/types/domain';

afterEach(() => vi.restoreAllMocks());

describe('sync com dependências simuladas', () => {
  it('interrompe antes de buscar contas quando a validação do item falha', async () => {
    const error = new Error('Pluggy indisponível');
    const pluggy = { assertItem: vi.fn().mockRejectedValue(error), accounts: vi.fn() };
    const repository = { rules: vi.fn(), upsert: vi.fn() };
    const service = new SyncService(pluggy as unknown as PluggyClient, repository as unknown as FinanceRepository);

    await expect(service.syncItem('item')).rejects.toBe(error);
    expect(pluggy.accounts).not.toHaveBeenCalled();
    expect(repository.rules).not.toHaveBeenCalled();
    expect(repository.upsert).not.toHaveBeenCalled();
  });

  it('propaga erro de paginação após salvar a página anterior e encaminha a data', async () => {
    const error = new Error('falha Pluggy');
    const record = { id: 'a', accountId: 'conta', date: '2026-01-01T00:00:00Z', description: 'Loja', amount: -10, currencyCode: 'BRL', type: 'DEBIT' };
    const transactions = vi.fn(async function* (_accountId: string, _dateFrom?: string) {
      yield [record];
      throw error;
    });
    const pluggy = { assertItem: vi.fn(), accounts: vi.fn(async () => [{ id: 'conta', type: 'BANK' }]), transactions };
    const repository = { rules: vi.fn(async () => []), upsert: vi.fn(async (_rows: Transaction[]) => undefined), restoreTransactions: vi.fn(async () => 0) };
    const layered = { prepare: vi.fn(), categorize: vi.fn(async () => ({ categoria: 'Outros' })) };
    const service = new SyncService(pluggy as unknown as PluggyClient, repository as unknown as FinanceRepository,
      {} as ExchangeRateService, layered as unknown as LayeredCategorizer);

    await expect(service.syncItem('item', '2026-01-01')).rejects.toBe(error);
    expect(transactions).toHaveBeenCalledWith('conta', '2026-01-01');
    expect(repository.upsert).toHaveBeenCalledOnce();
    expect(repository.upsert.mock.calls[0]?.[0]).toEqual([expect.objectContaining({ external_id: 'a' })]);
  });

  it('converte USD e ignora falha de câmbio sem interromper a página', async () => {
    const raw = (id: string) => ({ id, accountId: 'conta', date: '2026-01-01T00:00:00Z', description: 'Loja', amount: -10, currencyCode: 'USD', type: 'DEBIT' });
    const pluggy = {
      assertItem: vi.fn(), accounts: vi.fn(async () => [{ id: 'conta', type: 'BANK' }]),
      transactions: async function* () { yield [raw('convertida'), raw('falhou')]; }
    };
    const repository = {
      rules: vi.fn(async () => []), transactionsByIds: vi.fn(async () => []),
      upsert: vi.fn(async (_rows: Transaction[]) => undefined), restoreTransactions: vi.fn(async () => 0)
    };
    const exchange = { usdToBrl: vi.fn().mockResolvedValueOnce('50.00').mockRejectedValueOnce(new Error('BCB indisponível')) };
    const layered = { prepare: vi.fn(), categorize: vi.fn(async () => ({ categoria: 'Outros' })) };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const metrics = { inseridas: 0, atualizadas: 0, ignoradas: 0, duplicadas: 0 };
    const service = new SyncService(pluggy as unknown as PluggyClient, repository as unknown as FinanceRepository,
      exchange as unknown as ExchangeRateService, layered as unknown as LayeredCategorizer);

    expect(await service.syncItem('item', undefined, metrics)).toBe(1);
    expect(exchange.usdToBrl).toHaveBeenCalledWith(-10, '2026-01-01T00:00:00Z');
    expect(repository.upsert.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ external_id: 'convertida', valor_centavos: 5000 })
    ]);
    expect(metrics).toEqual({ inseridas: 1, atualizadas: 0, ignoradas: 1, duplicadas: 0 });
    expect(warning).toHaveBeenCalledOnce();
  });

  it('reaparição limpa o tombstone via restauração após o upsert', async () => {
    const record = { id: 'voltou', accountId: 'conta', date: '2026-01-01T00:00:00Z', description: 'Loja', amount: -10, currencyCode: 'BRL', type: 'DEBIT' };
    const pluggy = {
      assertItem: vi.fn(), accounts: vi.fn(async () => [{ id: 'conta', type: 'BANK' }]),
      transactions: async function* () { yield [record]; }
    };
    const repository = {
      rules: vi.fn(async () => []), upsert: vi.fn(async (_rows: Transaction[]) => undefined),
      restoreTransactions: vi.fn(async (_ids: string[], _agora: string) => 1)
    };
    const layered = { prepare: vi.fn(), categorize: vi.fn(async () => ({ categoria: 'Outros' })) };
    const service = new SyncService(pluggy as unknown as PluggyClient, repository as unknown as FinanceRepository,
      {} as ExchangeRateService, layered as unknown as LayeredCategorizer);

    expect(await service.syncItem('item')).toBe(1);
    expect(repository.upsert).toHaveBeenCalledOnce();
    // Id interno prefixado, como gravado em transactions.id.
    expect(repository.restoreTransactions).toHaveBeenCalledWith(
      ['pluggy-tx-voltou'], expect.any(String));
    // O upsert principal não inclui as colunas do tombstone.
    expect(repository.upsert.mock.calls[0]?.[0]?.[0]).not.toHaveProperty('excluida_em');
  });

  it('falha na restauração (sem migração 009) não quebra o sync', async () => {
    const record = { id: 'a', accountId: 'conta', date: '2026-01-01T00:00:00Z', description: 'Loja', amount: -10, currencyCode: 'BRL', type: 'DEBIT' };
    const pluggy = {
      assertItem: vi.fn(), accounts: vi.fn(async () => [{ id: 'conta', type: 'BANK' }]),
      transactions: async function* () { yield [record]; yield [record]; }
    };
    const repository = {
      rules: vi.fn(async () => []), upsert: vi.fn(async (_rows: Transaction[]) => undefined),
      restoreTransactions: vi.fn(async () => { throw new Error('coluna excluida_em não existe'); })
    };
    const layered = { prepare: vi.fn(), categorize: vi.fn(async () => ({ categoria: 'Outros' })) };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = new SyncService(pluggy as unknown as PluggyClient, repository as unknown as FinanceRepository,
      {} as ExchangeRateService, layered as unknown as LayeredCategorizer);

    expect(await service.syncItem('item')).toBe(2);
    expect(repository.upsert).toHaveBeenCalledTimes(2);
    // Warning uma única vez por instância, sem dados da transação.
    expect(warning).toHaveBeenCalledOnce();
    expect(JSON.stringify(warning.mock.calls)).not.toContain('pluggy-tx-a');
  });
});
