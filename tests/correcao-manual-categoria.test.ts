import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { FinanceController } from '../src/controllers/finance';
import { FinanceRepository } from '../src/repositories/finance';
import { OAuthService } from '../src/services/oauth';
import { SyncService } from '../src/services/sync';
import { TransacaoCorrecaoManual } from '../src/services/categoria-manual';
import { CorrecaoManual, Transaction } from '../src/types/domain';

const AGORA = new Date('2026-12-12T22:00:00.000Z');

function transacao(
  parcial: Partial<TransacaoCorrecaoManual> = {}
): TransacaoCorrecaoManual {
  return {
    id: 'pluggy-tx-1',
    descricao: 'Compra generica',
    origem: 'conta_corrente',
    tipo: 'debito',
    categoria: 'Outros',
    categoria_manual: false,
    categoria_manual_em: null,
    categoria_manual_desfeita_em: null,
    categoria_manual_fonte: null,
    excluida_em: null,
    ...parcial
  };
}

let linhas = new Map<string, TransacaoCorrecaoManual>();
const gravarCorrecaoManual = vi.fn(async (id: string, valores: {
  categoria: TransacaoCorrecaoManual['categoria'];
  categoria_manual_em: string;
  categoria_manual_fonte: 'api' | 'app';
}) => {
  const linha = linhas.get(id)!;
  Object.assign(linha, {
    categoria: valores.categoria,
    categoria_manual: true,
    categoria_manual_em: valores.categoria_manual_em,
    categoria_manual_fonte: valores.categoria_manual_fonte
  });
  return {
    id, categoria: linha.categoria, categoria_manual: true,
    categoria_manual_em: linha.categoria_manual_em
  };
});
const gravarDesfazerCategoriaManual = vi.fn(async (id: string, valores: {
  categoria_manual_desfeita_em: string;
  categoria_manual_fonte: 'api' | 'app';
}) => {
  const linha = linhas.get(id)!;
  Object.assign(linha, {
    categoria_manual: false,
    categoria_manual_em: null,
    categoria_manual_desfeita_em: valores.categoria_manual_desfeita_em,
    categoria_manual_fonte: valores.categoria_manual_fonte
  });
  return {
    id, categoria: linha.categoria, categoria_manual: false,
    categoria_manual_em: null
  };
});
const transacaoParaCorrecaoManual = vi.fn(
  async (id: string) => linhas.get(id) ?? null
);
const correcoes: CorrecaoManual[] = [
  {
    id: 'pluggy-tx-1', categoria: 'Mercado', categoria_manual: true,
    categoria_manual_em: '2026-12-12T15:00:00.000Z',
    categoria_manual_desfeita_em: null, categoria_manual_fonte: 'app',
    data_hora: '2026-12-09T15:34:00.000Z', descricao: 'Loja A',
    valor_centavos: 1000, tipo: 'debito'
  },
  {
    id: 'pluggy-tx-2', categoria: 'Compras', categoria_manual: false,
    categoria_manual_em: null,
    categoria_manual_desfeita_em: '2026-12-12T16:00:00.000Z',
    categoria_manual_fonte: 'api',
    data_hora: '2026-12-10T15:34:00.000Z', descricao: 'Loja B',
    valor_centavos: 2000, tipo: 'debito'
  }
];
const listManualCorrections = vi.fn(
  async (_desde: string | null, _limite: number) => correcoes
);
const list = vi.fn(async (): Promise<Transaction[]> => []);
const repository = {
  list,
  transacaoParaCorrecaoManual,
  gravarCorrecaoManual,
  gravarDesfazerCategoriaManual,
  listManualCorrections,
  log: vi.fn(async () => 1),
  logStatus: vi.fn(async () => undefined)
} as unknown as FinanceRepository;
const sync = { syncItem: vi.fn(async () => 0) } as unknown as SyncService;
// OAuth simulado: token mfa_ com escopo configurável por teste.
const oauth = {
  validateToken: vi.fn(async (_token: string) => ['categorias:corrigir'])
} as unknown as OAuthService;
const app = createApp(
  new FinanceController(repository, sync, undefined, oauth, () => AGORA),
  oauth
);
const auth = { Authorization: 'Bearer mfa_teste' };

