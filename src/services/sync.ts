import { isDeepStrictEqual } from 'node:util';
import { mapTransaction, pluggyTransactionSchema } from '../mappers/transaction';
import { FinanceRepository } from '../repositories/finance';
import { Transaction } from '../types/domain';
import { ContaIgnorada, PluggyClient } from './pluggy';
import { ExchangeRateService } from './exchange-rate';
import { BrasilApiClient } from './cnae';
import { LayeredCategorizer } from './layered-categorization';
import { isCardBillPayment } from './categorization';

/**
 * Janelas de sincronização (issue #4): o webhook processa dentro do request
 * (a Pluggy espera ~10s), então sincroniza só o passado recente; a
 * reconciliação horária usa uma janela mais ampla como rede de segurança.
 * Sync manual e item/created continuam completos (backfill/válvula de escape).
 */
export const JANELA_WEBHOOK_DIAS = 45;
export const JANELA_RECONCILIACAO_DIAS = 90;

/** Data inicial (YYYY-MM-DD, UTC) de uma janela de `dias` terminando em `agora`. */
export function dataInicialJanela(dias: number, agora: Date = new Date()): string {
  const data = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate()));
  data.setUTCDate(data.getUTCDate() - dias);
  return data.toISOString().slice(0, 10);
}

export interface SyncMetrics {
  inseridas: number;
  atualizadas: number;
  ignoradas: number;
  duplicadas: number;
}

function sameTransaction(left: Transaction, right: Transaction): boolean {
  return (Object.keys(left) as (keyof Transaction)[]).every((key) =>
    key === 'data_hora'
      ? new Date(left.data_hora).getTime() === new Date(right.data_hora).getTime()
      : isDeepStrictEqual(left[key], right[key]));
}

export class SyncService {
  private warnedRestore = false;
  constructor(
    private readonly pluggy: PluggyClient,
    private readonly repository: FinanceRepository,
    private readonly exchangeRate = new ExchangeRateService(),
    private readonly layered = new LayeredCategorizer(repository, new BrasilApiClient())
  ) {}
  /**
   * Reaparição (issue #11): transação que voltou a existir na Pluggy perde
   * o tombstone e ganha restaurada_em, em update separado do upsert
   * principal (que não inclui as colunas novas). Tolerante a erro: sem a
   * migração 009 o sync normal não quebra, só avisa uma vez por instância.
   */
  private async restaurarReaparecidas(transactions: Transaction[]): Promise<void> {
    if (transactions.length === 0) return;
    try {
      await this.repository.restoreTransactions(
        [...new Set(transactions.map((transaction) => transaction.id))],
        new Date().toISOString()
      );
    } catch (error) {
      if (!this.warnedRestore) {
        this.warnedRestore = true;
        console.warn(
          'Restauração de transações excluídas indisponível (migração 009 aplicada?); seguindo o sync:',
          error instanceof Error ? error.message : 'erro desconhecido'
        );
      }
    }
  }
  async syncItem(itemId: string, dateFrom?: string, metrics?: SyncMetrics, contasIgnoradas?: ContaIgnorada[]): Promise<number> {
    await this.pluggy.assertItem(itemId);
    const [accounts, rules] = await Promise.all([this.pluggy.accounts(itemId, (conta) => contasIgnoradas?.push(conta)), this.repository.rules()]);
    await this.layered.prepare();
    let total = 0;
    for (const account of accounts) {
      for await (const page of this.pluggy.transactions(account.id, dateFrom)) {
        const transactions = [];
        for (const raw of page) {
          const parsed = pluggyTransactionSchema.safeParse(raw);
          if (!parsed.success) {
            if (metrics) metrics.ignoradas++;
            const transactionId = typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string' ? raw.id : 'unknown';
            console.warn('Skipping invalid Pluggy transaction', { transactionId, reason: parsed.error.message });
            continue;
          }
          try {
            const transaction = parsed.data;
            const normalized = transaction.currencyCode === 'USD'
              ? { ...transaction, amount: await this.exchangeRate.usdToBrl(transaction.amount, transaction.date), currencyCode: 'BRL' }
              : transaction;
            const mapped = mapTransaction(normalized, account, itemId, rules, raw);
            const layered = await this.layered.categorize(
              mapped, raw, rules, [transaction.subcategory, transaction.category, transaction.merchant?.category]
            );
            mapped.categoria = layered.categoria;
            transactions.push(mapped);
          } catch (error) {
            if (metrics) metrics.ignoradas++;
            console.warn('Skipping invalid Pluggy transaction', {
              transactionId: parsed.data.id,
              reason: error instanceof Error ? error.message : String(error)
            });
          }
        }
        if (metrics) {
          const unique = new Map<string, Transaction>();
          for (const transaction of transactions) {
            if (unique.has(transaction.id)) metrics.duplicadas++;
            unique.set(transaction.id, transaction);
          }
          const existing = new Map((await this.repository.transactionsByIds([...unique.keys()])).map((transaction) => [transaction.id, transaction]));
          let inseridas = 0;
          let atualizadas = 0;
          let duplicadas = 0;
          for (const transaction of unique.values()) {
            const previous = existing.get(transaction.id);
            if (!previous) inseridas++;
            // Issue #17: categoria manual é preservada no upsert, então
            // divergir dela não é atualização — sem isso, toda sync
            // contaria a linha protegida como atualizada para sempre.
            // Exceção (fase 2a): fatura fica acima do manual e o
            // upsert grava Excluir limpando o marcador — isso é
            // atualização de verdade.
            else if (sameTransaction(
              previous.categoria_manual && !isCardBillPayment(transaction)
                ? { ...transaction, categoria: previous.categoria }
                : transaction,
              previous
            )) duplicadas++;
            else atualizadas++;
          }
          await this.repository.upsert([...unique.values()]);
          await this.restaurarReaparecidas([...unique.values()]);
          metrics.inseridas += inseridas;
          metrics.atualizadas += atualizadas;
          metrics.duplicadas += duplicadas;
        } else {
          await this.repository.upsert(transactions);
          await this.restaurarReaparecidas(transactions);
        }
        total += transactions.length;
      }
    }
    return total;
  }
}