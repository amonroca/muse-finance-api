import { describe, expect, it, vi } from 'vitest';
import { categorize } from '../src/services/categorization';
import { mapTransaction, saoPauloTime, toCents } from '../src/mappers/transaction';
import { SyncService } from '../src/services/sync';
import { PluggyClient } from '../src/services/pluggy';
import { FinanceRepository } from '../src/repositories/finance';
import { Rule, Transaction } from '../src/types/domain';

describe('categorização', () => {
  const transaction = { descricao: 'Compra FARMACIA central', estabelecimento: null, origem: 'conta_corrente' as const, tipo: 'debito' as const };
  const rule: Rule = { id: 1, priority: 1, active: true, match_field: 'keyword', match_type: 'contains', pattern: 'farmácia', target_category: 'Farmácia' };
  it('prioriza regras sobre a categoria da Pluggy', () => expect(categorize(transaction, [rule], ['Shopping'])).toBe('Farmácia'));
  it('usa categoria e fallback quando não há regra', () => {
    expect(categorize(transaction, [], ['Shopping'])).toBe('Compras');
    expect(categorize(transaction, [], ['desconhecida'])).toBe('Outros');
  });
  it('respeita prioridade e regras inativas', () => {
    expect(categorize(transaction, [{ ...rule, id: 2, priority: 2, target_category: 'Outros' }, rule], [])).toBe('Farmácia');
    expect(categorize(transaction, [{ ...rule, active: false }], [])).toBe('Outros');
  });
  it('exclui Pix proprio e rendimentos', () => {
    expect(categorize({ ...transaction, descricao: 'PIX ENVIADO AMON GOES ROCA' }, [], [])).toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'CRED PIX CHAVE' }, [], [])).toBe('Excluir');
  });
  it('exclui pagamentos de fatura sem excluir outros boletos', () => {
    expect(categorize({ ...transaction, descricao: 'Pagamento de fatura do cartão de crédito', valor_centavos: 15000 }, [], [])).toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PGTO. BOLETO FATURA CARTAO', valor_centavos: 282742 }, [], [])).toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PGTO.BOLETO REGISTRADO', origem: 'cartao_credito', valor_centavos: 282742 }, [], [])).toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PAGAMENTO DE BOLETO', origem: 'cartao_credito', valor_centavos: 15000 }, [], [])).toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PAGAMENTO DE BOLETO', origem: 'conta_corrente', valor_centavos: 15000 }, [], [])).not.toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PAGAMENTO DE BOLETO', valor_centavos: 282742 }, [], [])).not.toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'COMPRA LOJA', valor_centavos: 282742 }, [], [])).not.toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'COMPRA CARTAO FATURA', valor_centavos: 282742 }, [], [])).not.toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PAGAMENTO FATURA CARTAO', tipo: 'credito' }, [], [])).not.toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PAGAMENTO FATURA DE AGUA' }, [], [])).not.toBe('Excluir');
  });
  it('aplica categorias sugeridas antes da classificacao da Pluggy', () => {
    expect(categorize({ ...transaction, descricao: 'COMPRA ASSAI ATACADISTA' }, [], ['Shopping'])).toBe('Mercado');
    expect(categorize({ ...transaction, descricao: 'APPLE.COM/BILL' }, [], ['Shopping'])).toBe('Assinaturas');
    expect(categorize({ ...transaction, descricao: 'PLAYSTATION NETWORK' }, [], ['Shopping'])).toBe('Jogos');
  });
});

describe('normalização', () => {
  it('converte valores decimais para centavos exatos', () => {
    expect(toCents(-187.90)).toBe(18790);
    expect(toCents('0.29')).toBe(29);
    expect(() => toCents('1.001')).toThrow();
    expect(() => toCents('90071992547409.92')).toThrow();
  });
  it('formata instantes no fuso de São Paulo', () => expect(saoPauloTime('2026-12-09T15:34:00.000Z')).toBe('2026-12-09T12:34:00.000-03:00'));
  it('mapeia cartão e parcelas', () => {
    const mapped = mapTransaction({ id: 'tx', accountId: 'account', date: '2026-12-09T15:34:00Z', description: 'Loja', amount: -129.90, currencyCode: 'BRL', type: 'DEBIT', category: 'Shopping', creditCardMetadata: { installmentNumber: 3, totalInstallments: 12 } }, { id: 'account', type: 'CREDIT', subtype: 'CREDIT_CARD' }, 'item', []);
    expect(mapped).toMatchObject({ id: 'pluggy-tx-tx', valor_centavos: 12990, origem: 'cartao_credito', forma_pagamento: 'cartao', categoria: 'Compras', parcela_atual: 3, parcela_total: 12 });
  });
});

