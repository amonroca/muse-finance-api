import { describe, expect, it, vi } from 'vitest';
import { LayeredCategorizer, CounterpartyStore } from '../src/services/layered-categorization';
import { CnpjInfo, CnpjLookup } from '../src/services/cnae';
import { CnpjCacheEntry, MemoryEntry } from '../src/types/domain';

const CNPJ = '33000167000101';
const CPF = '52998224725';

class FakeStore implements CounterpartyStore {
  memory: MemoryEntry[] = [];
  cache: CnpjCacheEntry[] = [];
  async memoryEntries() { return this.memory; }
  async upsertMemory(entry: MemoryEntry) {
    this.memory = [...this.memory.filter((e) => !(e.key_type === entry.key_type && e.key === entry.key)), entry];
  }
  async cnpjCacheEntries() { return this.cache; }
  async upsertCnpjCache(entry: CnpjCacheEntry) {
    this.cache = [...this.cache.filter((e) => e.cnpj !== entry.cnpj), entry];
  }
}

const debit = { descricao: 'PIX ENVIADO', estabelecimento: null, origem: 'conta_corrente' as const, tipo: 'debito' as const };
const pixPayload = (documentNumber: string, name = 'Recebedor') => ({
  paymentData: { paymentMethod: 'PIX', receiver: { name, documentNumber } }
});
const noLookup: CnpjLookup = { lookup: vi.fn(async () => { throw new Error('não deveria consultar'); }) };

