import 'dotenv/config';
import { FinanceRepository } from '../src/repositories/finance';
import { PluggyClient } from '../src/services/pluggy';
import { SyncService } from '../src/services/sync';

const DEFAULT_DATE_FROM = '2026-11-27';
const args = process.argv.slice(2).filter((value) => value.length > 0);
const fromArguments = args.filter((value) => value.startsWith('--from='));
const ids = args.filter((value) => !value.startsWith('--from='));
const dateFromArgument = fromArguments[0]?.slice('--from='.length);

const sync = new SyncService(new PluggyClient(), new FinanceRepository());

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function main(): Promise<void> {
  if (fromArguments.length > 1) {
    throw new Error('Informe --from uma única vez. Uso: npm run import:pluggy -- [--from=YYYY-MM-DD] <itemId> [itemId...]');
  }

  if (dateFromArgument !== undefined && !isValidDate(dateFromArgument)) {
    throw new Error(`Data inválida para --from: "${dateFromArgument}". Use uma data real no formato YYYY-MM-DD.`);
  }

  const dateFrom = dateFromArgument ?? DEFAULT_DATE_FROM;

  if (ids.length === 0) {
    throw new Error('Informe pelo menos um ID de item Pluggy: npm run import:pluggy -- <itemId> [itemId...]');
  }

  for (const itemId of ids) {
    try {
      const total = await sync.syncItem(itemId, dateFrom);
      console.log(`${itemId}: ${total} transacoes processadas desde ${dateFrom}`);
    } catch (error) {
      console.error(`${itemId}: falhou`);
      throw error;
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
