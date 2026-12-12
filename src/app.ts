import express, { ErrorRequestHandler } from 'express';
import { FinanceController } from './controllers/finance';
import { FinanceRepository } from './repositories/finance';
import { routes } from './routes';
import { BadRequest } from './services/pagination';
import { PluggyClient } from './services/pluggy';
import { ReconcileService } from './services/reconcile';
import { SyncService } from './services/sync';
import { OAuthService } from './services/oauth';
import { ItemHealthService } from './services/item-health';

export function createApp(controller?: FinanceController, oauth?: OAuthService): express.Express {
  const repository = new FinanceRepository();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  // Corpo form-urlencoded é o padrão do endpoint OAuth2 /oauth/token.
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  const pluggy = new PluggyClient();
  const sync = new SyncService(pluggy, repository);
  const oauthService = oauth ?? new OAuthService(repository);
  app.use(routes(controller ?? new FinanceController(repository, sync, new ReconcileService(pluggy, sync, { health: new ItemHealthService(repository) }), oauthService), oauthService));
  app.use((_request, response) => { response.status(404).json({ erro: { codigo: 'not_found', mensagem: 'Rota não encontrada' } }); });
  const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    if (error instanceof BadRequest || (error instanceof SyntaxError && 'body' in error)) { response.status(400).json({ erro: { codigo: 'invalid_request', mensagem: error.message } }); return; }
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 413) {
      response.status(413).json({ erro: { codigo: 'payload_too_large', mensagem: 'Corpo da requisição excede o limite' } }); return;
    }
    console.error('Request failed', error instanceof Error ? error.message : 'unexpected error');
    response.status(500).json({ erro: { codigo: 'internal_error', mensagem: 'Internal Server Error' } });
  };
  app.use(errorHandler);
  return app;
}
export const app = createApp();
export default app;