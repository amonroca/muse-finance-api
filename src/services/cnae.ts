import { z } from 'zod';
import { Category } from '../types/domain';

/**
 * Mapa CNAE -> categoria sugerida (issue #9, camada 2).
 *
 * A chave é um prefixo do CNAE fiscal de 7 dígitos (com zero à esquerda);
 * vence o prefixo mais longo. É um mapa inicial e conservador: CNAEs
 * ambíguos (financeiro, imobiliário, TI, serviços pessoais) ficam de fora
 * de propósito e caem na fila de revisão, em vez de gerar sugestão errada.
 * Para estender, adicione prefixos aqui — o cache guarda a sugestão feita
 * na época da consulta, e a confirmação manual sempre prevalece.
 */
const cnaeCategoryPrefixes: Array<[string, Category]> = [
  // Alimentação: supermercados, varejo e atacado alimentício.
  ['4711', 'Mercado'], ['4712', 'Mercado'], ['472', 'Mercado'], ['463', 'Mercado'],
  // Combustível e veículos.
  ['4731', 'Combustível'], ['4732', 'Transporte'],
  ['451', 'Transporte'], ['452', 'Transporte'], ['453', 'Transporte'], ['454', 'Transporte'],
  ['49', 'Transporte'],
  // Farmácia (só 4771; cosméticos 4772 caem no varejo geral).
  ['4771', 'Farmácia'],
  // Alimentação fora de casa.
  ['561', 'Restaurante'], ['562', 'Restaurante'],
  // Educação e saúde.
  ['85', 'Educação'], ['86', 'Saúde'], ['87', 'Saúde'], ['88', 'Saúde'],
  // Utilidades e telecom.
  ['352', 'Gás'], ['351', 'Casa'], ['36', 'Casa'], ['37', 'Casa'], ['38', 'Casa'], ['39', 'Casa'],
  ['61', 'Telefone'],
  // Lazer: hospedagem, viagens, artes, esporte e recreação.
  ['55', 'Lazer'], ['79', 'Lazer'],
  ['90', 'Lazer'], ['91', 'Lazer'], ['92', 'Lazer'], ['93', 'Lazer'],
  // Casa: construção e reparação.
  ['41', 'Casa'], ['42', 'Casa'], ['43', 'Casa'], ['95', 'Casa'],
  // Varejo e atacado restantes.
  ['47', 'Compras'], ['46', 'Compras']
];

/** Categoria sugerida para um CNAE fiscal, ou null se não houver mapa. */
export function categoryForCnae(cnaeFiscal: number | null | undefined): Category | null {
  if (!cnaeFiscal || !Number.isFinite(cnaeFiscal)) return null;
  const code = String(Math.trunc(cnaeFiscal)).padStart(7, '0');
  let best: [string, Category] | null = null;
  for (const entry of cnaeCategoryPrefixes) {
    if (code.startsWith(entry[0]) && (!best || entry[0].length > best[0].length)) best = entry;
  }
  return best?.[1] ?? null;
}

export interface CnpjInfo {
  razaoSocial: string | null;
  nomeFantasia: string | null;
  cnaeFiscal: number | null;
  cnaeDescricao: string | null;
}

/**
 * Consulta de CNPJ atrás de interface para os testes usarem mock.
 * Retorna null quando o CNPJ não existe (404); lança em falha
 * transitória (rede, 5xx, timeout) para o chamador não cachear o erro.
 */
export interface CnpjLookup {
  lookup(cnpj: string): Promise<CnpjInfo | null>;
}

const brasilApiSchema = z.object({
  razao_social: z.string().nullish(),
  nome_fantasia: z.string().nullish(),
  cnae_fiscal: z.number().nullish(),
  cnae_fiscal_descricao: z.string().nullish()
}).passthrough();

/**
 * BrasilAPI: espelho gratuito dos dados abertos da Receita Federal,
 * sem chave. https://brasilapi.com.br/api/cnpj/v1/{cnpj}
 */
export class BrasilApiClient implements CnpjLookup {
  constructor(private readonly timeoutMs = 5000) {}

  async lookup(cnpj: string): Promise<CnpjInfo | null> {
    const response = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`BrasilAPI request failed (${response.status})`);
    const payload = brasilApiSchema.parse(await response.json());
    return {
      razaoSocial: payload.razao_social?.trim() || null,
      nomeFantasia: payload.nome_fantasia?.trim() || null,
      cnaeFiscal: payload.cnae_fiscal ?? null,
      cnaeDescricao: payload.cnae_fiscal_descricao?.trim() || null
    };
  }
}
