import 'dotenv/config';
import { FinanceRepository } from '../src/repositories/finance';
import { PluggyClient } from '../src/services/pluggy';
import { SyncService } from '../src/services/sync';

const itemIds = process.argv.slice(2).filter((value) => value.length > 0);
const ids = itemIds.length > 0
  ? itemIds
  : ['82237207-cb63-48ee-9970-cd749586ff9a', '62ddbf42-3f6c-46f1-97b5-8687031a86f0'];
const dateFrom = '2026-11-27';

const sync = new SyncService(new PluggyClient(), new FinanceRepository());

async function main(): Promise<void> {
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
