import { afterEach, describe, expect, it, vi } from 'vitest';

const { syncItem } = vi.hoisted(() => ({ syncItem: vi.fn() }));

vi.mock('../src/services/sync', () => ({
  SyncService: class {
    syncItem = syncItem;
  }
}));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.resetModules();
  syncItem.mockReset();
});

describe('importação de transações Pluggy', () => {
  it('exige ao menos um ID de item', async () => {
    process.argv = ['node', 'import-transactions.ts', ''];
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await import('../scripts/import-transactions');

    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(
      'Informe pelo menos um ID de item Pluggy: npm run import:pluggy -- <itemId> [itemId...]'
    ));
    expect(process.exitCode).toBe(1);
    expect(syncItem).not.toHaveBeenCalled();
  });

  it('usa a data padrão quando --from não é informado', async () => {
    process.argv = ['node', 'import-transactions.ts', 'item-1', '', 'item-2'];
    syncItem.mockResolvedValue(0);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await import('../scripts/import-transactions');

    await vi.waitFor(() => expect(syncItem).toHaveBeenCalledTimes(2));
    expect(syncItem).toHaveBeenNthCalledWith(1, 'item-1', '2026-11-27');
    expect(syncItem).toHaveBeenNthCalledWith(2, 'item-2', '2026-11-27');
  });

  it('usa a data informada em --from sem tratá-la como ID', async () => {
    process.argv = ['node', 'import-transactions.ts', 'item-1', '--from=2026-12-01', 'item-2'];
    syncItem.mockResolvedValue(0);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await import('../scripts/import-transactions');

    await vi.waitFor(() => expect(syncItem).toHaveBeenCalledTimes(2));
    expect(syncItem).toHaveBeenNthCalledWith(1, 'item-1', '2026-12-01');
    expect(syncItem).toHaveBeenNthCalledWith(2, 'item-2', '2026-12-01');
  });

  it.each(['2026-2-01', '2026-02-30'])('rejeita a data inválida %s', async (dateFrom) => {
    process.argv = ['node', 'import-transactions.ts', '--from=' + dateFrom, 'item-1'];
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await import('../scripts/import-transactions');

    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(
      `Data inválida para --from: "${dateFrom}". Use uma data real no formato YYYY-MM-DD.`
    ));
    expect(process.exitCode).toBe(1);
    expect(syncItem).not.toHaveBeenCalled();
  });
});
