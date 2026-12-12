import {
  CategorizationLayer, Category, Rule, Transaction
} from '../types/domain';
import { LayeredCategorizer } from './layered-categorization';

/**
 * Modo padrão do script de reclassificação: recategoriza o histórico
 * pelas camadas da issue #9 a partir do raw_payload já salvo.
 *
 * Guardas da issue #17 (fase 1):
 * - linha com correção manual (categoria_manual) é pulada e contada,
 *   nunca recategorizada — e o update do repositório repete a guarda
 *   no banco, para corrida com o script não sobrescrever manual;
 * - linha excluída (tombstone, issue #11) é pulada e contada;
 * - linha sem raw_payload (expurgado pela retenção de 90 dias) é
 *   pulada e contada, nunca recalculada só pela descrição;
 * - paginação por cursor (data_hora, id), como o modo
 *   --forma-estabelecimento: sync concorrente não faz pular/repetir.
 *
 * Dry-run somente leitura é responsabilidade de quem monta o
 * categorizador: sem --apply, o script cria o LayeredCategorizer com
 * persistSuggestions: false (ou --aquecer-cache-cnae explícito), para
 * o dry-run não gravar memória nem cache de CNAE.
 */

export type CategoriasRow = Transaction;

export interface CategoriasCursor {
  data_hora: string;
  id: string;
}

export interface CategoriasStore {
  transactionsCategoriasPageAfter(
    cursor: CategoriasCursor | null,
    limit: number
  ): Promise<CategoriasRow[]>;
  updateCategory(id: string, categoria: Category): Promise<void>;
}

export interface RelatorioCategorias {
  analisadas: number;
  manuaisPuladas: number;
  excluidasPuladas: number;
  semPayload: number;
  /** Linhas cuja categoria mudaria (ou mudou, com apply). */
  mudancas: number;
  porCamada: Map<CategorizationLayer, number>;
  /** Transições, chave "de -> para (camada)". */
  transicoes: Map<string, number>;
}

function temPayload(rawPayload: unknown): boolean {
  return rawPayload !== null
    && typeof rawPayload === 'object'
    && !Array.isArray(rawPayload)
    && Object.keys(rawPayload).length > 0;
}

export async function reclassifyCategorias(
  store: CategoriasStore,
  layered: LayeredCategorizer,
  rules: Rule[],
  opcoes: { apply: boolean; pageSize?: number }
): Promise<RelatorioCategorias> {
  const pageSize = opcoes.pageSize ?? 500;
  const relatorio: RelatorioCategorias = {
    analisadas: 0,
    manuaisPuladas: 0,
    excluidasPuladas: 0,
    semPayload: 0,
    mudancas: 0,
    porCamada: new Map(),
    transicoes: new Map()
  };
  const contar = (mapa: Map<string, number>, chave: string): void => {
    mapa.set(chave, (mapa.get(chave) ?? 0) + 1);
  };

  await layered.prepare();
  let cursor: CategoriasCursor | null = null;
  for (;;) {
    const page = await store.transactionsCategoriasPageAfter(cursor, pageSize);
    if (page.length === 0) break;
    for (const transaction of page) {
      relatorio.analisadas++;
      if (transaction.categoria_manual) {
        relatorio.manuaisPuladas++;
        continue;
      }
      if (transaction.excluida_em) {
        relatorio.excluidasPuladas++;
        continue;
      }
      if (!temPayload(transaction.raw_payload)) {
        relatorio.semPayload++;
        continue;
      }
      const raw = transaction.raw_payload as {
        subcategory?: string | null;
        category?: string | null;
        merchant?: { category?: string | null } | null;
      };
      const result = await layered.categorize(
        transaction, transaction.raw_payload, rules,
        [raw.subcategory, raw.category, raw.merchant?.category]
      );
      contar(
        relatorio.porCamada as Map<string, number>, result.camada
      );
      if (result.categoria !== transaction.categoria) {
        relatorio.mudancas++;
        contar(
          relatorio.transicoes,
          `${transaction.categoria} -> ${result.categoria} (${result.camada})`
        );
        if (opcoes.apply) {
          await store.updateCategory(transaction.id, result.categoria);
        }
      }
    }
    const ultima = page[page.length - 1];
    if (!ultima || page.length < pageSize) break;
    cursor = { data_hora: ultima.data_hora, id: ultima.id };
  }
  return relatorio;
}

export function formatRelatorioCategorias(
  relatorio: RelatorioCategorias,
  apply: boolean
): string {
  const linhas: string[] = [
    apply
      ? 'APLICADO (categorias recalculadas; correções manuais protegidas)'
      : 'DRY-RUN (nada gravado; use --apply para gravar)',
    `Transações analisadas: ${relatorio.analisadas}`,
    `Correções manuais puladas (protegidas): ${relatorio.manuaisPuladas}`,
    `Excluídas puladas (tombstone): ${relatorio.excluidasPuladas}`,
    `Sem raw_payload (puladas, nada recalculado): ${relatorio.semPayload}`,
    'Decididas por camada:'
  ];
  const camadas = [...relatorio.porCamada.entries()].sort((a, b) => b[1] - a[1]);
  if (camadas.length === 0) linhas.push('  (nenhuma)');
  for (const [camada, total] of camadas) linhas.push(`  ${camada}: ${total}`);
  linhas.push(`Categorias que ${apply ? 'mudaram' : 'mudariam'}: ${relatorio.mudancas}`);
  const transicoes = [...relatorio.transicoes.entries()].sort((a, b) => b[1] - a[1]);
  for (const [transicao, total] of transicoes) linhas.push(`  ${transicao}: ${total}`);
  return linhas.join('\n');
}
