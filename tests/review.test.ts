import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import { SyncService } from '../src/services/sync';
import { CnpjCacheEntry, MemoryEntry, Transaction } from '../src/types/domain';

const CNPJ = '33000167000101';
const CPF = '52998224725';

const tx = (partial: Partial<Transaction>): Transaction => ({
  id: 'tx', external_id: 'tx', item_id: 'item', account_id: 'account',
  data_hora: '2026-12-09T15:34:00.000Z', descricao: 'COMPRA', estabelecimento: null,
  valor_centavos: 1000, origem: 'conta_corrente', forma_pagamento: 'pix',
  categoria: 'Outros', tipo: 'debito', parcela_atual: null, parcela_total: null,
  raw_payload: null, ...partial
});

let memory: MemoryEntry[];
let cache: CnpjCacheEntry[];
let debits: Transaction[];

const repository = {
  list: vi.fn(async () => []),
  log: vi.fn(async () => 1),
  logStatus: vi.fn(async () => undefined),
  memoryEntries: vi.fn(async () => memory),
  upsertMemory: vi.fn(async (entry: MemoryEntry) => {
    memory = [...memory.filter((e) => !(e.key_type === entry.key_type && e.key === entry.key)), entry];
  }),
  cnpjCacheEntries: vi.fn(async () => cache),
  recentDebits: vi.fn(async () => debits)
} as unknown as FinanceRepository;
const sync = { syncItem: vi.fn(async () => 0) } as unknown as SyncService;
const app = createApp(new FinanceController(repository, sync));
const auth = { Authorization: 'Bearer secret' };

beforeEach(() => {
  process.env.MUSE_API_TOKEN = 'secret';
  memory = [];
  cache = [];
  debits = [];
});
afterEach(() => { delete process.env.MUSE_API_TOKEN; });

describe('fila de revisão de categorias', () => {
  it('exige autenticação', async () => {
    expect((await request(app).get('/revisao/categorias')).status).toBe(401);
    expect((await request(app).post('/revisao/categorias/confirmar').send({})).status).toBe(401);
  });

  it('agrupa desconhecidos por documento e estabelecimento', async () => {
    debits = [
      tx({ id: '1', valor_centavos: 5000, raw_payload: { paymentData: { receiver: { name: 'Loja Pix', documentNumber: CNPJ } } } }),
      tx({ id: '2', valor_centavos: 3000, raw_payload: { paymentData: { receiver: { name: 'Loja Pix', documentNumber: CNPJ } } } }),
      tx({ id: '3', descricao: 'COMPRA CARTAO', estabelecimento: 'Farmácia Central', raw_payload: { merchant: { name: 'Farmácia Central' } } }),
      tx({ id: '4', categoria: 'Mercado', raw_payload: { merchant: { name: 'Mercado Bom' } } })
    ];
    cache = [{
      cnpj: CNPJ, razao_social: 'Banco Exemplo S.A.', nome_fantasia: null,
      cnae_fiscal: 6422100, cnae_descricao: 'Bancos múltiplos', suggested_category: null
    }];
    const response = await request(app).get('/revisao/categorias').set(auth);
    expect(response.status).toBe(200);
    expect(response.body.pendentes).toHaveLength(2);
    expect(response.body.pendentes[0]).toMatchObject({
      chave_tipo: 'documento', chave: CNPJ, documento_tipo: 'cnpj',
      situacao: 'desconhecido', transacoes: 2, total_centavos: 8000, confirmavel: true,
      sugestao: { categoria: null, razao_social: 'Banco Exemplo S.A.' }
    });
    expect(response.body.pendentes[1]).toMatchObject({
      chave_tipo: 'estabelecimento', chave: 'FARMACIA CENTRAL', transacoes: 1
    });
  });

  it('lista sugestões de CNAE aplicadas e não confirmadas', async () => {
    memory = [{
      key_type: 'documento', key: CNPJ, document_kind: 'cnpj',
      display_name: 'Supermercado Exemplo LTDA', category: 'Mercado',
      source: 'cnae_sugestao', confirmed: false
    }];
    cache = [{
      cnpj: CNPJ, razao_social: 'Supermercado Exemplo LTDA', nome_fantasia: null,
      cnae_fiscal: 4711302, cnae_descricao: 'Comércio varejista', suggested_category: 'Mercado'
    }];
    debits = [tx({
      categoria: 'Mercado',
      raw_payload: { paymentData: { receiver: { name: 'Supermercado Exemplo', documentNumber: CNPJ } } }
    })];
    const response = await request(app).get('/revisao/categorias').set(auth);
    expect(response.body.pendentes).toEqual([expect.objectContaining({
      chave: CNPJ, situacao: 'sugestao_cnae', categoria_atual: 'Mercado', transacoes: 1,
      sugestao: expect.objectContaining({ categoria: 'Mercado', cnae_fiscal: 4711302 })
    })]);
  });

  it('confirma documento e estabelecimento como memória manual', async () => {
    const byDocument = await request(app).post('/revisao/categorias/confirmar').set(auth)
      .send({ chave_tipo: 'documento', chave: '529.982.247-25', categoria: 'Transporte escolar', nome_exibicao: 'Ariana' });
    expect(byDocument.status).toBe(200);
    expect(memory).toEqual([expect.objectContaining({
      key_type: 'documento', key: CPF, document_kind: 'cpf',
      category: 'Transporte escolar', source: 'manual', confirmed: true
    })]);

    const byMerchant = await request(app).post('/revisao/categorias/confirmar').set(auth)
      .send({ chave_tipo: 'estabelecimento', chave: 'Ebn *Farmácia Central Ltda', categoria: 'Farmácia' });
    expect(byMerchant.status).toBe(200);
    expect(memory[1]).toMatchObject({ key_type: 'estabelecimento', key: 'FARMACIA CENTRAL', confirmed: true });
  });

  it('rejeita categoria e documento inválidos', async () => {
    expect((await request(app).post('/revisao/categorias/confirmar').set(auth)
      .send({ chave_tipo: 'documento', chave: CPF, categoria: 'Inexistente' })).status).toBe(400);
    expect((await request(app).post('/revisao/categorias/confirmar').set(auth)
      .send({ chave_tipo: 'documento', chave: '123', categoria: 'Mercado' })).status).toBe(400);
  });
});
