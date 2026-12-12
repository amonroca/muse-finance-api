import { describe, expect, it } from 'vitest';
import { extractCounterparty, normalizeDocument, normalizeMerchantName } from '../src/services/counterparty';
import { categoryForCnae } from '../src/services/cnae';

describe('normalizeDocument', () => {
  it('aceita CPF e CNPJ formatados ou só dígitos', () => {
    expect(normalizeDocument('529.982.247-25')).toEqual({ document: '52998224725', kind: 'cpf' });
    expect(normalizeDocument('33.000.167/0001-01')).toEqual({ document: '33000167000101', kind: 'cnpj' });
    expect(normalizeDocument(33000167000101)).toEqual({ document: '33000167000101', kind: 'cnpj' });
  });
  it('rejeita dígito verificador inválido, repetidos e mascarados', () => {
    expect(normalizeDocument('529.982.247-24')).toBeNull();
    expect(normalizeDocument('111.111.111-11')).toBeNull();
    expect(normalizeDocument('**.982.247-**')).toBeNull();
    expect(normalizeDocument('123')).toBeNull();
    expect(normalizeDocument(null)).toBeNull();
    expect(normalizeDocument(undefined)).toBeNull();
  });
});

describe('normalizeMerchantName', () => {
  it('remove acentos, caixa, pontuação, adquirente, sufixo e código de loja', () => {
    expect(normalizeMerchantName('Ebn *Farmácia Central Ltda 1234')).toBe('FARMACIA CENTRAL');
    expect(normalizeMerchantName('DL*NintendoeShop')).toBe('NINTENDOESHOP');
    expect(normalizeMerchantName('Assaí Atacadista S.A.')).toBe('ASSAI ATACADISTA');
    expect(normalizeMerchantName('  Padaria   do  Zé ')).toBe('PADARIA DO ZE');
  });
  it('não apaga o nome inteiro nem aceita lixo', () => {
    expect(normalizeMerchantName('Rede')).toBe('REDE');
    expect(normalizeMerchantName('')).toBeNull();
    expect(normalizeMerchantName(null)).toBeNull();
    expect(normalizeMerchantName(42)).toBeNull();
  });
});

describe('extractCounterparty', () => {
  it('extrai documento e nome do recebedor (Pix/boleto)', () => {
    const counterparty = extractCounterparty({
      paymentData: { paymentMethod: 'PIX', receiver: { name: 'Escola Exemplo', documentNumber: '33.000.167/0001-01' } }
    });
    expect(counterparty).toEqual({
      document: '33000167000101', documentKind: 'cnpj',
      displayName: 'Escola Exemplo', merchantName: null, merchantKey: null
    });
  });
  it('extrai estabelecimento das compras e tolera payload estranho', () => {
    expect(extractCounterparty({ merchant: { name: 'Mercado Bom Preço', category: 'Groceries' } }))
      .toMatchObject({ document: null, merchantKey: 'MERCADO BOM PRECO' });
    expect(extractCounterparty({ merchant: 'escalar' }).merchantKey).toBeNull();
    expect(extractCounterparty(null)).toEqual({
      document: null, documentKind: null, displayName: null, merchantName: null, merchantKey: null
    });
  });
});

describe('categoryForCnae', () => {
  it('mapeia os CNAEs principais e prefere o prefixo mais longo', () => {
    expect(categoryForCnae(4711302)).toBe('Mercado'); // supermercado
    expect(categoryForCnae(4639701)).toBe('Mercado'); // atacado alimentício
    expect(categoryForCnae(4731800)).toBe('Combustível'); // posto
    expect(categoryForCnae(4771701)).toBe('Farmácia');
    expect(categoryForCnae(4772500)).toBe('Compras'); // cosméticos: varejo geral
    expect(categoryForCnae(5611201)).toBe('Restaurante');
    expect(categoryForCnae(8513900)).toBe('Educação');
    expect(categoryForCnae(8610101)).toBe('Saúde');
    expect(categoryForCnae(3520401)).toBe('Gás');
    expect(categoryForCnae(6110801)).toBe('Telefone');
    expect(categoryForCnae(4781400)).toBe('Compras'); // vestuário
  });
  it('não sugere para CNAE ambíguo ou ausente', () => {
    expect(categoryForCnae(6422100)).toBeNull(); // banco
    expect(categoryForCnae(6810201)).toBeNull(); // imobiliária
    expect(categoryForCnae(null)).toBeNull();
    expect(categoryForCnae(600001)).toBeNull(); // extração, com zero à esquerda
  });
});
