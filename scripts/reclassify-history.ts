import 'dotenv/config';
import { FinanceRepository } from '../src/repositories/finance';
import { BrasilApiClient, CnpjLookup } from '../src/services/cnae';
import { LayeredCategorizer } from '../src/services/layered-categorization';
import { CategorizationLayer } from '../src/types/domain';

/**
 * Reclassifica o histórico a partir do raw_payload já salvo, sem
 * reconsultar a Pluggy (issue #9). Idempotente: só grava linhas cuja
 * categoria muda, e rodar de novo não muda mais nada.
 *
 * Uso:
 *   npm run reclassify              # dry-run (padrão): só reporta
 *   npm run reclassify -- --apply   # grava as mudanças
 *   npm run reclassify -- --sem-brasilapi
 *       não consulta CNPJs novos (usa só o cache já existente)
 *
 * Pré-requisito: migração sql/003 aplicada no Supabase.
 */
const apply = process.argv.includes('--apply');
const useBrasilApi = !process.argv.includes('--sem-brasilapi');
const PAGE_SIZE = 500;

const repository = new FinanceRepository();
const lookup: CnpjLookup = useBrasilApi
  ? new BrasilApiClient()
  : { lookup: async () => { throw new Error('BrasilAPI desativada (--sem-brasilapi)'); } };
const layered = new LayeredCategorizer(repository, lookup, { maxCnpjLookups: 200 });

async function main(): Promise<void> {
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

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
