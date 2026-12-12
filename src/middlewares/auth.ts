import { createHash, timingSafeEqual } from 'node:crypto';
import { RequestHandler } from 'express';

export function secureEquals(left: string, right: string): boolean {
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());
}
export const museAuth: RequestHandler = (request, response, next) => {
  const match = /^Bearer\s+(\S+)$/i.exec(request.header('Authorization') ?? '');
  const tokens = [process.env.MUSE_API_TOKEN, process.env.MUSE_API_TOKEN_PREVIOUS].filter((token): token is string => !!token);
  if (!match?.[1] || !tokens.some((token) => secureEquals(match[1]!, token))) {
    response.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
};
export const webhookAuth: RequestHandler = (request, response, next) => {
  const secret = process.env.PLUGGY_WEBHOOK_SECRET;
  if (!secret) {
    response.status(503).json({ error: 'Service Unavailable' });
    return;
  }
  if (!secureEquals(request.header('X-Webhook-Secret') ?? '', secret)) {
    response.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
};
/**
 * Autenticação do endpoint de reconciliação agendada: exige
 * `Authorization: Bearer <CRON_SECRET>`. O agendador principal é o cron do
 * Supabase (lê o segredo do Vault); o cron da Vercel envia o mesmo cabeçalho
 * automaticamente. Diferente do webhook,
 * aqui a ausência do segredo fecha o endpoint (fail-closed): sem CRON_SECRET
 * ninguém chama a reconciliação.
 */
export const cronAuth: RequestHandler = (request, response, next) => {
  const secret = process.env.CRON_SECRET;
  const match = /^Bearer\s+(\S+)$/i.exec(request.header('Authorization') ?? '');
  if (!secret || !match?.[1] || !secureEquals(match[1], secret)) {
    if (!secret) console.error('CRON_SECRET não configurado; reconciliação recusada');
    response.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
};