beforeEach(() => {
  process.env.MUSE_API_TOKEN = 'secret';
  linhas = new Map([['pluggy-tx-1', transacao()]]);
  vi.clearAllMocks();
  vi.mocked(oauth.validateToken).mockResolvedValue(['categorias:corrigir'] as never);
});
afterEach(() => { delete process.env.MUSE_API_TOKEN; });

describe('POST /transacoes/:id/categoria (issue #17, fase 2a)', () => {
  it('exige autenticação e o escopo categorias:corrigir', async () => {
    const semAuth = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').send({ categoria: 'Mercado' });
    expect(semAuth.status).toBe(401);

    vi.mocked(oauth.validateToken).mockResolvedValueOnce(['transacoes:ler'] as never);
    const semEscopo = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Mercado' });
    expect(semEscopo.status).toBe(403);
    expect(semEscopo.body.erro).toEqual({
      codigo: 'insufficient_scope', mensagem: 'Escopo necessário: categorias:corrigir'
    });
    expect(gravarCorrecaoManual).not.toHaveBeenCalled();
  });

  it('corrige gravando categoria, marcador, timestamp e fonte juntos', async () => {
    const response = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Mercado', fonte: 'app' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      transacao: {
        id: 'pluggy-tx-1', categoria: 'Mercado', categoria_manual: true,
        categoria_manual_em: '2026-12-12T19:00:00.000-03:00'
      }
    });
    expect(gravarCorrecaoManual).toHaveBeenCalledWith('pluggy-tx-1', {
      categoria: 'Mercado',
      categoria_manual_em: AGORA.toISOString(),
      categoria_manual_fonte: 'app'
    });
  });

  it('fonte é opcional e o padrão é api; mesma categoria automática ganha marcador', async () => {
    const response = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Outros' });
    expect(response.status).toBe(200);
    expect(gravarCorrecaoManual).toHaveBeenCalledWith('pluggy-tx-1', {
      categoria: 'Outros',
      categoria_manual_em: AGORA.toISOString(),
      categoria_manual_fonte: 'api'
    });
  });

  it('repetir a mesma correção é no-op sem renovar o timestamp', async () => {
    linhas.set('pluggy-tx-1', transacao({
      categoria: 'Mercado', categoria_manual: true,
      categoria_manual_em: '2026-12-10T12:00:00.000Z',
      categoria_manual_fonte: 'app'
    }));
    const response = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Mercado', fonte: 'api' });
    expect(response.status).toBe(200);
    expect(response.body.transacao.categoria_manual_em)
      .toBe('2026-12-10T09:00:00.000-03:00');
    expect(gravarCorrecaoManual).not.toHaveBeenCalled();
  });

  it('categoria fora do enum e fonte inválida são 400, sem normalização', async () => {
    for (const corpo of [
      { categoria: 'mercado' },
      { categoria: 'Supermercado' },
      { categoria: 'Mercado', fonte: 'chat' },
      {},
      { fonte: 'app' }
    ]) {
      const response = await request(app)
        .post('/transacoes/pluggy-tx-1/categoria').set(auth).send(corpo);
      expect(response.status).toBe(400);
      expect(response.body.erro.codigo).toBe('invalid_request');
    }
    expect(gravarCorrecaoManual).not.toHaveBeenCalled();
  });

  it('inexistente é 404 e excluída é 409', async () => {
    const inexistente = await request(app)
      .post('/transacoes/pluggy-tx-x/categoria').set(auth)
      .send({ categoria: 'Mercado' });
    expect(inexistente.status).toBe(404);
    expect(inexistente.body.erro.codigo).toBe('not_found');

    linhas.set('pluggy-tx-1', transacao({
      excluida_em: '2026-12-11T12:00:00.000Z'
    }));
    const excluida = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Mercado' });
    expect(excluida.status).toBe(409);
    expect(excluida.body.erro.codigo).toBe('conflict');
    expect(gravarCorrecaoManual).not.toHaveBeenCalled();
  });

  it('fatura é 409 nos dois caminhos, inclusive pedindo Excluir', async () => {
    linhas.set('pluggy-tx-1', transacao({
      descricao: 'Pagamento de fatura do cartão de crédito',
      categoria: 'Excluir'
    }));
    const conta = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Excluir' });
    expect(conta.status).toBe(409);

    linhas.set('pluggy-tx-1', transacao({
      descricao: 'PGTO.BOLETO REGISTRADO', origem: 'cartao_credito',
      categoria: 'Excluir'
    }));
    const cartao = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Compras' });
    expect(cartao.status).toBe(409);
    expect(gravarCorrecaoManual).not.toHaveBeenCalled();
  });

  it('entrar em Excluir fora de fatura é permitido', async () => {
    linhas.set('pluggy-tx-1', transacao({
      descricao: 'PAGAMENTO DE BOLETO', origem: 'conta_corrente'
    }));
    const response = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Excluir' });
    expect(response.status).toBe(200);
    expect(response.body.transacao.categoria).toBe('Excluir');
  });

  it('sem as migrações 011/012 responde 503 sem gravar nada', async () => {
    transacaoParaCorrecaoManual.mockRejectedValueOnce(
      Object.assign(new Error('column categoria_manual_fonte does not exist'),
        { code: '42703' })
    );
    const leitura = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Mercado' });
    expect(leitura.status).toBe(503);
    expect(leitura.body.erro.codigo).toBe('temporarily_unavailable');
    expect(JSON.stringify(leitura.body)).not.toContain('categoria_manual_fonte');
    expect(gravarCorrecaoManual).not.toHaveBeenCalled();

    gravarCorrecaoManual.mockRejectedValueOnce(
      Object.assign(new Error('column categoria_manual_desfeita_em does not exist'),
        { code: 'PGRST204' })
    );
    const escrita = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria').set(auth)
      .send({ categoria: 'Mercado' });
    expect(escrita.status).toBe(503);
  });
});

