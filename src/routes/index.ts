import { Router } from 'express';
import { FinanceController } from '../controllers/finance';
import { museAuth, webhookAuth } from '../middlewares/auth';

export function routes(controller: FinanceController): Router {
  const router = Router();
  router.get('/transacoes', museAuth, controller.list);
  router.post('/sync/item/:itemId', museAuth, controller.manualSync);
  router.post('/webhooks/pluggy', webhookAuth, controller.webhook);
  return router;
}