import Decimal from 'decimal.js';
import { z } from 'zod';
import { categorize } from '../services/categorization';
import { PaymentMethod, Rule, Transaction } from '../types/domain';

// balance/updatedAt alimentam GET /contas/saldos; número de conta,
// agência e documentos nunca são lidos aqui (passthrough só ignora).
export const accountSchema = z.object({
  id: z.string().min(1), type: z.string(), subtype: z.string().nullish(),
  currencyCode: z.string().optional(),
  balance: z.union([z.number(), z.string()]).nullish(),
  updatedAt: z.string().nullish()
}).passthrough();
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

/** Centavos inteiros com sinal (saldo pode ser negativo, ex.: cheque especial). */
export function toCentsSigned(amount: string | number): number {
  const cents = new Decimal(amount).mul(100);
  if (!cents.isFinite() || !cents.isInteger() || cents.abs().gt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid balance amount');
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

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export interface FormaEstabelecimento {
  forma_pagamento: PaymentMethod;
  estabelecimento: string | null;
  /** Só merchant.name: é o que a categorização enxerga (issue #10). */
  merchantName: string | null;
}

/**
 * Deriva forma_pagamento e estabelecimento do payload bruto da Pluggy
 * (issue #10). Função pura e única fonte da regra: o sync
 * (mapTransaction) e a reclassificação histórica da fase 3
 * (scripts/reclassify-history.ts --forma-estabelecimento) usam esta
 * mesma derivação, sem lógica duplicada.
 *
 * Forma: match exato ou prefixo controlado de operationType/
 * paymentMethod — substring solta classificava CASHBACK como dinheiro.
 * Compras de cartão de crédito são `cartao` pela origem, como sempre.
 * Os valores detalhados (boleto/ted/tarifa/saque/convenio) só valem
 * para débito em conta; crédito mantém o comportamento anterior
 * (pix/dinheiro ou fallback `debito`), sem valor novo inventado.
 * PAGAMENTO, OUTROS, OPERACAO_CREDITO e o resto caem no fallback
 * `debito`.
 *
 * Estabelecimento: merchant.name primeiro; sem ele, em débito, o nome
 * do recebedor (Pix/boleto/TED/convênio), com trim e teto de tamanho.
 * Em crédito o recebedor é o próprio usuário, então fica nulo. Só o
 * nome é lido, nunca documento.
 */
export function deriveFormaEstabelecimento(
  rawPayload: unknown,
  origem: Transaction['origem'],
  tipo: Transaction['tipo']
): FormaEstabelecimento {
  const raw = asRecord(rawPayload);
  const paymentData = asRecord(raw.paymentData);
  const merchantName = asString(asRecord(raw.merchant).name).trim() || null;
  const receiverName = tipo === 'debito'
    ? asString(asRecord(paymentData.receiver).name).trim().slice(0, RECEIVER_NAME_MAX_LENGTH) || null
    : null;
  const estabelecimento = merchantName ?? receiverName;

  if (origem === 'cartao_credito') {
    return { forma_pagamento: 'cartao', estabelecimento, merchantName };
  }
  const operation = asString(raw.operationType).trim().toUpperCase();
  const method = asString(paymentData.paymentMethod).trim().toUpperCase();
  let forma_pagamento: PaymentMethod = 'debito';
  if (operation === 'PIX' || method === 'PIX') forma_pagamento = 'pix';
  else if (operation === 'CASH' || method === 'CASH') forma_pagamento = 'dinheiro';
  else if (tipo === 'debito') {
    if (operation === 'BOLETO' || method === 'BOLETO') forma_pagamento = 'boleto';
    else if (operation === 'TED' || operation === 'DOC' || method === 'TED' || method === 'DOC') forma_pagamento = 'ted';
    else if (operation === 'CONVENIO_ARRECADACAO') forma_pagamento = 'convenio';
    else if (operation === 'SAQUE') forma_pagamento = 'saque';
    else if (operation === 'TARIFA' || operation.startsWith('TARIFA_')) forma_pagamento = 'tarifa';
  }
  return { forma_pagamento, estabelecimento, merchantName };
}

export function mapTransaction(raw: PluggyTransaction, account: Account, itemId: string, rules: Rule[], rawPayload: unknown = raw): Transaction {
  if (raw.currencyCode !== 'BRL') throw new Error(`Unsupported transaction currency: ${raw.currencyCode}`);
  if (raw.accountId !== account.id) throw new Error('Transaction account mismatch');
  const origin: Transaction['origem'] = account.type === 'CREDIT' ? 'cartao_credito' : 'conta_corrente';
  const tipo: Transaction['tipo'] = raw.type === 'DEBIT' ? 'debito' : 'credito';
  const installment = raw.creditCardMetadata?.installmentNumber;
  const total = raw.creditCardMetadata?.totalInstallments;
  const validInstallments = origin === 'cartao_credito' && installment && total && installment > 0 && total > 1 && installment <= total;
  const { forma_pagamento, estabelecimento, merchantName } =
    deriveFormaEstabelecimento(raw, origin, tipo);
  const base = {
    id: `pluggy-tx-${raw.id}`, external_id: raw.id, item_id: itemId, account_id: account.id,
    data_hora: raw.date, descricao: raw.description, estabelecimento,
    valor_centavos: toCents(raw.amount), origem: origin,
    forma_pagamento,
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