describe('POST /transacoes/:id/categoria/desfazer (issue #17, fase 2a)', () => {
  beforeEach(() => {
    linhas.set('pluggy-tx-1', transacao({
      categoria: 'Mercado', categoria_manual: true,
      categoria_manual_em: '2026-12-10T12:00:00.000Z',
      categoria_manual_fonte: 'app'
    }));
  });

  it('desfaz mantendo a categoria até o próximo sync', async () => {
    const response = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria/desfazer').set(auth).send({});
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      transacao: {
        id: 'pluggy-tx-1', categoria: 'Mercado', categoria_manual: false,
        categoria_manual_em: null
      }
    });
    expect(gravarDesfazerCategoriaManual).toHaveBeenCalledWith('pluggy-tx-1', {
      categoria_manual_desfeita_em: AGORA.toISOString(),
      categoria_manual_fonte: 'api'
    });
  });

  it('já automática é no-op; inexistente 404; excluída 409; sem escopo 403', async () => {
    linhas.set('pluggy-tx-1', transacao());
    const automatica = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria/desfazer').set(auth).send({});
    expect(automatica.status).toBe(200);
    expect(gravarDesfazerCategoriaManual).not.toHaveBeenCalled();

    const inexistente = await request(app)
      .post('/transacoes/pluggy-tx-x/categoria/desfazer').set(auth).send({});
    expect(inexistente.status).toBe(404);

    linhas.set('pluggy-tx-1', transacao({
      categoria_manual: true,
      categoria_manual_em: '2026-12-10T12:00:00.000Z',
      excluida_em: '2026-12-11T12:00:00.000Z'
    }));
    const excluida = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria/desfazer').set(auth).send({});
    expect(excluida.status).toBe(409);

    vi.mocked(oauth.validateToken).mockResolvedValueOnce(['transacoes:ler'] as never);
    const semEscopo = await request(app)
      .post('/transacoes/pluggy-tx-1/categoria/desfazer').set(auth).send({});
    expect(semEscopo.status).toBe(403);
  });
});

