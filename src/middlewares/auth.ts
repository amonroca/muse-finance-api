import { createHash, timingSafeEqual } from 'node:crypto';
import { RequestHandler } from 'express';
import { OAuthScope, OAuthService } from '../services/oauth';

export function secureEquals(left: string, right: string): boolean {
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());
}

/**
 * Autenticação das rotas do Muse com escopo OAuth2 (issue #6).
 *
 * Durante a migração sem downtime, aceita duas credenciais:
 * - o token fixo atual (MUSE_API_TOKEN / MUSE_API_TOKEN_PREVIOUS), com
 *   todos os escopos — removendo as variáveis da Vercel, ele deixa de
 *   funcionar e a API fica só-OAuth2;
 * - um access_token OAuth2 emitido em POST /oauth/token, válido por
 *   30 minutos e limitado aos escopos concedidos na emissão.
 *
 * Token ausente/inválido/expirado/revogado → 401; token válido sem o
 * escopo da rota → 403. Falha ao consultar os tokens (ex.: migração 004
 * ainda não aplicada) falha fechada com 503, sem afetar o token fixo,
 * que é verificado antes.
 */
export function requireScope(scope: OAuthScope, oauth: OAuthService): RequestHandler {
  return async (request, response, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(request.header('Authorization') ?? '');
    const presented = match?.[1];
    if (!presented) {
      response.set('WWW-Authenticate', 'Bearer realm="muse-finance-api"');
      response.status(401).json({ erro: { codigo: 'unauthorized', mensagem: 'Unauthorized' } });
      return;
    }
    const fixedTokens = [process.env.MUSE_API_TOKEN, process.env.MUSE_API_TOKEN_PREVIOUS]
      .filter((token): token is string => !!token);
    if (fixedTokens.some((token) => secureEquals(presented, token))) {
      next();
      return;
    }
    // Tokens emitidos têm prefixo mfa_; qualquer outra coisa nem consulta o banco.
    if (!presented.startsWith('mfa_')) {
      response.set('WWW-Authenticate', 'Bearer realm="muse-finance-api", error="invalid_token"');
      response.status(401).json({ erro: { codigo: 'invalid_token', mensagem: 'Unauthorized' } });
      return;
    }
    let scopes: OAuthScope[] | null;
    try {
      scopes = await oauth.validateToken(presented);
    } catch (error) {
      console.error('Falha ao validar token OAuth2 (migração 004 aplicada?)', error instanceof Error ? error.message : 'erro desconhecido');
      response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Validação de token indisponível' } });
      return;
    }
    if (!scopes) {
      response.set('WWW-Authenticate', 'Bearer realm="muse-finance-api", error="invalid_token"');
      response.status(401).json({ erro: { codigo: 'invalid_token', mensagem: 'Unauthorized' } });
      return;
    }
    if (!scopes.includes(scope)) {
      response.set('WWW-Authenticate', `Bearer realm="muse-finance-api", error="insufficient_scope", scope="${scope}"`);
      response.status(403).json({ erro: { codigo: 'insufficient_scope', mensagem: `Escopo necessário: ${scope}` } });
      return;
    }
    next();
  };
}
export const webhookAuth: RequestHandler = (request, response, next) => {
  const secret = process.env.PLUGGY_WEBHOOK_SECRET;
  if (!secret) {
    response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Service Unavailable' } });
    return;
  }
  if (!secureEquals(request.header('X-Webhook-Secret') ?? '', secret)) {
    response.status(401).json({ erro: { codigo: 'unauthorized', mensagem: 'Unauthorized' } });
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
    response.status(!secret ? 503 : 401).json({ erro: { codigo: !secret ? 'temporarily_unavailable' : 'unauthorized', mensagem: !secret ? 'Service Unavailable' : 'Unauthorized' } });
    return;
  }
  next();
};