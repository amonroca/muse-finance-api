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