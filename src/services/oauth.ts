import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * OAuth2 client credentials (issue #6): substitui o token fixo
 * (MUSE_API_TOKEN) por tokens de acesso opacos de curta duração.
 *
 * - O cliente (Muse) troca client_id + client_secret por um access_token
 *   válido por 30 minutos em POST /oauth/token. O secret pode vir no
 *   corpo (form/JSON), em Authorization: Basic ou no cabeçalho
 *   X-Client-Secret (forma do cofre seguro do Muse, que injeta um único
 *   segredo num cabeçalho); se o cabeçalho estiver presente, ele tem
 *   precedência e qualquer secret no corpo/Basic é ignorado.
 * - Só o hash SHA-256 do token é guardado no Supabase (sql/004); o valor
 *   cru existe apenas na resposta da emissão e no cliente.
 * - As credenciais do cliente vivem em variáveis de ambiente:
 *   OAUTH_CLIENT_ID e OAUTH_CLIENT_SECRET_HASH (hash SHA-256 hex do
 *   secret — nem o servidor precisa conhecer o secret em texto puro).
 *   A troca é manual na Vercel (decisão do usuário; sem endpoint de
 *   rotação). Trocar o secret não revoga tokens já emitidos: eles expiram
 *   em até 30 minutos, ou podem ser revogados no banco (revoked_at).
 * - Sem as variáveis configuradas, a emissão falha fechada (503) e nenhum
 *   token é emitido. Sem a tabela da migração 004, emissão e validação
 *   OAuth2 também falham fechadas, sem afetar o token fixo da transição.
 */

export const oauthScopes = [
  'transacoes:ler',
  'sync:executar',
  'revisao:ler',
  'revisao:confirmar',
  'saude:ler',
  // Correção pontual de categoria (issue #17, fase 2a). Atenção à
  // ordem de ativação: sem scope no pedido o token nasce com TODOS os
  // escopos, então código com escopo novo antes da migração sql/012
  // (check de escopos no banco) quebra a emissão com 503. A migração
  // roda antes do deploy.
  'categorias:corrigir',
  // Saldos das contas (GET /contas/saldos). Mesma atenção de ordem:
  // migração sql/013 (check de escopos) antes do deploy.
  'contas:ler'
] as const;
export type OAuthScope = typeof oauthScopes[number];

export const OAUTH_TOKEN_TTL_SECONDS = 1800;

export interface OAuthTokenRecord {
  token_hash: string;
  client_id: string;
  scopes: string[];
  expires_at: string;
  revoked_at?: string | null;
}

/** Persistência dos tokens (implementada por FinanceRepository). */
export interface OAuthTokenStore {
  saveOAuthToken(record: OAuthTokenRecord): Promise<void>;
  findOAuthToken(tokenHash: string): Promise<OAuthTokenRecord | null>;
  deleteExpiredOAuthTokens(nowIso: string): Promise<void>;
}

/** Erro no formato OAuth2 (RFC 6749 §5.2): error + error_description. */
export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly description: string
  ) {
    super(`${error}: ${description}`);
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

interface ClientConfig {
  clientId: string;
  secretHash: Buffer;
}

function clientConfig(): ClientConfig | null {
  const clientId = process.env.OAUTH_CLIENT_ID?.trim();
  const secretHashHex = process.env.OAUTH_CLIENT_SECRET_HASH?.trim().toLowerCase();
  if (!clientId || !secretHashHex || !/^[0-9a-f]{64}$/.test(secretHashHex)) return null;
  return { clientId, secretHash: Buffer.from(secretHashHex, 'hex') };
}

export interface TokenRequest {
  grantType?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  /** true quando as credenciais vieram no cabeçalho Authorization: Basic. */
  basicAuth?: boolean;
  /**
   * true quando o client_secret veio no cabeçalho X-Client-Secret. Essa
   * forma existe para o cofre seguro do Muse, que guarda um único segredo
   * por conexão e o injeta num cabeçalho definido, sem montar o corpo
   * form/Basic do OAuth2 padrão. O client_id continua explícito no corpo.
   */
  headerAuth?: boolean;
}

export interface IssuedToken {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
}

export class OAuthService {
  constructor(
    private readonly store: OAuthTokenStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  async issueToken(request: TokenRequest): Promise<IssuedToken> {
    const config = clientConfig();
    if (!config) {
      console.error('OAUTH_CLIENT_ID/OAUTH_CLIENT_SECRET_HASH não configurados; emissão de token recusada');
      throw new OAuthError(503, 'temporarily_unavailable', 'OAuth2 não configurado no servidor');
    }
    if (request.grantType !== 'client_credentials') {
      throw new OAuthError(400, 'unsupported_grant_type', 'grant_type deve ser client_credentials');
    }
    if (!request.clientId || !request.clientSecret) {
      throw new OAuthError(400, 'invalid_request', 'client_id e client_secret são obrigatórios');
    }
    // Compara id e secret sempre (tempo constante), sem revelar qual falhou.
    const idOk = timingSafeEqual(sha256(request.clientId), sha256(config.clientId));
    const secretOk = timingSafeEqual(sha256(request.clientSecret), config.secretHash);
    if (!idOk || !secretOk) {
      // RFC 6749 §5.2: 401 quando o cliente tentou autenticar por
      // cabeçalho (Authorization: Basic ou X-Client-Secret).
      throw new OAuthError(request.basicAuth || request.headerAuth ? 401 : 400, 'invalid_client', 'Credenciais do cliente inválidas');
    }
    const scopes = this.parseScopes(request.scope);
    const accessToken = `mfa_${randomBytes(32).toString('base64url')}`;
    const issuedAt = this.now();
    const record: OAuthTokenRecord = {
      token_hash: hashToken(accessToken),
      client_id: config.clientId,
      scopes,
      expires_at: new Date(issuedAt.getTime() + OAUTH_TOKEN_TTL_SECONDS * 1000).toISOString()
    };
    try {
      // Limpeza oportunista dos expirados; falha aqui não impede a emissão.
      await this.store.deleteExpiredOAuthTokens(issuedAt.toISOString()).catch(() => undefined);
      await this.store.saveOAuthToken(record);
    } catch (error) {
      console.error('Falha ao persistir token OAuth2 (migração 004 aplicada?)', error instanceof Error ? error.message : 'erro desconhecido');
      throw new OAuthError(503, 'temporarily_unavailable', 'Não foi possível emitir o token');
    }
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: OAUTH_TOKEN_TTL_SECONDS,
      scope: scopes.join(' ')
    };
  }

  private parseScopes(scope: string | undefined): OAuthScope[] {
    if (!scope?.trim()) return [...oauthScopes];
    const requested = [...new Set(scope.trim().split(/\s+/))];
    const invalid = requested.filter((item) => !(oauthScopes as readonly string[]).includes(item));
    if (invalid.length > 0) {
      throw new OAuthError(400, 'invalid_scope', `Escopo(s) não permitido(s): ${invalid.join(' ')}`);
    }
    return requested as OAuthScope[];
  }

  /**
   * Valida um access_token. Retorna os escopos concedidos, ou null se o
   * token não existe, expirou ou foi revogado. Erros de persistência
   * (ex.: tabela da migração 004 ausente) propagam para o chamador, que
   * deve falhar fechado (503) sem afetar o token fixo da transição.
   */
  async validateToken(accessToken: string): Promise<OAuthScope[] | null> {
    const record = await this.store.findOAuthToken(hashToken(accessToken));
    if (!record || record.revoked_at) return null;
    if (new Date(record.expires_at).getTime() <= this.now().getTime()) return null;
    return record.scopes.filter((scope): scope is OAuthScope =>
      (oauthScopes as readonly string[]).includes(scope));
  }
}

/**
 * Rate limiting básico do endpoint de token: no máximo `limit` tentativas
 * falhas por IP dentro da janela. Em memória — em serverless cada instância
 * tem seu contador, então é uma proteção contra força bruta casual, não um
 * limite global exato. Suficiente para uma instalação de um único cliente.
 */
export class TokenRateLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly limit = 10,
    private readonly windowMs = 5 * 60 * 1000,
    private readonly now: () => number = () => Date.now()
  ) {}

  /** Segundos até poder tentar de novo, ou 0 se liberado. */
  retryAfterSeconds(ip: string): number {
    const attempts = this.recent(ip);
    if (attempts.length < this.limit) return 0;
    return Math.max(1, Math.ceil((attempts[0]! + this.windowMs - this.now()) / 1000));
  }

  recordFailure(ip: string): void {
    const attempts = this.recent(ip);
    attempts.push(this.now());
    this.failures.set(ip, attempts);
  }

  private recent(ip: string): number[] {
    const cutoff = this.now() - this.windowMs;
    return (this.failures.get(ip) ?? []).filter((at) => at > cutoff);
  }
}
