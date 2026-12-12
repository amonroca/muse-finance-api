import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveFormaEstabelecimento } from '../src/mappers/transaction';
import { FinanceRepository } from '../src/repositories/finance';
import { supabase } from '../src/db/supabase';
import {
  formatRelatorioFormaEstabelecimento, reclassifyFormaEstabelecimento,
  FormaEstabelecimentoCursor, FormaEstabelecimentoRow, FormaEstabelecimentoStore
} from '../src/services/reclassify-forma-estabelecimento';
import { PaymentMethod } from '../src/types/domain';

vi.mock('../src/db/supabase', () => ({ supabase: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(supabase).mockReset();
});

describe('deriveFormaEstabelecimento (função pura, issue #10)', () => {
  it.each([
    ['BOLETO', 'BOLETO', 'boleto'],
    ['TED', 'TED', 'ted'],
    ['DOC', null, 'ted'],
    ['TARIFA_SERVICOS_AVULSOS', 'OTHER', 'tarifa'],
    ['SAQUE', 'OTHER', 'saque'],
    ['CONVENIO_ARRECADACAO', 'OTHER', 'convenio'],
    ['PIX', 'PIX', 'pix'],
    ['CASH', 'CASH', 'dinheiro'],
    ['PAGAMENTO', 'BOLETO', 'boleto'],
    ['OUTROS', 'CASHBACK', 'debito'],
    ['PAGAMENTO', 'OTHER', 'debito']
  ] as const)('operationType %s / paymentMethod %s vira %s em débito',
    (operationType, paymentMethod, esperado) => {
      const derivado = deriveFormaEstabelecimento(
        { operationType, paymentData: { paymentMethod } }, 'conta_corrente', 'debito'
      );
      expect(derivado.forma_pagamento).toBe(esperado);
    });

  it('cartão de crédito é cartao pela origem, mesmo com operationType detalhado', () => {
    expect(deriveFormaEstabelecimento(
      { operationType: 'BOLETO', paymentData: { paymentMethod: 'BOLETO' } },
      'cartao_credito', 'debito'
    ).forma_pagamento).toBe('cartao');
  });

  it('crédito não ganha valor novo nem estabelecimento do recebedor', () => {
    const derivado = deriveFormaEstabelecimento(
      {
        operationType: 'TED',
        paymentData: { paymentMethod: 'TED', receiver: { name: 'O Proprio Usuario' } }
      },
      'conta_corrente', 'credito'
    );
    expect(derivado.forma_pagamento).toBe('debito');
    expect(derivado.estabelecimento).toBeNull();
  });

  it('merchant tem prioridade; recebedor só em débito, com trim e teto de 120', () => {
    const comMerchant = deriveFormaEstabelecimento(
      {
        operationType: 'PIX',
        merchant: { name: '  Loja Exemplo  ' },
        paymentData: { paymentMethod: 'PIX', receiver: { name: 'Recebedor Exemplo' } }
      },
      'conta_corrente', 'debito'
    );
    expect(comMerchant.estabelecimento).toBe('Loja Exemplo');
    expect(comMerchant.merchantName).toBe('Loja Exemplo');

    const nomeLongo = `  ${'A'.repeat(200)}  `;
    const semMerchant = deriveFormaEstabelecimento(
      {
        operationType: 'PIX',
        paymentData: { paymentMethod: 'PIX', receiver: { name: nomeLongo } }
      },
      'conta_corrente', 'debito'
    );
    expect(semMerchant.estabelecimento).toHaveLength(120);
    expect(semMerchant.merchantName).toBeNull();
  });

  it('payload malformado não quebra: fallback debito e estabelecimento nulo', () => {
    for (const payload of [null, undefined, 'texto', 42, [], { paymentData: 'x' }]) {
      const derivado = deriveFormaEstabelecimento(payload, 'conta_corrente', 'debito');
      expect(derivado.forma_pagamento).toBe('debito');
      expect(derivado.estabelecimento).toBeNull();
    }
  });
});

const linha = (overrides: Partial<FormaEstabelecimentoRow>): FormaEstabelecimentoRow => ({
  id: 'pluggy-tx-1',
  data_hora: '2026-08-10T12:00:00.000-03:00',
  origem: 'conta_corrente',
  tipo: 'debito',
  forma_pagamento: 'debito',
  estabelecimento: null,
  raw_payload: { operationType: 'PAGAMENTO', paymentData: { paymentMethod: 'OTHER' } },
  excluida_em: null,
  ...overrides
});

/** Store em memória com a mesma semântica de cursor do repositório. */
class FakeStore implements FormaEstabelecimentoStore {
  updates: Array<{
    id: string;
    valores: { forma_pagamento: PaymentMethod; estabelecimento: string | null };
  }> = [];
  cursores: Array<FormaEstabelecimentoCursor | null> = [];

  constructor(public linhas: FormaEstabelecimentoRow[]) {}

  async transactionsPageAfter(
    cursor: FormaEstabelecimentoCursor | null,
    limit: number
  ): Promise<FormaEstabelecimentoRow[]> {
    this.cursores.push(cursor);
    const ordenadas = [...this.linhas].sort((a, b) =>
      a.data_hora.localeCompare(b.data_hora) || a.id.localeCompare(b.id));
    const depois = cursor
      ? ordenadas.filter((row) => row.data_hora > cursor.data_hora
        || (row.data_hora === cursor.data_hora && row.id > cursor.id))
      : ordenadas;
    return depois.slice(0, limit).map((row) => ({ ...row }));
  }

  async updateFormaEstabelecimento(
    id: string,
    valores: { forma_pagamento: PaymentMethod; estabelecimento: string | null }
  ): Promise<void> {
    this.updates.push({ id, valores });
    const row = this.linhas.find((candidate) => candidate.id === id);
    if (row) Object.assign(row, valores);
  }
}

const historico = (): FormaEstabelecimentoRow[] => [
  // Boleto antigo: forma e estabelecimento corrigidos.
  linha({
    id: 'pluggy-tx-boleto', data_hora: '2026-08-05T10:00:00.000-03:00',
    raw_payload: {
      operationType: 'BOLETO',
      paymentData: { paymentMethod: 'BOLETO', receiver: { name: 'Recebedor Boleto' } }
    }
  }),
  // Pix antigo sem estabelecimento: só preenche, forma já é pix.
  linha({
    id: 'pluggy-tx-pix', data_hora: '2026-08-06T10:00:00.000-03:00',
    forma_pagamento: 'pix',
    raw_payload: {
      operationType: 'PIX',
      paymentData: { paymentMethod: 'PIX', receiver: { name: 'Recebedor Pix' } }
    }
  }),
  // Sem payload (expurgado): pulada e contada, nunca recalculada.
  linha({
    id: 'pluggy-tx-sem-payload', data_hora: '2026-08-07T10:00:00.000-03:00',
    forma_pagamento: 'boleto', estabelecimento: 'Mantido', raw_payload: null
  }),
  // Excluída (tombstone): pulada e contada.
  linha({
    id: 'pluggy-tx-excluida', data_hora: '2026-08-08T10:00:00.000-03:00',
    excluida_em: '2026-12-01T10:00:00.000-03:00',
    raw_payload: {
      operationType: 'BOLETO',
      paymentData: { paymentMethod: 'BOLETO', receiver: { name: 'Recebedor Excluido' } }
    }
  }),
  // Estabelecimento já gravado divergente do derivado: alerta, sem
  // sobrescrever; a forma ainda é corrigida preservando o valor atual.
  linha({
    id: 'pluggy-tx-divergente', data_hora: '2026-09-01T10:00:00.000-03:00',
    estabelecimento: 'Nome Gravado',
    raw_payload: {
      operationType: 'TARIFA_SERVICOS_AVULSOS',
      merchant: { name: 'Nome Derivado' },
      paymentData: { paymentMethod: 'OTHER' }
    }
  }),
  // Já correta: nenhuma mudança.
  linha({
    id: 'pluggy-tx-correta', data_hora: '2026-09-02T10:00:00.000-03:00',
    forma_pagamento: 'saque',
    raw_payload: { operationType: 'SAQUE', paymentData: { paymentMethod: 'OTHER' } }
  })
];

describe('reclassifyFormaEstabelecimento (fase 3 da issue #10)', () => {
  it('dry-run reporta sem gravar, com guardas e contagens', async () => {
    const store = new FakeStore(historico());
    const relatorio = await reclassifyFormaEstabelecimento(store, { apply: false });

    expect(store.updates).toEqual([]);
    expect(relatorio.analisadas).toBe(6);
    expect(relatorio.semPayload).toBe(1);
    expect(relatorio.excluidasPuladas).toBe(1);
    expect(relatorio.mudancas).toBe(3);
    expect(Object.fromEntries(relatorio.transicoesForma)).toEqual({
      'debito -> boleto': 1,
      'debito -> tarifa': 1
    });
    expect(Object.fromEntries(relatorio.estabelecimentoPreenchidoPorForma)).toEqual({
      boleto: 1,
      pix: 1
    });
    expect(relatorio.alertasEstabelecimentoDivergente).toBe(1);
    expect(relatorio.porAnoMes.get('2026-08')).toEqual({ analisadas: 4, mudancas: 2 });
    expect(relatorio.porAnoMes.get('2026-09')).toEqual({ analisadas: 2, mudancas: 1 });
  });

  it('apply grava só forma_pagamento e estabelecimento, nunca categoria', async () => {
    const store = new FakeStore(historico());
    await reclassifyFormaEstabelecimento(store, { apply: true });

    expect(store.updates.map((update) => update.id)).toEqual([
      'pluggy-tx-boleto', 'pluggy-tx-pix', 'pluggy-tx-divergente'
    ]);
    for (const update of store.updates) {
      expect(Object.keys(update.valores).sort()).toEqual([
        'estabelecimento', 'forma_pagamento'
      ]);
      expect(update.valores).not.toHaveProperty('categoria');
    }
    // Estabelecimento já gravado é preservado, não sobrescrito.
    expect(store.updates[2]?.valores).toEqual({
      forma_pagamento: 'tarifa', estabelecimento: 'Nome Gravado'
    });
    // Guardas: sem payload e excluída ficam como estavam.
    const porId = new Map(store.linhas.map((row) => [row.id, row]));
    expect(porId.get('pluggy-tx-sem-payload')?.forma_pagamento).toBe('boleto');
    expect(porId.get('pluggy-tx-excluida')?.forma_pagamento).toBe('debito');
    expect(porId.get('pluggy-tx-excluida')?.estabelecimento).toBeNull();
  });

  it('idempotente: dry-run após apply reporta zero mudanças', async () => {
    const store = new FakeStore(historico());
    await reclassifyFormaEstabelecimento(store, { apply: true });
    const segundo = await reclassifyFormaEstabelecimento(store, { apply: false });

    expect(segundo.mudancas).toBe(0);
    expect(segundo.transicoesForma.size).toBe(0);
    expect(segundo.estabelecimentoPreenchidoPorForma.size).toBe(0);
    // O alerta de divergência persiste por desenho: o valor gravado
    // continua diferente do derivado e nunca é sobrescrito.
    expect(segundo.alertasEstabelecimentoDivergente).toBe(1);
  });

  it('pagina por cursor (data_hora, id) sem pular nem repetir', async () => {
    const mesmoInstante = '2026-08-10T12:00:00.000-03:00';
    const linhas = ['c', 'a', 'e', 'b', 'd'].map((sufixo) => linha({
      id: `pluggy-tx-${sufixo}`, data_hora: mesmoInstante,
      raw_payload: {
        operationType: 'BOLETO',
        paymentData: { paymentMethod: 'BOLETO', receiver: { name: 'Recebedor' } }
      }
    }));
    const store = new FakeStore(linhas);
    const relatorio = await reclassifyFormaEstabelecimento(store, {
      apply: true, pageSize: 2
    });

    expect(relatorio.analisadas).toBe(5);
    expect(relatorio.mudancas).toBe(5);
    expect(store.updates.map((update) => update.id)).toEqual([
      'pluggy-tx-a', 'pluggy-tx-b', 'pluggy-tx-c', 'pluggy-tx-d', 'pluggy-tx-e'
    ]);
    expect(store.cursores).toEqual([
      null,
      { data_hora: mesmoInstante, id: 'pluggy-tx-b' },
      { data_hora: mesmoInstante, id: 'pluggy-tx-d' }
    ]);
  });

  it('relatório só tem contagens, sem nome de recebedor', async () => {
    const store = new FakeStore(historico());
    const relatorio = await reclassifyFormaEstabelecimento(store, { apply: false });
    const texto = formatRelatorioFormaEstabelecimento(relatorio, false);

    expect(texto).toContain('DRY-RUN');
    expect(texto).toContain('Transações analisadas: 6');
    expect(texto).toContain('debito -> boleto: 1');
    expect(texto).toContain('2026-08: 4 / 2');
    expect(texto).not.toContain('Recebedor');
    expect(texto).not.toContain('Nome Gravado');
    expect(texto).not.toContain('Nome Derivado');
  });
});

describe('FinanceRepository da fase 3 (mock do Supabase)', () => {
  it('updateFormaEstabelecimento grava somente as duas colunas', async () => {
    const eq = vi.fn(async () => ({ error: null }));
    const update = vi.fn(() => ({ eq }));
    vi.mocked(supabase).mockReturnValue({
      from: vi.fn(() => ({ update }))
    } as never);

    await new FinanceRepository().updateFormaEstabelecimento('pluggy-tx-1', {
      forma_pagamento: 'boleto', estabelecimento: 'Recebedor Exemplo'
    });

    expect(update).toHaveBeenCalledTimes(1);
    const payload = update.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['estabelecimento', 'forma_pagamento']);
    expect(payload).not.toHaveProperty('categoria');
    expect(eq).toHaveBeenCalledWith('id', 'pluggy-tx-1');
  });

  it('transactionsPageAfter filtra pelo cursor (data_hora, id)', async () => {
    const or = vi.fn(async () => ({ data: [], error: null }));
    const limit = vi.fn(() => ({ or }));
    const order = vi.fn(() => ({ order, limit }));
    const select = vi.fn(() => ({ order }));
    vi.mocked(supabase).mockReturnValue({
      from: vi.fn(() => ({ select }))
    } as never);

    const cursor = { data_hora: '2026-08-10T12:00:00.000-03:00', id: 'pluggy-tx-b' };
    await new FinanceRepository().transactionsPageAfter(cursor, 500);

    expect(select).toHaveBeenCalledWith(expect.stringContaining('raw_payload'));
    expect(limit).toHaveBeenCalledWith(500);
    expect(or).toHaveBeenCalledWith(
      'data_hora.gt."2026-08-10T12:00:00.000-03:00",'
      + 'and(data_hora.eq."2026-08-10T12:00:00.000-03:00",id.gt."pluggy-tx-b")'
    );
  });
});
