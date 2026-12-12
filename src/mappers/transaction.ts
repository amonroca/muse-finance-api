import Decimal from 'decimal.js';
import { z } from 'zod';
import { categorize } from '../services/categorization';
import { PaymentMethod, Rule, Transaction } from '../types/domain';

export const accountSchema = z.object({ id: z.string().min(1), type: z.string(), subtype: z.string().nullish(), currencyCode: z.string().optional() }).passthrough();
export const pluggyTransactionSchema = z.object({
  id: z.string().min(1), accountId: z.string().min(1), date: z.string().datetime({ offset: true }),
  description: z.string().min(1), amount: z.union([z.number(), z.string()]), currencyCode: z.string(),
  type: z.enum(['DEBIT', 'CREDIT']), category: z.string().nullish(), subcategory: z.string().nullish(), categoryId: z.string().nullish(), operationType: z.string().nullish(),
  merchant: z.object({ name: z.string().nullish(), category: z.string().nullish() }).nullish(),
  // receiver só com name: o documento do recebedor nunca é lido aqui
  // (a categorização em camadas o extrai do payload bruto, issue #9).
  paymentData: z.object({
    paymentMethod: z.string().nullish(),
    receiver: z.object({ name: z.string().nullish() }).nullish()
  }).passthrough().nullish(),
  creditCardMetadata: z.object({ installmentNumber: z.number().int().nullish(), totalInstallments: z.number().int().nullish() }).passthrough().nullish()
}).passthrough();
export type Account = z.infer<typeof accountSchema>;
export type PluggyTransaction = z.infer<typeof pluggyTransactionSchema>;

export function toCents(amount: string | number): number {
  const cents = new Decimal(amount).abs().mul(100);
  if (!cents.isFinite() || !cents.isInteger() || cents.gt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid BRL amount');
  return cents.toNumber();
}

export function saoPauloTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('Invalid transaction date');
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? '';
  const offset = get('timeZoneName').replace('GMT', '').replace('\u2212', '-') || '+00:00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}.${String(date.getUTCMilliseconds()).padStart(3, '0')}${offset}`;
}

/** Teto do nome do recebedor gravado em `estabelecimento` (issue #10). */
const RECEIVER_NAME_MAX_LENGTH = 120;

/**
 * Forma de pagamento a partir de operationType/paymentMethod da Pluggy
 * (issue #10), sempre com match exato ou prefixo controlado — substring
 * solta classificava CASHBACK como dinheiro. Compras de cartão de
 * crédito são `cartao` pela origem, como sempre. Os valores detalhados
 * (boleto/ted/tarifa/saque/convenio) só valem para débito em conta;
 * crédito mantém o comportamento anterior (pix/dinheiro ou fallback
 * `debito`), sem valor novo inventado. PAGAMENTO, OUTROS,
 * OPERACAO_CREDITO e o resto caem no fallback `debito`.
 */
function paymentMethod(raw: PluggyTransaction, origin: Transaction['origem'], tipo: Transaction['tipo']): PaymentMethod {
  if (origin === 'cartao_credito') return 'cartao';
  const operation = (raw.operationType ?? '').trim().toUpperCase();
  const method = (raw.paymentData?.paymentMethod ?? '').trim().toUpperCase();
  if (operation === 'PIX' || method === 'PIX') return 'pix';
  if (operation === 'CASH' || method === 'CASH') return 'dinheiro';
  if (tipo !== 'debito') return 'debito';
  if (operation === 'BOLETO' || method === 'BOLETO') return 'boleto';
  if (operation === 'TED' || operation === 'DOC' || method === 'TED' || method === 'DOC') return 'ted';
  if (operation === 'CONVENIO_ARRECADACAO') return 'convenio';
  if (operation === 'SAQUE') return 'saque';
  if (operation === 'TARIFA' || operation.startsWith('TARIFA_')) return 'tarifa';
  return 'debito';
}

export function mapTransaction(raw: PluggyTransaction, account: Account, itemId: string, rules: Rule[], rawPayload: unknown = raw): Transaction {
  if (raw.currencyCode !== 'BRL') throw new Error(`Unsupported transaction currency: ${raw.currencyCode}`);
  if (raw.accountId !== account.id) throw new Error('Transaction account mismatch');
  const origin: Transaction['origem'] = account.type === 'CREDIT' ? 'cartao_credito' : 'conta_corrente';
  const tipo: Transaction['tipo'] = raw.type === 'DEBIT' ? 'debito' : 'credito';
  const installment = raw.creditCardMetadata?.installmentNumber;
  const total = raw.creditCardMetadata?.totalInstallments;
  const validInstallments = origin === 'cartao_credito' && installment && total && installment > 0 && total > 1 && installment <= total;
  // Estabelecimento (issue #10): merchant.name primeiro; sem ele, em
  // débito, o nome do recebedor (Pix/boleto/TED/convênio). Em crédito o
  // recebedor é o próprio usuário, então fica nulo. Só nome, nunca
  // documento.
  const merchantName = raw.merchant?.name?.trim() || null;
  const receiverName = tipo === 'debito'
    ? raw.paymentData?.receiver?.name?.trim().slice(0, RECEIVER_NAME_MAX_LENGTH) || null
    : null;
  const base = {
    id: `pluggy-tx-${raw.id}`, external_id: raw.id, item_id: itemId, account_id: account.id,
    data_hora: raw.date, descricao: raw.description, estabelecimento: merchantName ?? receiverName,
    valor_centavos: toCents(raw.amount), origem: origin,
    forma_pagamento: paymentMethod(raw, origin, tipo),
    tipo,
    parcela_atual: validInstallments ? installment : null, parcela_total: validInstallments ? total : null,
    raw_payload: rawPayload
  };
  // A categorização continua enxergando só merchant.name, como antes da
  // issue #10: preencher estabelecimento com o recebedor é exibição e
  // não pode mudar categoria nem memória por estabelecimento.
  return {
    ...base,
    categoria: categorize(
      { ...base, estabelecimento: merchantName }, rules,
      [raw.subcategory, raw.category, raw.merchant?.category]
    )
  };
}