import { isCardBillPayment } from './categorization';
import {
  CategoriaManualEstado, CategoriaManualFonte, Category, Transaction
} from '../types/domain';

/**
 * Correção pontual de categoria (issue #17, fase 2a): vale só para
 * aquela transação, ganha o marcador manual (sql/011) e o sync passa a
 * preservá-la. Não vira regra nem memória de contraparte — decisão
 * pontual e decisão de grupo são mecanismos separados.
 *
 * Regras:
 * - fatura fica acima do manual: corrigir pagamento de fatura é 409,
 *   qualquer que seja a categoria pedida (inclusive `Excluir`, para
 *   não gravar marcador em fatura);
 * - transação excluída (tombstone) é 409: corrigir o que saiu do
 *   orçamento não faz sentido, e a reaparição recategoriza;
 * - entrar em `Excluir` manualmente fora de fatura é permitido — é
 *   uso central da correção pontual (transferência própria etc.);
 * - repetir a mesma correção é no-op sem renovar o timestamp, para
 *   retry do cliente não gerar evento novo no feed;
 * - desfazer mantém a categoria atual até o próximo sync/reclassify
 *   recategorizar, grava `categoria_manual_desfeita_em` (o evento que
 *   o feed enxerga) e é no-op se já automática;
 * - sem as migrações 011/012, a escrita falha fechada com 503: nunca
 *   gravar categoria sem marcador.
 */

/** Linha mínima para decidir a correção, lida do banco. */
export type TransacaoCorrecaoManual = Pick<
  Transaction,
  'id' | 'descricao' | 'origem' | 'tipo' | 'categoria'
  | 'categoria_manual' | 'categoria_manual_em'
  | 'categoria_manual_desfeita_em' | 'categoria_manual_fonte'
  | 'excluida_em'
>;

/** Persistência da correção (implementada por FinanceRepository). */
export interface CategoriaManualStore {
  transacaoParaCorrecaoManual(id: string): Promise<TransacaoCorrecaoManual | null>;
  gravarCorrecaoManual(
    id: string,
    valores: {
      categoria: Category;
      categoria_manual_em: string;
      categoria_manual_fonte: CategoriaManualFonte;
    }
  ): Promise<CategoriaManualEstado>;
  gravarDesfazerCategoriaManual(
    id: string,
    valores: {
      categoria_manual_desfeita_em: string;
      categoria_manual_fonte: CategoriaManualFonte;
    }
  ): Promise<CategoriaManualEstado>;
}

/** Erro de negócio da correção, já no envelope da API. */
export class CorrecaoManualError extends Error {
  constructor(
    readonly status: number,
    readonly codigo: string,
    mensagem: string
  ) {
    super(mensagem);
  }
}

/**
 * Coluna/função ausente = migração 011/012 ainda não rodou. O
 * PostgREST devolve 42703 (undefined_column) ou PGRST204 (coluna não
 * encontrada no cache de schema) nesses casos.
 */
export function migracaoCategoriaManualAusente(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const codigo = (error as { code?: unknown }).code;
  return codigo === '42703' || codigo === 'PGRST204';
}

function erroMigracaoPendente(): CorrecaoManualError {
  return new CorrecaoManualError(
    503,
    'temporarily_unavailable',
    'Correção manual de categoria indisponível; verifique as migrações 011/012 no Supabase.'
  );
}

export class CategoriaManualService {
  constructor(
    private readonly store: CategoriaManualStore,
    private readonly agora: () => Date = () => new Date()
  ) {}

  async corrigir(
    id: string,
    categoria: Category,
    fonte: CategoriaManualFonte
  ): Promise<CategoriaManualEstado> {
    const transacao = await this.buscar(id);
    if (transacao.excluida_em) {
      throw new CorrecaoManualError(
        409, 'conflict',
        'Transação excluída não aceita correção de categoria.'
      );
    }
    if (isCardBillPayment(transacao)) {
      throw new CorrecaoManualError(
        409, 'conflict',
        'Pagamento de fatura é sempre Excluir e não aceita correção manual.'
      );
    }
    // Idempotência: mesma categoria já protegida é no-op, sem renovar
    // o timestamp nem trocar a fonte — retry não gera evento no feed.
    if (transacao.categoria_manual && transacao.categoria === categoria) {
      return estado(transacao);
    }
    try {
      return await this.store.gravarCorrecaoManual(id, {
        categoria,
        categoria_manual_em: this.agora().toISOString(),
        categoria_manual_fonte: fonte
      });
    } catch (error) {
      if (migracaoCategoriaManualAusente(error)) throw erroMigracaoPendente();
      if (linhaSumiu(error)) throw erroNaoEncontrada();
      throw error;
    }
  }

  async desfazer(
    id: string,
    fonte: CategoriaManualFonte
  ): Promise<CategoriaManualEstado> {
    const transacao = await this.buscar(id);
    if (transacao.excluida_em) {
      throw new CorrecaoManualError(
        409, 'conflict',
        'Transação excluída não aceita correção de categoria.'
      );
    }
    // Já automática: no-op, sem gravar evento de desfazer à toa.
    if (!transacao.categoria_manual) return estado(transacao);
    try {
      return await this.store.gravarDesfazerCategoriaManual(id, {
        categoria_manual_desfeita_em: this.agora().toISOString(),
        categoria_manual_fonte: fonte
      });
    } catch (error) {
      if (migracaoCategoriaManualAusente(error)) throw erroMigracaoPendente();
      if (linhaSumiu(error)) throw erroNaoEncontrada();
      throw error;
    }
  }

  private async buscar(id: string): Promise<TransacaoCorrecaoManual> {
    let transacao: TransacaoCorrecaoManual | null;
    try {
      transacao = await this.store.transacaoParaCorrecaoManual(id);
    } catch (error) {
      if (migracaoCategoriaManualAusente(error)) throw erroMigracaoPendente();
      throw error;
    }
    if (!transacao) throw erroNaoEncontrada();
    return transacao;
  }
}

function estado(transacao: TransacaoCorrecaoManual): CategoriaManualEstado {
  return {
    id: transacao.id,
    categoria: transacao.categoria,
    categoria_manual: transacao.categoria_manual ?? false,
    categoria_manual_em: transacao.categoria_manual_em ?? null
  };
}

function erroNaoEncontrada(): CorrecaoManualError {
  return new CorrecaoManualError(404, 'not_found', 'Transação não encontrada.');
}

/** Linha apagada entre a leitura e a escrita (update sem retorno). */
function linhaSumiu(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { code?: unknown }).code === 'PGRST116';
}
