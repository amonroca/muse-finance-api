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

  it('sincroniza os IDs informados com a data existente', async () => {
    process.argv = ['node', 'import-transactions.ts', 'item-1', '', 'item-2'];
    syncItem.mockResolvedValue(0);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await import('../scripts/import-transactions');

    await vi.waitFor(() => expect(syncItem).toHaveBeenCalledTimes(2));
    expect(syncItem).toHaveBeenNthCalledWith(1, 'item-1', '2026-11-27');
    expect(syncItem).toHaveBeenNthCalledWith(2, 'item-2', '2026-11-27');
  });
});
