import { deriveFormaEstabelecimento } from '../mappers/transaction';
import { Origin, PaymentMethod, TransactionType } from '../types/domain';

/**
 * Fase 3 da issue #10: reclassifica forma_pagamento e estabelecimento
 * do histórico a partir do raw_payload já salvo, sem reconsultar a
 * Pluggy e sem tocar categoria.
 *
 * Invariante anti-#17: este módulo não conhece categorização (não
 * instancia categorizador nem lê regras) e o único update possível é
 * `updateFormaEstabelecimento`, cujo payload tem somente as colunas
 * forma_pagamento e estabelecimento. Recategorizar histórico é o modo
 * padrão de scripts/reclassify-history.ts, que desde a fase 1 da
 * issue #17 pula e conta linhas com correção manual protegida.
 *
 * Guardas: linha sem raw_payload (expurgado pela retenção de 90 dias)
 * é pulada e contada, nunca recalculada nem apagada; linha excluída
 * (tombstone, issue #11) é pulada e contada; estabelecimento já
 * preenchido nunca é sobrescrito — só nulo é preenchido, e derivado
 * divergente de um valor já gravado vira alerta no relatório.
 *
 * Idempotente e determinístico: a derivação é a mesma função pura do
 * sync, então rodar de novo converge e o dry-run após o --apply deve
 * reportar zero mudanças. A paginação é por cursor (data_hora, id),
 * para um sync concorrente inserindo linhas não pular nem repetir
 * registros; mesmo se ele upsertar no meio, grava os mesmos valores
 * derivados.
 */

export interface FormaEstabelecimentoRow {
  id: string;
  data_hora: string;
  origem: Origin;
  tipo: TransactionType;
  forma_pagamento: PaymentMethod;
  estabelecimento: string | null;
  raw_payload: unknown;
  excluida_em?: string | null;
}

export interface FormaEstabelecimentoCursor {
  data_hora: string;
  id: string;
}

export interface FormaEstabelecimentoStore {
  transactionsPageAfter(
    cursor: FormaEstabelecimentoCursor | null,
    limit: number
  ): Promise<FormaEstabelecimentoRow[]>;
  updateFormaEstabelecimento(
    id: string,
    valores: { forma_pagamento: PaymentMethod; estabelecimento: string | null }
  ): Promise<void>;
}

export interface RelatorioFormaEstabelecimento {
  analisadas: number;
  semPayload: number;
  excluidasPuladas: number;
  /** Linhas com alguma mudança (forma e/ou estabelecimento). */
  mudancas: number;
  /** Transições de forma, chave "de -> para". */
  transicoesForma: Map<string, number>;
  /** Estabelecimento nulo preenchido, por forma (a derivada). */
  estabelecimentoPreenchidoPorForma: Map<PaymentMethod, number>;
  /** Derivado diferente de estabelecimento já gravado (não escrito). */
  alertasEstabelecimentoDivergente: number;
  /** Quebra por ano-mês da data da transação. */
  porAnoMes: Map<string, { analisadas: number; mudancas: number }>;
}

function temPayload(rawPayload: unknown): boolean {
  return rawPayload !== null
    && typeof rawPayload === 'object'
    && !Array.isArray(rawPayload)
    && Object.keys(rawPayload).length > 0;
}

