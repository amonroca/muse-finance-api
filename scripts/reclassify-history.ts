import 'dotenv/config';
import { FinanceRepository } from '../src/repositories/finance';
import {
  formatRelatorioFormaEstabelecimento, reclassifyFormaEstabelecimento
} from '../src/services/reclassify-forma-estabelecimento';
import { CategorizationLayer } from '../src/types/domain';

/**
 * Reclassifica o histórico a partir do raw_payload já salvo, sem
 * reconsultar a Pluggy. Dois modos bem diferentes:
 *
 *   npm run reclassify -- --forma-estabelecimento
 *       Fase 3 da issue #10: corrige SÓ forma_pagamento e
 *       estabelecimento do histórico. Não instancia categorizador,
 *       não lê regras e não toca categoria. Dry-run por padrão;
 *       relatório só com contagens. Rode antes de a retenção de
 *       90 dias começar a expurgar o raw_payload (março/2027).
 *   npm run reclassify -- --forma-estabelecimento --apply
 *       Grava as mudanças do modo acima. Depois, rode o dry-run de
 *       novo: ele deve reportar zero mudanças (idempotência).
 *
 *   npm run reclassify              # dry-run (padrão): só reporta
 *   npm run reclassify -- --apply   # grava as mudanças
 *   npm run reclassify -- --sem-brasilapi
 *       não consulta CNPJs novos (usa só o cache já existente)
 *
 * ATENÇÃO: o modo padrão (sem --forma-estabelecimento) recategoriza o
 * histórico inteiro pelas camadas da issue #9 e sobrescreve correção
 * manual de categoria — é o risco aberto da issue #17. Ele NÃO é a
 * fase 3 da issue #10.
 *
 * Pré-requisitos: migração sql/003 para o modo padrão; migrações
 * sql/009 e sql/010 para o modo --forma-estabelecimento.
 */
const apply = process.argv.includes('--apply');
const formaEstabelecimento = process.argv.includes('--forma-estabelecimento');
const useBrasilApi = !process.argv.includes('--sem-brasilapi');
const PAGE_SIZE = 500;

async function mainFormaEstabelecimento(): Promise<void> {
  const repository = new FinanceRepository();
  const relatorio = await reclassifyFormaEstabelecimento(repository, {
    apply, pageSize: PAGE_SIZE
  });
  console.log(formatRelatorioFormaEstabelecimento(relatorio, apply));
}

async function mainCategorias(): Promise<void> {
  // Import dinâmico: o modo --forma-estabelecimento nem carrega o
  // categorizador em camadas nem o cliente de CNPJ.
  const [{ BrasilApiClient }, { LayeredCategorizer }] = await Promise.all([
    import('../src/services/cnae'),
    import('../src/services/layered-categorization')
  ]);
  const repository = new FinanceRepository();
  const lookup = useBrasilApi
    ? new BrasilApiClient()
    : { lookup: async (): Promise<never> => { throw new Error('BrasilAPI desativada (--sem-brasilapi)'); } };
  const layered = new LayeredCategorizer(repository, lookup, { maxCnpjLookups: 200 });

  const rules = await repository.rules();
  await layered.prepare();

  const byLayer = new Map<CategorizationLayer, number>();
  const transitions = new Map<string, number>();
  let scanned = 0;
  let changed = 0;

  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await repository.transactionsPage(offset, PAGE_SIZE);
    if (page.length === 0) break;
    for (const transaction of page) {
      scanned++;
      const raw = (transaction.raw_payload ?? {}) as {
        subcategory?: string | null;
        category?: string | null;
        merchant?: { category?: string | null } | null;
      };
      const result = await layered.categorize(
        transaction, transaction.raw_payload, rules,
        [raw.subcategory, raw.category, raw.merchant?.category]
      );
      byLayer.set(result.camada, (byLayer.get(result.camada) ?? 0) + 1);
      if (result.categoria !== transaction.categoria) {
        changed++;
        const transition = `${transaction.categoria} -> ${result.categoria} (${result.camada})`;
        transitions.set(transition, (transitions.get(transition) ?? 0) + 1);
        if (apply) await repository.updateCategory(transaction.id, result.categoria);
      }
    }
    if (page.length < PAGE_SIZE) break;
  }

  console.log(`${apply ? 'APLICADO' : 'DRY-RUN (nada gravado; use --apply para gravar)'}`);
  console.log(`Transações analisadas: ${scanned}`);
  console.log('Decididas por camada:');
  for (const [layer, count] of [...byLayer.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${layer}: ${count}`);
  }
  console.log(`Categorias que ${apply ? 'mudaram' : 'mudariam'}: ${changed}`);
  for (const [transition, count] of [...transitions.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${transition}: ${count}`);
  }
}

const main = formaEstabelecimento ? mainFormaEstabelecimento : mainCategorias;
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
