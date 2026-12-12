import express, { ErrorRequestHandler } from 'express';
import { FinanceController } from './controllers/finance';
import { FinanceRepository } from './repositories/finance';
import { routes } from './routes';
import { BadRequest } from './services/pagination';
import { PluggyClient } from './services/pluggy';
import { ReconcileService } from './services/reconcile';
import { SyncService } from './services/sync';

export function createApp(controller?: FinanceController): express.Express {
  const repository = new FinanceRepository();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  const pluggy = new PluggyClient();
  const sync = new SyncService(pluggy, repository);
  app.use(routes(controller ?? new FinanceController(repository, sync, new ReconcileService(pluggy, sync))));
  const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    if (error instanceof BadRequest || (error instanceof SyntaxError && 'body' in error)) { response.status(400).json({ error: error.message }); return; }
    console.error('Request failed', error instanceof Error ? error.message : 'unexpected error');
    response.status(500).json({ error: 'Internal Server Error' });
  };
  app.use(errorHandler);
  return app;
}
export const app = createApp();
export default app;