describe('GET /transacoes/correcoes-manuais (issue #17, fase 2a)', () => {
  beforeEach(() => {
    vi.mocked(oauth.validateToken).mockResolvedValue(['transacoes:ler'] as never);
  });

  it('exige autenticação e o escopo transacoes:ler', async () => {
    expect((await request(app).get('/transacoes/correcoes-manuais')).status)
      .toBe(401);
    vi.mocked(oauth.validateToken).mockResolvedValueOnce(['categorias:corrigir'] as never);
    const semEscopo = await request(app)
      .get('/transacoes/correcoes-manuais').set(auth);
    expect(semEscopo.status).toBe(403);
    expect(listManualCorrections).not.toHaveBeenCalled();
  });

  it('retorna correções e desfazeres com snapshot e limite padrão', async () => {
    const response = await request(app)
      .get('/transacoes/correcoes-manuais').set(auth);
    expect(response.status).toBe(200);
    expect(listManualCorrections).toHaveBeenCalledWith(null, 100);
    expect(response.body).toEqual({
      correcoes: [
        {
          id: 'pluggy-tx-1', categoria: 'Mercado', categoria_manual: true,
          categoria_manual_em: '2026-12-12T12:00:00.000-03:00',
          categoria_manual_desfeita_em: null, categoria_manual_fonte: 'app',
          data_hora: '2026-12-09T12:34:00.000-03:00', descricao: 'Loja A',
          valor_centavos: 1000, tipo: 'debito'
        },
        {
          id: 'pluggy-tx-2', categoria: 'Compras', categoria_manual: false,
          categoria_manual_em: null,
          categoria_manual_desfeita_em: '2026-12-12T13:00:00.000-03:00',
          categoria_manual_fonte: 'api',
          data_hora: '2026-12-10T12:34:00.000-03:00', descricao: 'Loja B',
          valor_centavos: 2000, tipo: 'debito'
        }
      ]
    });
  });

  it('encaminha desde e limite (watermark inclusivo) e rejeita inválidos', async () => {
    const response = await request(app)
      .get('/transacoes/correcoes-manuais?desde=2026-12-12T12%3A00%3A00-03%3A00&limite=1')
      .set(auth);
    expect(response.status).toBe(200);
    expect(listManualCorrections).toHaveBeenCalledWith('2026-12-12T12:00:00-03:00', 1);

    for (const query of ['desde=ontem', 'limite=0', 'limite=501']) {
      const invalida = await request(app)
        .get(`/transacoes/correcoes-manuais?${query}`).set(auth);
      expect(invalida.status).toBe(400);
    }
  });

  it('sem a migração 012 responde 503 explicando, sem expor detalhes', async () => {
    listManualCorrections.mockRejectedValueOnce(
      new Error('function list_muse_correcoes_manuais does not exist')
    );
    const erro = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await request(app)
      .get('/transacoes/correcoes-manuais').set(auth);
    expect(response.status).toBe(503);
    expect(response.body.erro.mensagem).toContain('migração 012');
    expect(JSON.stringify(response.body)).not.toContain('list_muse_correcoes_manuais');
    erro.mockRestore();
  });
});

describe('GET /transacoes expõe o marcador manual (issue #17, fase 2a)', () => {
  const base: Transaction = {
    id: 'a', external_id: 'a', item_id: 'item', account_id: 'conta',
    data_hora: '2026-12-09T15:34:00.123456+00:00', descricao: 'Loja',
    estabelecimento: null, valor_centavos: 100, origem: 'conta_corrente',
    forma_pagamento: 'pix', categoria: 'Mercado', tipo: 'debito',
    parcela_atual: null, parcela_total: null, raw_payload: null
  };

  it('forma exata com marcador e pré-011 false/null', async () => {
    vi.mocked(oauth.validateToken).mockResolvedValue(['transacoes:ler'] as never);
    list.mockResolvedValueOnce([
      {
        ...base, categoria_manual: true,
        categoria_manual_em: '2026-12-10T12:00:00.000Z'
      },
      { ...base, id: 'b' }
    ]);
    const response = await request(app).get('/transacoes?limite=2').set(auth);
    expect(response.status).toBe(200);
    expect(response.body.transacoes[0]).toEqual({
      id: 'a', data_hora: '2026-12-09T12:34:00.123-03:00',
      descricao: 'Loja', estabelecimento: null, valor_centavos: 100,
      origem: 'conta_corrente', forma_pagamento: 'pix',
      categoria: 'Mercado', tipo: 'debito', categoria_manual: true,
      categoria_manual_em: '2026-12-10T09:00:00.000-03:00'
    });
    expect(response.body.transacoes[1].categoria_manual).toBe(false);
    expect(response.body.transacoes[1].categoria_manual_em).toBeNull();
  });
});
