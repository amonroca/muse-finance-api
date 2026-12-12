import 'dotenv/config';
import { FinanceRepository } from '../src/repositories/finance';
import {
  formatRelatorioFormaEstabelecimento, reclassifyFormaEstabelecimento
} from '../src/services/reclassify-forma-estabelecimento';
import {
  formatRelatorioCategorias, reclassifyCategorias
} from '../src/services/reclassify-categorias';

/**
 * Reclassifica o histórico a partir do raw_payload já salvo, sem
 * reconsultar a Pluggy. Dois modos bem diferentes. Rode pelo tsx
 * direto: no PowerShell, `npm run reclassify -- --flag` perde a flag
 * e o script cai no modo padrão sem avisar (follow-up da issue #10).
 *
 *   npx tsx scripts/reclassify-history.ts --forma-estabelecimento
 *       Fase 3 da issue #10: corrige SÓ forma_pagamento e
 *       estabelecimento do histórico. Não instancia categorizador,
 *       não lê regras e não toca categoria. Dry-run por padrão;
 *       relatório só com contagens. Rode antes de a retenção de
 *       90 dias começar a expurgar o raw_payload (março/2027).
 *   npx tsx scripts/reclassify-history.ts --forma-estabelecimento --apply
 *       Grava as mudanças do modo acima. Depois, rode o dry-run de
 *       novo: ele deve reportar zero mudanças (idempotência).
 *
 *   npx tsx scripts/reclassify-history.ts
 *       Modo padrão: recategoriza o histórico pelas camadas da
 *       issue #9. Dry-run por padrão e somente leitura de verdade:
 *       não grava categoria, memória nem cache de CNAE.
 *   npx tsx scripts/reclassify-history.ts --apply
 *       Grava as categorias recalculadas. Correção manual
 *       (categoria_manual, issue #17) é pulada e contada, nunca
 *       sobrescrita; excluídas e linhas sem raw_payload também.
 *   npx tsx scripts/reclassify-history.ts --sem-brasilapi
 *       Não consulta CNPJs novos (usa só o cache já existente).
 *   npx tsx scripts/reclassify-history.ts --aquecer-cache-cnae
 *       Dry-run gravando memória/cache de sugestões de CNAE, sem
 *       gravar categoria. É a única escrita de um dry-run, e só com
 *       esta flag explícita.
 *
 * Pré-requisitos: migração sql/003 para o modo padrão, sql/011 para o
 * --apply dele (guarda de categoria manual); migrações sql/009 e
 * sql/010 para o modo --forma-estabelecimento.
 */
const apply = process.argv.includes('--apply');
const formaEstabelecimento = process.argv.includes('--forma-estabelecimento');
const useBrasilApi = !process.argv.includes('--sem-brasilapi');
const aquecerCacheCnae = process.argv.includes('--aquecer-cache-cnae');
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
  const layered = new LayeredCategorizer(repository, lookup, {
    maxCnpjLookups: 200,
    // Dry-run somente leitura (issue #17): sugestão de CNAE vale na
    // sessão, mas não persiste memória/cache, salvo flag explícita.
    persistSuggestions: apply || aquecerCacheCnae
  });

  const rules = await repository.rules();
  const relatorio = await reclassifyCategorias(repository, layered, rules, {
    apply, pageSize: PAGE_SIZE
  });
  console.log(formatRelatorioCategorias(relatorio, apply));
}

const main = formaEstabelecimento ? mainFormaEstabelecimento : mainCategorias;
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
