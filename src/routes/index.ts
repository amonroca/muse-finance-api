import { Router } from 'express';
import { FinanceController } from '../controllers/finance';
import { cronAuth, museAuth, webhookAuth } from '../middlewares/auth';

export function routes(controller: FinanceController): Router {
  const router = Router();
  router.get('/transacoes', museAuth, controller.list);
  router.post('/sync/item/:itemId', museAuth, controller.manualSync);
  router.post('/webhooks/pluggy', webhookAuth, controller.webhook);
  // Reconciliação agendada: cron do Supabase (POST) e da Vercel (GET).
  router.get('/cron/reconcile', cronAuth, controller.reconcile);
  router.post('/cron/reconcile', cronAuth, controller.reconcile);
  return router;
}