import Decimal from 'decimal.js';
import { z } from 'zod';
import { categorize } from '../services/categorization';
import { Rule, Transaction } from '../types/domain';

export const accountSchema = z.object({ id: z.string().min(1), type: z.enum(['BANK', 'CREDIT']), subtype: z.string().optional(), currencyCode: z.string().optional() }).passthrough();
export const pluggyTransactionSchema = z.object({
  id: z.string().min(1), accountId: z.string().min(1), date: z.string().datetime({ offset: true }),
  description: z.string().min(1), amount: z.union([z.number(), z.string()]), currencyCode: z.string(),
  type: z.enum(['DEBIT', 'CREDIT']), category: z.string().nullish(), subcategory: z.string().nullish(), categoryId: z.string().nullish(), operationType: z.string().nullish(),
  merchant: z.object({ name: z.string().nullish(), category: z.string().nullish() }).nullish(),
  paymentData: z.object({ paymentMethod: z.string().nullish() }).passthrough().nullish(),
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

export function mapTransaction(raw: PluggyTransaction, account: Account, itemId: string, rules: Rule[], rawPayload: unknown = raw): Transaction {
  if (raw.currencyCode !== 'BRL') throw new Error(`Unsupported transaction currency: ${raw.currencyCode}`);
  if (raw.accountId !== account.id) throw new Error('Transaction account mismatch');
  const origin: Transaction['origem'] = account.type === 'CREDIT' ? 'cartao_credito' : 'conta_corrente';
  const method = `${raw.operationType ?? ''} ${raw.paymentData?.paymentMethod ?? ''}`.toUpperCase();
  const installment = raw.creditCardMetadata?.installmentNumber;
  const total = raw.creditCardMetadata?.totalInstallments;
  const validInstallments = origin === 'cartao_credito' && installment && total && installment > 0 && total > 1 && installment <= total;
  const base = {
    id: `pluggy-tx-${raw.id}`, external_id: raw.id, item_id: itemId, account_id: account.id,
    data_hora: raw.date, descricao: raw.description, estabelecimento: raw.merchant?.name?.trim() || null,
    valor_centavos: toCents(raw.amount), origem: origin,
    forma_pagamento: origin === 'cartao_credito' ? 'cartao' as const : method.includes('PIX') ? 'pix' as const : method.includes('CASH') ? 'dinheiro' as const : 'debito' as const,
    tipo: raw.type === 'DEBIT' ? 'debito' as const : 'credito' as const,
    parcela_atual: validInstallments ? installment : null, parcela_total: validInstallments ? total : null,
    raw_payload: rawPayload
  };
  return { ...base, categoria: categorize(base, rules, [raw.subcategory, raw.category, raw.merchant?.category]) };
}