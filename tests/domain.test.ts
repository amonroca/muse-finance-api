import { describe, expect, it } from 'vitest';
import { categorize } from '../src/services/categorization';
import { mapTransaction, saoPauloTime, toCents } from '../src/mappers/transaction';
import { Rule } from '../src/types/domain';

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
    expect(categorize({ ...transaction, descricao: 'PAGAMENTO DE BOLETO', origem: 'conta_corrente', valor_centavos: 282742 }, [], [])).toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PGTO.BOLETO REGISTRADO', origem: 'cartao_credito', valor_centavos: 282742 }, [], [])).toBe('Excluir');
    expect(categorize({ ...transaction, descricao: 'PAGAMENTO DE BOLETO', origem: 'conta_corrente', valor_centavos: 15000 }, [], [])).not.toBe('Excluir');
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