describe('sincronização', () => {
  it('classifica pagamentos de fatura e compras pelo conteúdo, não pelo valor', async () => {
    const records = [
      { id: 'fatura', description: 'PAGAMENTO FATURA CARTAO', amount: -150 },
      { id: 'compra', description: 'COMPRA LOJA', amount: -2827.42 },
      { id: 'boleto', description: 'PAGAMENTO DE BOLETO', amount: -2827.42 }
    ].map((record) => ({ ...record, accountId: 'account', date: '2026-12-09T15:34:00Z', currencyCode: 'BRL', type: 'DEBIT' }));
    const pluggy = {
      assertItem: vi.fn(async () => undefined), accounts: vi.fn(async () => [{ id: 'account', type: 'BANK' }]),
      transactions: async function* () { yield records; }
    } as unknown as PluggyClient;
    const upsert = vi.fn(async (_transactions: Transaction[]) => undefined);
    const repository = { rules: vi.fn(async () => []), upsert, memoryEntries: vi.fn(async () => []), cnpjCacheEntries: vi.fn(async () => []), restoreTransactions: vi.fn(async () => 0) } as unknown as FinanceRepository;

    await new SyncService(pluggy, repository).syncItem('item');

    expect(upsert.mock.calls[0]?.[0].map(({ categoria }) => categoria)).toEqual(['Excluir', 'Outros', 'Outros']);
  });

  it('conta inserções, alterações, inválidas e duplicadas no sync manual', async () => {
    const raw = (id: string, description: string) => ({
      id, accountId: 'account', date: '2026-12-09T15:34:00Z', description, amount: 12.34, currencyCode: 'BRL', type: 'DEBIT'
    });
    const account = { id: 'account', type: 'BANK' as const };
    const changed = raw('changed', 'Nova descrição');
    const unchanged = raw('unchanged', 'Loja');
    const pages = [[raw('new', 'Nova'), changed, unchanged, raw('bad', ''), raw('new', 'Nova')], [unchanged]];
    const stored = new Map([
      ['pluggy-tx-changed', mapTransaction(raw('changed', 'Antiga'), account, 'item', [])],
      ['pluggy-tx-unchanged', { ...mapTransaction(unchanged, account, 'item', []), data_hora: '2026-12-09T15:34:00+00:00' }]
    ]);
    const upsert = vi.fn(async (transactions: Transaction[]) => {
      for (const transaction of transactions) stored.set(transaction.id, transaction);
    });
    const repository = {
      rules: vi.fn(async () => []), upsert,
      transactionsByIds: vi.fn(async (ids: string[]) => ids.flatMap((id) => stored.has(id) ? [stored.get(id)!] : [])),
      memoryEntries: vi.fn(async () => []), cnpjCacheEntries: vi.fn(async () => []),
      restoreTransactions: vi.fn(async () => 0)
    } as unknown as FinanceRepository;
    const pluggy = {
      assertItem: vi.fn(async () => undefined), accounts: vi.fn(async () => [account]),
      transactions: async function* () { for (const page of pages) yield page; }
    } as unknown as PluggyClient;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const metrics = { inseridas: 0, atualizadas: 0, ignoradas: 0, duplicadas: 0 };
    await new SyncService(pluggy, repository).syncItem('item', undefined, metrics);
    expect(metrics).toEqual({ inseridas: 1, atualizadas: 1, ignoradas: 1, duplicadas: 3 });
    expect(upsert.mock.calls[0]?.[0]).toHaveLength(3);
    expect(upsert.mock.calls[1]?.[0]).toHaveLength(1);
    warning.mockRestore();
  });

  it('ignora e registra transações inválidas sem interromper as válidas da página', async () => {
    const raw = (id: string, description: string, currencyCode = 'BRL') => ({
      id, accountId: 'account', date: '2026-12-09T15:34:00Z', description, amount: 12.34, currencyCode, type: 'DEBIT'
    });
    const records = [raw('first', 'Loja A'), raw('invalid-schema', ''), raw('invalid-currency', 'Loja B', 'EUR'), raw('last', 'Loja C')];
    const pluggy = {
      assertItem: vi.fn(async () => undefined),
      accounts: vi.fn(async () => [{ id: 'account', type: 'BANK' }]),
      transactions: async function* () { yield records; }
    } as unknown as PluggyClient;
    const upsert = vi.fn(async (_transactions: Transaction[]) => undefined);
    const repository = { rules: vi.fn(async () => []), upsert, memoryEntries: vi.fn(async () => []), cnpjCacheEntries: vi.fn(async () => []), restoreTransactions: vi.fn(async () => 0) } as unknown as FinanceRepository;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const total = await new SyncService(pluggy, repository).syncItem('item');

    expect(total).toBe(2);
    expect(upsert).toHaveBeenCalledOnce();
    expect(upsert.mock.calls[0]?.[0].map((transaction) => transaction.external_id)).toEqual(['first', 'last']);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({ transactionId: 'invalid-schema', reason: expect.any(String) }),
      expect.objectContaining({ transactionId: 'invalid-currency', reason: 'Unsupported transaction currency: EUR' })
    ]);
    warning.mockRestore();
  });
});