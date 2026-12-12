import 'dotenv/config';
import { FinanceRepository } from '../src/repositories/finance';
import { PluggyClient } from '../src/services/pluggy';
import { SyncService } from '../src/services/sync';

const ids = process.argv.slice(2).filter((value) => value.length > 0);
const dateFrom = '2026-11-27';

const sync = new SyncService(new PluggyClient(), new FinanceRepository());

async function main(): Promise<void> {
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
