import { Router } from 'express';
import { FinanceController } from '../controllers/finance';
import { museAuth, webhookAuth } from '../middlewares/auth';

export function routes(controller: FinanceController): Router {
  const router = Router();
  router.get('/transacoes', museAuth, controller.list);
  router.post('/sync/item/:itemId', museAuth, controller.manualSync);
  router.post('/webhooks/pluggy', webhookAuth, controller.webhook);
  router.get('/revisao/categorias', museAuth, controller.reviewPending);
  router.post('/revisao/categorias/confirmar', museAuth, controller.reviewConfirm);
  return router;
}