export async function reclassifyFormaEstabelecimento(
  store: FormaEstabelecimentoStore,
  opcoes: { apply: boolean; pageSize?: number }
): Promise<RelatorioFormaEstabelecimento> {
  const pageSize = opcoes.pageSize ?? 500;
  const relatorio: RelatorioFormaEstabelecimento = {
    analisadas: 0,
    semPayload: 0,
    excluidasPuladas: 0,
    mudancas: 0,
    transicoesForma: new Map(),
    estabelecimentoPreenchidoPorForma: new Map(),
    alertasEstabelecimentoDivergente: 0,
    porAnoMes: new Map()
  };
  const contar = (mapa: Map<string, number>, chave: string): void => {
    mapa.set(chave, (mapa.get(chave) ?? 0) + 1);
  };

  let cursor: FormaEstabelecimentoCursor | null = null;
  for (;;) {
    const page = await store.transactionsPageAfter(cursor, pageSize);
    if (page.length === 0) break;
    for (const row of page) {
      relatorio.analisadas++;
      const anoMes = row.data_hora.slice(0, 7);
      const quebra = relatorio.porAnoMes.get(anoMes) ?? { analisadas: 0, mudancas: 0 };
      quebra.analisadas++;
      relatorio.porAnoMes.set(anoMes, quebra);

      if (row.excluida_em) {
        relatorio.excluidasPuladas++;
        continue;
      }
      if (!temPayload(row.raw_payload)) {
        relatorio.semPayload++;
        continue;
      }

      const derivado = deriveFormaEstabelecimento(row.raw_payload, row.origem, row.tipo);
      const formaMuda = derivado.forma_pagamento !== row.forma_pagamento;
      const atualPreenchido = row.estabelecimento !== null && row.estabelecimento.trim() !== '';
      const preencheEstabelecimento = !atualPreenchido && derivado.estabelecimento !== null;
      if (atualPreenchido && derivado.estabelecimento !== null
        && derivado.estabelecimento !== row.estabelecimento) {
        relatorio.alertasEstabelecimentoDivergente++;
      }
      if (!formaMuda && !preencheEstabelecimento) continue;

      relatorio.mudancas++;
      quebra.mudancas++;
      if (formaMuda) {
        contar(relatorio.transicoesForma, `${row.forma_pagamento} -> ${derivado.forma_pagamento}`);
      }
      if (preencheEstabelecimento) {
        contar(
          relatorio.estabelecimentoPreenchidoPorForma as Map<string, number>,
          derivado.forma_pagamento
        );
      }
      if (opcoes.apply) {
        // Somente estas duas colunas, sempre: estabelecimento já
        // preenchido volta com o valor atual (nunca sobrescrito) e a
        // forma volta com o valor derivado (igual ao atual quando só
        // o estabelecimento muda).
        await store.updateFormaEstabelecimento(row.id, {
          forma_pagamento: derivado.forma_pagamento,
          estabelecimento: preencheEstabelecimento
            ? derivado.estabelecimento
            : row.estabelecimento
        });
      }
    }
    const ultima = page[page.length - 1];
    if (!ultima || page.length < pageSize) break;
    cursor = { data_hora: ultima.data_hora, id: ultima.id };
  }
  return relatorio;
}

/**
 * Relatório só com contagens: nenhum nome de recebedor, documento ou
 * descrição sai daqui, para a saída poder ser compartilhada na
 * aprovação do --apply.
 */
export function formatRelatorioFormaEstabelecimento(
  relatorio: RelatorioFormaEstabelecimento,
  apply: boolean
): string {
  const linhas: string[] = [
    apply
      ? 'APLICADO (forma_pagamento e estabelecimento; categoria intocada)'
      : 'DRY-RUN (nada gravado; use --apply para gravar)',
    `Transações analisadas: ${relatorio.analisadas}`,
    `Sem raw_payload (puladas, nada recalculado): ${relatorio.semPayload}`,
    `Excluídas puladas (tombstone): ${relatorio.excluidasPuladas}`,
    `Linhas que ${apply ? 'mudaram' : 'mudariam'}: ${relatorio.mudancas}`,
    'Transições de forma_pagamento:'
  ];
  const transicoes = [...relatorio.transicoesForma.entries()].sort((a, b) => b[1] - a[1]);
  if (transicoes.length === 0) linhas.push('  (nenhuma)');
  for (const [transicao, total] of transicoes) linhas.push(`  ${transicao}: ${total}`);

  linhas.push(`Estabelecimento nulo ${apply ? 'preenchido' : 'que seria preenchido'}, por forma:`);
  const preenchidos = [...relatorio.estabelecimentoPreenchidoPorForma.entries()]
    .sort((a, b) => b[1] - a[1]);
  if (preenchidos.length === 0) linhas.push('  (nenhum)');
  for (const [forma, total] of preenchidos) linhas.push(`  ${forma}: ${total}`);

  linhas.push(
    'Alertas de estabelecimento divergente (já gravado mantido, nada escrito): '
    + relatorio.alertasEstabelecimentoDivergente
  );
  linhas.push('Por ano-mês (analisadas / com mudança):');
  for (const [anoMes, quebra] of [...relatorio.porAnoMes.entries()].sort()) {
    linhas.push(`  ${anoMes}: ${quebra.analisadas} / ${quebra.mudancas}`);
  }
  return linhas.join('\n');
}
