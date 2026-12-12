import { Router } from 'express';
import { FinanceController } from '../controllers/finance';
import { cronAuth, requireScope, webhookAuth } from '../middlewares/auth';
import { OAuthService } from '../services/oauth';

export function routes(controller: FinanceController, oauth: OAuthService): Router {
  const router = Router();
  // Emissão de access_token OAuth2 (issue #6, client credentials).
  router.post('/oauth/token', controller.oauthToken);
  router.get('/transacoes', requireScope('transacoes:ler', oauth), controller.list);
  router.get('/transacoes/excluidas', requireScope('transacoes:ler', oauth), controller.listDeleted);
  // Correção pontual de categoria (issue #17, fase 2a): feed de
  // eventos com escopo de leitura; escrita com escopo próprio.
  router.get('/transacoes/correcoes-manuais', requireScope('transacoes:ler', oauth), controller.listManualCorrections);
  router.post('/transacoes/:id/categoria', requireScope('categorias:corrigir', oauth), controller.correctCategory);
  router.post('/transacoes/:id/categoria/desfazer', requireScope('categorias:corrigir', oauth), controller.undoCategoryCorrection);
  router.post('/sync/item/:itemId', requireScope('sync:executar', oauth), controller.manualSync);
  router.post('/webhooks/pluggy', webhookAuth, controller.webhook);
  router.get('/saude/itens', requireScope('saude:ler', oauth), controller.itemHealth);
  router.get('/contas/saldos', requireScope('contas:ler', oauth), controller.accountBalances);
  router.get('/revisao/categorias', requireScope('revisao:ler', oauth), controller.reviewPending);
  router.post('/revisao/categorias/confirmar', requireScope('revisao:confirmar', oauth), controller.reviewConfirm);
  // Reconciliação agendada: cron do Supabase (POST) e da Vercel (GET).
  router.get('/cron/reconcile', cronAuth, controller.reconcile);
  router.post('/cron/reconcile', cronAuth, controller.reconcile);
  return router;
}
