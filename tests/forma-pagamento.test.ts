import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapTransaction, PluggyTransaction } from '../src/mappers/transaction';
import { FinanceRepository } from '../src/repositories/finance';
import { supabase } from '../src/db/supabase';
import { LayeredCategorizer, CounterpartyStore } from '../src/services/layered-categorization';
import { CnpjLookup } from '../src/services/cnae';
import { MemoryEntry, Rule, Transaction } from '../src/types/domain';

vi.mock('../src/db/supabase', () => ({ supabase: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(supabase).mockReset();
});

const contaCorrente = { id: 'account', type: 'BANK', subtype: 'CHECKING_ACCOUNT' };
const cartaoCredito = { id: 'account', type: 'CREDIT', subtype: 'CREDIT_CARD' };

const raw = (overrides: Partial<PluggyTransaction> = {}): PluggyTransaction => ({
  id: 'tx', accountId: 'account', date: '2026-12-09T15:34:00Z',
  description: 'Lancamento', amount: -10, currencyCode: 'BRL', type: 'DEBIT',
  ...overrides
});

describe('forma_pagamento detalhada (issue #10)', () => {
  it.each([
    ['BOLETO', 'BOLETO', 'boleto'],
    ['TED', 'TED', 'ted'],
    ['DOC', null, 'ted'],
    ['TARIFA_SERVICOS_AVULSOS', 'OTHER', 'tarifa'],
    ['SAQUE', 'OTHER', 'saque'],
    ['CONVENIO_ARRECADACAO', 'OTHER', 'convenio'],
    ['PIX', 'PIX', 'pix'],
    ['CASH', 'CASH', 'dinheiro']
  ] as const)('operationType %s vira %s em débito', (operationType, paymentMethod, esperado) => {
    const mapped = mapTransaction(
      raw({ operationType, paymentData: { paymentMethod } }), contaCorrente, 'item', []
    );
    expect(mapped.forma_pagamento).toBe(esperado);
  });

  it('usa paymentMethod exato quando operationType não diz nada', () => {
    const mapped = mapTransaction(
      raw({ operationType: 'PAGAMENTO', paymentData: { paymentMethod: 'BOLETO' } }),
      contaCorrente, 'item', []
    );
    expect(mapped.forma_pagamento).toBe('boleto');
  });

  it('match exato: CASHBACK não é dinheiro e PIX em substring não é pix', () => {
    expect(mapTransaction(
      raw({ operationType: 'OUTROS', paymentData: { paymentMethod: 'CASHBACK' } }),
      contaCorrente, 'item', []
    ).forma_pagamento).toBe('debito');
    expect(mapTransaction(
      raw({ operationType: 'PIXEL', paymentData: { paymentMethod: 'OTHER' } }),
      contaCorrente, 'item', []
    ).forma_pagamento).toBe('debito');
  });

  it('fallback debito para PAGAMENTO, OUTROS, OPERACAO_CREDITO e compra no débito', () => {
    for (const operationType of ['PAGAMENTO', 'OUTROS', 'OPERACAO_CREDITO', 'CARTAO', null]) {
      const mapped = mapTransaction(
        raw({ operationType, paymentData: { paymentMethod: 'OTHER' } }),
        contaCorrente, 'item', []
      );
      expect(mapped.forma_pagamento).toBe('debito');
    }
  });

  it('crédito mantém o comportamento anterior, sem valor novo', () => {
    for (const operationType of ['BOLETO', 'TED', 'SAQUE', 'CONVENIO_ARRECADACAO', 'TARIFA_SERVICOS_AVULSOS']) {
      const mapped = mapTransaction(
        raw({ type: 'CREDIT', amount: 10, operationType, paymentData: { paymentMethod: operationType } }),
        contaCorrente, 'item', []
      );
      expect(mapped.forma_pagamento).toBe('debito');
    }
    expect(mapTransaction(
      raw({ type: 'CREDIT', amount: 10, operationType: 'PIX', paymentData: { paymentMethod: 'PIX' } }),
      contaCorrente, 'item', []
    ).forma_pagamento).toBe('pix');
  });

  it('cartão de crédito continua cartao pela origem, mesmo com operationType detalhado', () => {
    const mapped = mapTransaction(
      raw({ operationType: 'BOLETO', paymentData: { paymentMethod: 'BOLETO' } }),
      cartaoCredito, 'item', []
    );
    expect(mapped).toMatchObject({ origem: 'cartao_credito', forma_pagamento: 'cartao' });
  });
});

describe('estabelecimento pelo recebedor (issue #10)', () => {
  it('preenche com receiver.name em débito sem merchant, com trim', () => {
    const mapped = mapTransaction(raw({
      operationType: 'BOLETO',
      paymentData: { paymentMethod: 'BOLETO', receiver: { name: '  Escola Exemplo  ' } }
    }), contaCorrente, 'item', []);
    expect(mapped.estabelecimento).toBe('Escola Exemplo');
  });

  it('merchant.name tem prioridade sobre o recebedor', () => {
    const mapped = mapTransaction(raw({
      merchant: { name: ' Loja Exemplo ' },
      paymentData: { paymentMethod: 'PIX', receiver: { name: 'Outra Pessoa' } }
    }), contaCorrente, 'item', []);
    expect(mapped.estabelecimento).toBe('Loja Exemplo');
  });

  it('merchant vazio cai para o recebedor; recebedor vazio fica nulo', () => {
    expect(mapTransaction(raw({
      merchant: { name: '   ' },
      paymentData: { paymentMethod: 'PIX', receiver: { name: 'Recebedor' } }
    }), contaCorrente, 'item', []).estabelecimento).toBe('Recebedor');
    expect(mapTransaction(raw({
      paymentData: { paymentMethod: 'PIX', receiver: { name: '   ' } }
    }), contaCorrente, 'item', []).estabelecimento).toBeNull();
  });

  it('crédito não ganha estabelecimento do recebedor', () => {
    const mapped = mapTransaction(raw({
      type: 'CREDIT', amount: 10, operationType: 'PIX',
      paymentData: { paymentMethod: 'PIX', receiver: { name: 'Proprio Usuario' } }
    }), contaCorrente, 'item', []);
    expect(mapped.estabelecimento).toBeNull();
  });

  it('aplica teto de tamanho ao nome do recebedor', () => {
    const mapped = mapTransaction(raw({
      paymentData: { paymentMethod: 'PIX', receiver: { name: 'A'.repeat(200) } }
    }), contaCorrente, 'item', []);
    expect(mapped.estabelecimento).toHaveLength(120);
  });

  it('preencher estabelecimento não muda a categorização do mapper', () => {
    const rule: Rule = {
      id: 1, priority: 1, active: true, match_field: 'estabelecimento',
      match_type: 'contains', pattern: 'escola', target_category: 'Educação'
    };
    const viaRecebedor = mapTransaction(raw({
      description: 'PIX ENVIADO',
      paymentData: { paymentMethod: 'PIX', receiver: { name: 'Escola Exemplo' } }
    }), contaCorrente, 'item', [rule]);
    expect(viaRecebedor.estabelecimento).toBe('Escola Exemplo');
    expect(viaRecebedor.categoria).toBe('Outros');

    const viaMerchant = mapTransaction(raw({
      description: 'COMPRA', merchant: { name: 'Escola Exemplo' }
    }), contaCorrente, 'item', [rule]);
    expect(viaMerchant.categoria).toBe('Educação');
  });
});

describe('categorização em camadas não usa o recebedor como estabelecimento', () => {
  const noLookup: CnpjLookup = { lookup: vi.fn(async () => { throw new Error('não deveria consultar'); }) };
  const storeComMemoria = (): CounterpartyStore => {
    const memory: MemoryEntry[] = [{
      key_type: 'estabelecimento', key: 'ESCOLA EXEMPLO', document_kind: null,
      display_name: 'Escola Exemplo', category: 'Educação', source: 'manual', confirmed: true
    }];
    return {
      memoryEntries: async () => memory,
      upsertMemory: async () => undefined,
      cnpjCacheEntries: async () => [],
      upsertCnpjCache: async () => undefined
    };
  };
  const debito = {
    descricao: 'PIX ENVIADO', estabelecimento: 'Escola Exemplo',
    origem: 'conta_corrente' as const, tipo: 'debito' as const
  };

  it('memória por estabelecimento não casa com receiver.name', async () => {
    const layered = new LayeredCategorizer(storeComMemoria(), noLookup);
    const result = await layered.categorize(
      debito,
      { paymentData: { paymentMethod: 'PIX', receiver: { name: 'Escola Exemplo' } } },
      [], []
    );
    expect(result).toMatchObject({ categoria: 'Outros', camada: 'fallback' });
    expect(result.contraparte.merchantKey).toBeNull();
  });

  it('memória por estabelecimento continua casando com merchant.name', async () => {
    const layered = new LayeredCategorizer(storeComMemoria(), noLookup);
    const result = await layered.categorize(
      debito, { merchant: { name: 'Escola Exemplo' } }, [], []
    );
    expect(result).toMatchObject({ categoria: 'Educação', camada: 'estabelecimento' });
  });
});

describe('upsert sem a migração 010 degrada para debito', () => {
  const transaction = (forma: Transaction['forma_pagamento']): Transaction => ({
    id: 'pluggy-tx-1', external_id: '1', item_id: 'item', account_id: 'account',
    data_hora: '2026-12-09T15:34:00Z', descricao: 'Boleto', estabelecimento: 'Recebedor',
    valor_centavos: 1000, origem: 'conta_corrente', forma_pagamento: forma,
    categoria: 'Outros', tipo: 'debito', parcela_atual: null, parcela_total: null,
    raw_payload: null
  });
  // Desde a issue #17 o upsert vai pelo RPC upsert_muse_transactions;
  // a degradação de forma continua valendo nesse caminho.
  const mockUpsert = (results: Array<{ error: unknown }>) => {
    const rpc = vi.fn();
    for (const result of results) rpc.mockResolvedValueOnce(result);
    vi.mocked(supabase).mockReturnValue({ rpc } as never);
    return rpc;
  };

  it('check constraint (23514) com forma detalhada regrava como debito e avisa sem dado sensível', async () => {
    const upsert = mockUpsert([
      { error: { code: '23514', message: 'new row violates check constraint, linha com dado sensivel' } },
      { error: null }
    ]);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await new FinanceRepository().upsert([transaction('boleto')]);

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[0]?.[0]).toBe('upsert_muse_transactions');
    expect(upsert.mock.calls[1]?.[1]).toEqual({
      p_transacoes: [expect.objectContaining({ forma_pagamento: 'debito' })]
    });
    expect(warning).toHaveBeenCalledOnce();
    expect(JSON.stringify(warning.mock.calls)).not.toContain('sensivel');
  });

  it('23514 sem forma detalhada continua lançando o erro', async () => {
    const error = { code: '23514', message: 'outro check' };
    const upsert = mockUpsert([{ error }]);
    await expect(new FinanceRepository().upsert([transaction('pix')])).rejects.toBe(error);
    expect(upsert).toHaveBeenCalledOnce();
  });

  it('erro que não é de check continua lançando, mesmo com forma detalhada', async () => {
    const error = { code: '08006', message: 'conexao caiu' };
    const upsert = mockUpsert([{ error }]);
    await expect(new FinanceRepository().upsert([transaction('ted')])).rejects.toBe(error);
    expect(upsert).toHaveBeenCalledOnce();
  });
});
