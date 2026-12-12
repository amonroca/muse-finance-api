import { DocumentKind } from '../types/domain';

/**
 * Extração da contraparte a partir do payload bruto da Pluggy (issue #9).
 *
 * Cobertura medida no Supabase em 2026-12-11 (1.798 transações):
 * - `paymentData.receiver.documentNumber` existe em 587 registros e cobre
 *   bem Pix/boleto (343 de 446 débitos), mas quase nada das compras de
 *   cartão/débito (40 de ~1.047).
 * - `merchant.cnpj` não existe em nenhum registro deste conector; é lido
 *   mesmo assim para o caso de a Pluggy passar a enviá-lo.
 * - Para compras, a chave estável é `merchant.name` normalizado.
 */
export interface Counterparty {
  /** CPF/CNPJ do recebedor, só dígitos e com dígito verificador válido. */
  document: string | null;
  documentKind: DocumentKind | null;
  /** Nome do recebedor ou do estabelecimento, como veio no payload. */
  displayName: string | null;
  /** merchant.name como veio no payload (sem o recebedor, issue #10). */
  merchantName: string | null;
  /** merchant.name normalizado (chave da memória por estabelecimento). */
  merchantKey: string | null;
}

const onlyDigits = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\D/g, '') : '';

function cpfChecksumValid(digits: string): boolean {
  if (/^(\d)\1{10}$/.test(digits)) return false;
  for (const length of [9, 10]) {
    let sum = 0;
    for (let index = 0; index < length; index++) sum += Number(digits[index]) * (length + 1 - index);
    const check = (sum * 10) % 11 % 10;
    if (check !== Number(digits[length])) return false;
  }
  return true;
}

function cnpjChecksumValid(digits: string): boolean {
  if (/^(\d)\1{13}$/.test(digits)) return false;
  for (const length of [12, 13]) {
    let sum = 0;
    let weight = length - 7;
    for (let index = 0; index < length; index++) {
      sum += Number(digits[index]) * weight;
      weight = weight === 2 ? 9 : weight - 1;
    }
    const rest = sum % 11;
    const check = rest < 2 ? 0 : 11 - rest;
    if (check !== Number(digits[length])) return false;
  }
  return true;
}

/** Normaliza um documento bruto; retorna null se não for CPF/CNPJ válido. */
export function normalizeDocument(value: unknown): { document: string; kind: DocumentKind } | null {
  const digits = onlyDigits(value);
  if (digits.length === 11 && cpfChecksumValid(digits)) return { document: digits, kind: 'cpf' };
  if (digits.length === 14 && cnpjChecksumValid(digits)) return { document: digits, kind: 'cnpj' };
  return null;
}

/**
 * Prefixos de adquirente/gateway que às vezes antecedem o nome da loja.
 * Removidos só quando sobra nome depois deles.
 */
const acquirerPrefixes = new Set([
  'EBN', 'DL', 'MP', 'PAG', 'PAGSEGURO', 'MERCADOPAGO', 'CIELO', 'REDE',
  'GETNET', 'STONE', 'VERO', 'SAFRAPAY', 'SUMUP', 'TON', 'PICPAY', 'ASAAS'
]);

/** Sufixos societários que não distinguem a loja. */
const legalSuffixes = new Set(['LTDA', 'ME', 'EPP', 'EIRELI', 'SA', 'MEI', 'EIRELLI']);

/**
 * Normaliza o nome do estabelecimento para uso como chave de memória:
 * sem acentos, maiúsculas, sem pontuação, sem prefixo de adquirente,
 * sem sufixo societário e sem código numérico de loja no fim.
 * Ex.: "Ebn *Farmácia Central Ltda 1234" -> "FARMACIA CENTRAL".
 */
export function normalizeMerchantName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tokens = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  while (tokens.length > 1 && acquirerPrefixes.has(tokens[0]!)) tokens.shift();
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1]!;
    // "S.A." vira os tokens "S" "A" depois da remoção da pontuação.
    if (tokens.length > 2 && last === 'A' && tokens[tokens.length - 2] === 'S') {
      tokens.pop();
      tokens.pop();
      continue;
    }
    if (!legalSuffixes.has(last) && !/^\d{2,}$/.test(last)) break;
    tokens.pop();
  }
  const normalized = tokens.join(' ');
  return normalized.length >= 2 ? normalized : null;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const asNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** Extrai documento e estabelecimento do payload bruto da Pluggy. */
export function extractCounterparty(rawPayload: unknown): Counterparty {
  const raw = asRecord(rawPayload);
  const paymentData = asRecord(raw?.paymentData);
  const receiver = asRecord(paymentData?.receiver);
  const merchant = asRecord(raw?.merchant);

  const document = normalizeDocument(receiver?.documentNumber)
    ?? normalizeDocument(merchant?.cnpj);
  const merchantName = asNonEmptyString(merchant?.name);
  const receiverName = asNonEmptyString(receiver?.name);

  return {
    document: document?.document ?? null,
    documentKind: document?.kind ?? null,
    displayName: receiverName ?? merchantName,
    merchantName,
    merchantKey: normalizeMerchantName(merchantName)
  };
}
