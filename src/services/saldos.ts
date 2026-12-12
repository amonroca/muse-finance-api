import { Account, toCentsSigned } from '../mappers/transaction';
import { PluggyClient } from './pluggy';

/**
 * Saldos das contas dos itens configurados (GET /contas/saldos).
 *
 * Os itens são proxy do Meu Pluggy: o saldo reflete a última
 * atualização do portal (a cada 24 horas ou sync manual), não o
 * saldo em tempo real do banco. `atualizado_em` (updatedAt da conta
 * na Pluggy, quando presente) indica esse frescor.
 *
 * Só expõe o necessário: id opaco da conta, tipo/subtipo, moeda,
 * saldo em centavos com sinal e atualizado_em. Número de conta,
 * agência e documentos nunca são lidos nem retornados.
 */
export interface ContaSaldo {
  conta_id: string;
  tipo: string;
  subtipo: string | null;
  moeda: string;
  saldo_centavos: number | null;
  atualizado_em: string | null;
}

export interface ItemSaldos {
  item_id: string;
  contas?: ContaSaldo[];
  erro?: { codigo: string; mensagem: string };
}

export interface SaldosResposta {
  consultado_em: string;
  itens: ItemSaldos[];
  /** Soma só das contas-correntes em BRL com saldo conhecido. */
  total_contas_correntes_brl_centavos: number;
}

type PluggyContas = Pick<PluggyClient, 'accounts'>;

function mapearConta(account: Account): ContaSaldo {
  let saldo: number | null = null;
  if (account.balance != null) {
    try { saldo = toCentsSigned(account.balance); } catch { saldo = null; }
  }
  return {
    conta_id: account.id,
    tipo: account.type,
    subtipo: account.subtype ?? null,
    moeda: account.currencyCode ?? 'BRL',
    saldo_centavos: saldo,
    atualizado_em: account.updatedAt ?? null
  };
}

export class SaldosService {
  constructor(
    private readonly pluggy: PluggyContas,
    private readonly agora: () => Date = () => new Date()
  ) {}

  /**
   * Consulta as contas de cada item; falha em um item não derruba os
   * outros — o item volta com `erro` estruturado, sem dado sensível
   * (mensagem genérica; detalhe só no log do servidor).
   */
  async saldos(itemIds: string[]): Promise<SaldosResposta> {
    const itens: ItemSaldos[] = [];
    let total = 0;
    for (const itemId of itemIds) {
      try {
        const contas = (await this.pluggy.accounts(itemId)).map(mapearConta);
        for (const conta of contas) {
          if (conta.tipo === 'BANK' && conta.subtipo === 'CHECKING_ACCOUNT'
            && conta.moeda === 'BRL' && conta.saldo_centavos != null) {
            total += conta.saldo_centavos;
          }
        }
        itens.push({ item_id: itemId, contas });
      } catch (error) {
        console.error('Falha ao consultar saldos de um item', error instanceof Error ? error.message : 'erro desconhecido');
        itens.push({
          item_id: itemId,
          erro: { codigo: 'pluggy_unavailable', mensagem: 'Não foi possível consultar as contas deste item na Pluggy' }
        });
      }
    }
    return {
      consultado_em: this.agora().toISOString(),
      itens,
      total_contas_correntes_brl_centavos: total
    };
  }
}