describe('categorização em camadas', () => {
  it('exclui pagamento de fatura mesmo com memória de contraparte', async () => {
    const store = new FakeStore();
    store.memory.push({
      key_type: 'documento', key: CPF, document_kind: 'cpf', display_name: 'Recebedor',
      category: 'Compras', source: 'manual', confirmed: true
    });
    const layered = new LayeredCategorizer(store, noLookup);
    const result = await layered.categorize(
      { ...debit, descricao: 'PAGAMENTO FATURA CARTAO', valor_centavos: 15000 },
      pixPayload(CPF), [], []
    );
    expect(result).toMatchObject({ categoria: 'Excluir', camada: 'fallback' });
  });

  it('camada 1: memória por documento prevalece sobre fallback', async () => {
    const store = new FakeStore();
    store.memory.push({
      key_type: 'documento', key: CPF, document_kind: 'cpf', display_name: 'Ariana',
      category: 'Transporte escolar', source: 'manual', confirmed: true
    });
    const layered = new LayeredCategorizer(store, noLookup);
    const result = await layered.categorize(
      { ...debit, descricao: 'PIX UBER' }, pixPayload(CPF), [], ['Shopping']
    );
    expect(result).toMatchObject({ categoria: 'Transporte escolar', camada: 'documento' });
  });

  it('camada 2: CNPJ novo sugere por CNAE, cacheia e nasce não confirmado', async () => {
    const store = new FakeStore();
    const lookup = vi.fn(async (): Promise<CnpjInfo> => ({
      razaoSocial: 'Supermercado Exemplo LTDA', nomeFantasia: null,
      cnaeFiscal: 4711302, cnaeDescricao: 'Comércio varejista de mercadorias em geral'
    }));
    const layered = new LayeredCategorizer(store, { lookup });
    const first = await layered.categorize(debit, pixPayload(CNPJ), [], []);
    expect(first).toMatchObject({ categoria: 'Mercado', camada: 'cnae' });
    expect(store.cache).toHaveLength(1);
    expect(store.memory).toEqual([expect.objectContaining({
      key: CNPJ, category: 'Mercado', source: 'cnae_sugestao', confirmed: false
    })]);

    // Segunda transação do mesmo CNPJ: sem nova consulta à BrasilAPI.
    const second = await layered.categorize(debit, pixPayload(CNPJ), [], []);
    expect(second).toMatchObject({ categoria: 'Mercado', camada: 'cnae' });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('camada 2: CNAE sem mapa não sugere e cai para as próximas camadas', async () => {
    const store = new FakeStore();
    const lookup = vi.fn(async (): Promise<CnpjInfo> => ({
      razaoSocial: 'Banco Exemplo S.A.', nomeFantasia: null,
      cnaeFiscal: 6422100, cnaeDescricao: 'Bancos múltiplos'
    }));
    const layered = new LayeredCategorizer(store, { lookup });
    const result = await layered.categorize(debit, pixPayload(CNPJ), [], []);
    expect(result).toMatchObject({ categoria: 'Outros', camada: 'fallback' });
    expect(store.cache[0]).toMatchObject({ suggested_category: null });
    expect(store.memory).toHaveLength(0);
  });

  it('camada 2: falha da BrasilAPI não quebra nem cacheia o erro', async () => {
    const store = new FakeStore();
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lookup = vi.fn(async (): Promise<CnpjInfo> => { throw new Error(`timeout ${CNPJ}`); });
    const layered = new LayeredCategorizer(store, { lookup });
    try {
      const result = await layered.categorize(
        { ...debit, descricao: 'COMPRA ASSAI' }, pixPayload(CNPJ), [], []
      );
      expect(result).toMatchObject({ categoria: 'Mercado', camada: 'fallback' });
      expect(store.cache).toHaveLength(0);
      expect(aviso).toHaveBeenCalledWith({ mensagem: 'Consulta BrasilAPI falhou', evento: 'brasilapi/consulta' });
      expect(JSON.stringify(aviso.mock.calls)).not.toContain(CNPJ);
    } finally { aviso.mockRestore(); }
  });

  it('camada 3: memória por nome do estabelecimento cobre compras', async () => {
    const store = new FakeStore();
    store.memory.push({
      key_type: 'estabelecimento', key: 'FARMACIA CENTRAL', document_kind: null,
      display_name: 'Farmácia Central', category: 'Farmácia', source: 'manual', confirmed: true
    });
    const layered = new LayeredCategorizer(store, noLookup);
    const result = await layered.categorize(
      { descricao: 'COMPRA CARTAO', estabelecimento: 'Ebn *Farmácia Central Ltda 1234', origem: 'cartao_credito', tipo: 'debito' },
      { merchant: { name: 'Ebn *Farmácia Central Ltda 1234', category: 'Shopping' } },
      [], ['Shopping']
    );
    expect(result).toMatchObject({ categoria: 'Farmácia', camada: 'estabelecimento' });
  });

  it('camada 4/5: desconhecido cai no fallback e depois em Outros', async () => {
    const layered = new LayeredCategorizer(new FakeStore(), noLookup);
    const known = await layered.categorize(
      { ...debit, descricao: 'COMPRA SHOPEE' }, { merchant: { name: 'Loja Nova' } }, [], []
    );
    expect(known).toMatchObject({ categoria: 'Compras', camada: 'fallback' });
    const unknown = await layered.categorize(
      { ...debit, descricao: 'COMPRA CARTAO DEBITO' }, { merchant: { name: 'Loja Nova' } }, [], []
    );
    expect(unknown).toMatchObject({ categoria: 'Outros', camada: 'fallback' });
  });

  it('créditos não usam as camadas de contraparte', async () => {
    const store = new FakeStore();
    store.memory.push({
      key_type: 'documento', key: CPF, document_kind: 'cpf', display_name: 'Eu',
      category: 'Mercado', source: 'manual', confirmed: true
    });
    const layered = new LayeredCategorizer(store, noLookup);
    const result = await layered.categorize(
      { ...debit, tipo: 'credito', descricao: 'PIX RECEBIDO AMON GOES ROCA' }, pixPayload(CPF), [], []
    );
    expect(result).toMatchObject({ categoria: 'Excluir', camada: 'fallback' });
  });

  it('sem as tabelas da migração 003, degrada para o fallback', async () => {
    const broken: CounterpartyStore = {
      memoryEntries: async () => { throw new Error('relation does not exist'); },
      upsertMemory: async () => { throw new Error('relation does not exist'); },
      cnpjCacheEntries: async () => { throw new Error('relation does not exist'); },
      upsertCnpjCache: async () => { throw new Error('relation does not exist'); }
    };
    const lookup = vi.fn(async (): Promise<CnpjInfo> => ({
      razaoSocial: 'Supermercado Exemplo LTDA', nomeFantasia: null,
      cnaeFiscal: 4711302, cnaeDescricao: null
    }));
    const layered = new LayeredCategorizer(broken, { lookup });
    const result = await layered.categorize(debit, pixPayload(CNPJ), [], []);
    // A sugestão ainda é aplicada na sessão, mesmo sem persistir.
    expect(result).toMatchObject({ categoria: 'Mercado', camada: 'cnae' });
  });
});
