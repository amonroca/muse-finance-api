import { RequestHandler } from 'express';
import { z } from 'zod';
import { FinanceRepository } from '../repositories/finance';
import { BadRequest, pageResponse, parsePageQuery } from '../services/pagination';
import { configuredItemIds, ReconcileService } from '../services/reconcile';
import { dataInicialJanela, JANELA_WEBHOOK_DIAS, SyncService } from '../services/sync';
import { ContaIgnorada } from '../services/pluggy';
import { registrarLog } from '../services/log';
import { ReviewService } from '../services/review';
import { ItemHealthService } from '../services/item-health';
import { SaldosService } from '../services/saldos';
import { OAuthError, OAuthService, TokenRateLimiter } from '../services/oauth';
import { CategoriaManualService, CorrecaoManualError } from '../services/categoria-manual';
import { categories } from '../types/domain';
import { saoPauloTime } from '../mappers/transaction';

const webhookSchema = z.object({
  event: z.string().min(1).max(100),
  itemId: z.string().min(1).max(256).optional(),
  clientId: z.string().optional(),
  // transactions/deleted (issue #11): a Pluggy manda só os ids, em chunks
  // de até 1.000; o teto aqui é defensivo, bem acima do chunk oficial.
  transactionIds: z.array(z.string().min(1).max(256)).min(1).max(5000).optional(),
  accountId: z.string().max(256).optional(),
  eventId: z.string().max(256).optional(),
  // Eventos de erro da Pluggy podem trazer o detalhe aqui; tudo opcional.
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).passthrough().nullish(),
  status: z.string().optional()
}).passthrough();
const relevantEvents = new Set(['item/created', 'item/updated', 'transactions/created', 'transactions/updated']);
const deletedEvents = new Set(['transactions/deleted', 'item/deleted']);
const NEEDS_ATTENTION_HINT = /login|mfa|credential|waiting_user_input|user_input/i;

export class FinanceController {
  private readonly review: ReviewService;
  private readonly health: ItemHealthService;
  private readonly categoriaManual: CategoriaManualService;
  private readonly tokenRateLimiter = new TokenRateLimiter();
  /**
   * Dedup de webhook concorrente por item (issue #4), apenas nesta instância:
   * instâncias serverless distintas não compartilham este Set, então retries
   * que caírem em outra instância ainda podem sincronizar em paralelo (os
   * upserts são idempotentes e a reconciliação horária cobre o que for
   * coalescido aqui).
   */
  private readonly webhookSyncsEmAndamento = new Set<string>();
  constructor(
    private readonly repository: FinanceRepository,
    private readonly sync: SyncService,
    private readonly reconcileService?: ReconcileService,
    private readonly oauth?: OAuthService,
    private readonly agora: () => Date = () => new Date(),
    private readonly saldosService?: SaldosService
  ) {
    this.review = new ReviewService(repository);
    this.health = new ItemHealthService(repository);
    this.categoriaManual = new CategoriaManualService(repository, agora);
  }
  /**
   * Emissão de access_token OAuth2 (issue #6): fluxo client credentials.
   * Aceita as credenciais no corpo (form-urlencoded padrão OAuth2 ou JSON),
   * no cabeçalho Authorization: Basic ou com o client_secret no cabeçalho
   * X-Client-Secret (client_id/grant_type/scope no corpo) — forma para o
   * cofre seguro do Muse, que guarda um único segredo e o injeta num
   * cabeçalho. Precedência do secret: X-Client-Secret > Basic > corpo;
   * secret presente em mais de um lugar nunca é combinado, o de maior
   * precedência é o único verificado. Tentativas falhas repetidas do mesmo IP
   * são limitadas (429 + Retry-After), qualquer que seja a forma usada.
   */
  oauthToken: RequestHandler = async (request, response, next) => {
    try {
      response.set('Cache-Control', 'no-store');
      response.set('Pragma', 'no-cache');
      if (!this.oauth) {
        response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'OAuth2 não configurado no servidor' } });
        return;
      }
      const ip = request.ip ?? 'desconhecido';
      const retryAfter = this.tokenRateLimiter.retryAfterSeconds(ip);
      if (retryAfter > 0) {
        response.set('Retry-After', String(retryAfter));
        response.status(429).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Muitas tentativas falhas; tente novamente mais tarde' } });
        return;
      }
      const body = (request.body ?? {}) as Record<string, unknown>;
      const text = (value: unknown) => typeof value === 'string' ? value : undefined;
      let clientId = text(body.client_id);
      let clientSecret = text(body.client_secret);
      let basicAuth = false;
      const basic = /^Basic\s+(\S+)$/i.exec(request.header('Authorization') ?? '');
      if (basic?.[1]) {
        const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
        const separator = decoded.indexOf(':');
        if (separator >= 0) {
          try {
            clientId = decodeURIComponent(decoded.slice(0, separator));
            clientSecret = decodeURIComponent(decoded.slice(separator + 1));
          } catch {
            clientId = decoded.slice(0, separator);
            clientSecret = decoded.slice(separator + 1);
          }
          basicAuth = true;
        }
      }
      // X-Client-Secret tem precedência sobre Basic e corpo: se presente
      // (não vazio), é o único secret verificado. O client_id continua
      // vindo do corpo (ou do Basic, se enviado).
      const headerSecret = request.header('X-Client-Secret');
      const headerAuth = typeof headerSecret === 'string' && headerSecret.length > 0;
      if (headerAuth) clientSecret = headerSecret;
      try {
        const issued = await this.oauth.issueToken({
          grantType: text(body.grant_type),
          clientId,
          clientSecret,
          scope: text(body.scope),
          basicAuth,
          headerAuth
        });
        response.json(issued);
      } catch (error) {
        if (error instanceof OAuthError) {
          if (error.error === 'invalid_client') {
            this.tokenRateLimiter.recordFailure(ip);
            if (basicAuth) response.set('WWW-Authenticate', 'Basic realm="muse-finance-api"');
          }
          response.status(error.status).json({ erro: { codigo: error.error, mensagem: error.description } });
          return;
        }
        throw error;
      }
    } catch (error) { next(error); }
  };
  list: RequestHandler = async (request, response, next) => {
    try {
      const query = parsePageQuery(request.query);
      const recent = query.since === null && query.cursorTime === null;
      const rows = await this.repository.list({ ...query, limit: query.limit + (recent ? 0 : 1) });
      response.json(pageResponse(rows, query));
    } catch (error) { next(error); }
  };
  /**
   * Feed de exclusões e restaurações (issue #11), mesmo escopo de
   * GET /transacoes. Semântica para polling por watermark: `desde` é
   * inclusivo sobre o instante do evento mais recente de cada transação
   * (excluida_em ou restaurada_em, o que for maior); sem `desde`, desde o
   * início. Ordenado por esse instante e pelo id, com `limite` de 1 a 500
   * (padrão 100). O cliente avança o watermark para o maior instante
   * retornado e repete a chamada inclusiva, deduplicando por id — o mesmo
   * padrão de `desde` em GET /transacoes. Linha com excluida_em é exclusão
   * vigente; linha só com restaurada_em é reaparição. Sem a migração 009,
   * responde 503 explicando, sem quebrar o resto da API.
   */
  listDeleted: RequestHandler = async (request, response, next) => {
    const querySchema = z.object({
      desde: z.string().datetime({ offset: true }).optional(),
      limite: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(500)).optional()
    });
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) { next(new BadRequest('Parâmetros de paginação inválidos')); return; }
    try {
      const rows = await this.repository.listDeleted(parsed.data.desde ?? null, parsed.data.limite ?? 100);
      response.json({
        excluidas: rows.map((row) => ({
          id: row.id,
          excluida_em: row.excluida_em ? saoPauloTime(row.excluida_em) : null,
          restaurada_em: row.restaurada_em ? saoPauloTime(row.restaurada_em) : null,
          data_hora: saoPauloTime(row.data_hora),
          descricao: row.descricao,
          valor_centavos: row.valor_centavos,
          tipo: row.tipo
        }))
      });
    } catch (error) {
      console.error('Feed de exclusões indisponível (migração 009 aplicada?)', error instanceof Error ? error.message : 'erro desconhecido');
      response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Feed de exclusões indisponível; verifique a migração 009 no Supabase.' } });
    }
  };
  /**
   * Correção pontual de categoria (issue #17, fase 2a), escopo
   * `categorias:corrigir`. Categoria fora do enum de 22 é 400
   * (validação exata, sem normalização); inexistente 404; excluída e
   * pagamento de fatura 409; sem as migrações 011/012, 503 sem gravar
   * nada. Repetir a mesma correção é no-op sem renovar o timestamp.
   */
  correctCategory: RequestHandler = async (request, response, next) => {
    const body = z.object({
      categoria: z.enum(categories),
      fonte: z.enum(['api', 'app']).optional()
    }).safeParse(request.body);
    const id = z.string().min(1).max(256).safeParse(request.params.id);
    if (!body.success || !id.success) { next(new BadRequest('Payload inválido')); return; }
    try {
      const transacao = await this.categoriaManual.corrigir(
        id.data, body.data.categoria, body.data.fonte ?? 'api'
      );
      response.json({ ok: true, transacao: estadoResposta(transacao) });
    } catch (error) { responderCorrecaoManual(error, response, next); }
  };
  /**
   * Desfaz a proteção manual (issue #17, fase 2a): a categoria atual
   * fica até o próximo sync/reclassify recategorizar. No-op se já
   * automática. Corpo opcional `{ fonte }`, padrão `api`.
   */
  undoCategoryCorrection: RequestHandler = async (request, response, next) => {
    const body = z.object({
      fonte: z.enum(['api', 'app']).optional()
    }).safeParse(request.body ?? {});
    const id = z.string().min(1).max(256).safeParse(request.params.id);
    if (!body.success || !id.success) { next(new BadRequest('Payload inválido')); return; }
    try {
      const transacao = await this.categoriaManual.desfazer(
        id.data, body.data.fonte ?? 'api'
      );
      response.json({ ok: true, transacao: estadoResposta(transacao) });
    } catch (error) { responderCorrecaoManual(error, response, next); }
  };
  /**
   * Feed de correções manuais e desfazeres (issue #17, fase 2a),
   * mesmo escopo e mesma semântica de watermark inclusivo do feed de
   * exclusões: o instante do evento é o maior entre
   * categoria_manual_em e categoria_manual_desfeita_em. É assim que
   * correção em transação antiga chega ao cliente em minutos, sem
   * depender da janela de sync. Sem a migração 012, 503 explicando.
   */
  listManualCorrections: RequestHandler = async (request, response, next) => {
    const querySchema = z.object({
      desde: z.string().datetime({ offset: true }).optional(),
      limite: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(500)).optional()
    });
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) { next(new BadRequest('Parâmetros de paginação inválidos')); return; }
    try {
      const rows = await this.repository.listManualCorrections(
        parsed.data.desde ?? null, parsed.data.limite ?? 100
      );
      response.json({
        correcoes: rows.map((row) => ({
          id: row.id,
          categoria: row.categoria,
          categoria_manual: row.categoria_manual,
          categoria_manual_em: row.categoria_manual_em
            ? saoPauloTime(row.categoria_manual_em) : null,
          categoria_manual_desfeita_em: row.categoria_manual_desfeita_em
            ? saoPauloTime(row.categoria_manual_desfeita_em) : null,
          categoria_manual_fonte: row.categoria_manual_fonte,
          data_hora: saoPauloTime(row.data_hora),
          descricao: row.descricao,
          valor_centavos: row.valor_centavos,
          tipo: row.tipo
        }))
      });
    } catch (error) {
      console.error('Feed de correções manuais indisponível (migração 012 aplicada?)', error instanceof Error ? error.message : 'erro desconhecido');
      response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Feed de correções manuais indisponível; verifique a migração 012 no Supabase.' } });
    }
  };
  manualSync: RequestHandler = async (request, response, next) => {
    try {
      const itemId = z.string().uuid().parse(request.params.itemId);
      try {
        const metrics = { inseridas: 0, atualizadas: 0, ignoradas: 0, duplicadas: 0 };
        const contasIgnoradas: ContaIgnorada[] = [];
        await this.sync.syncItem(itemId, undefined, metrics, contasIgnoradas);
        await this.health.record({ itemId, status: 'ok', detalhe: null, sincronizou: true, fonte: 'sync_manual' });
        response.json({
          item_id: itemId, transacoes_processadas: metrics.inseridas + metrics.atualizadas,
          transacoes_inseridas: metrics.inseridas, transacoes_atualizadas: metrics.atualizadas,
          transacoes_ignoradas: metrics.ignoradas, transacoes_duplicadas: metrics.duplicadas,
          contas_ignoradas: { quantidade: contasIgnoradas.length, contas: contasIgnoradas }
        });
      } catch (error) {
        await this.health.record({
          itemId, status: 'error', fonte: 'sync_manual',
          detalhe: error instanceof Error ? error.message : 'Falha no sync manual'
        });
        throw error;
      }
    } catch (error) { next(error instanceof z.ZodError ? new BadRequest('itemId inválido') : error); }
  };
  /**
   * Reconciliação agendada (issue #1): pede a atualização dos itens
   * configurados em PLUGGY_ITEM_IDS à Pluggy e sincroniza as transações.
   * Chamado pelo cron do Supabase (pg_cron + pg_net, de hora em hora) e
   * pelo cron diário da Vercel como redundância (GET/POST),
   * sempre com Authorization: Bearer <CRON_SECRET>. Falhas por item vão no
   * corpo da resposta; 503 indica configuração ausente.
   */
  reconcile: RequestHandler = async (_request, response, next) => {
    try {
      if (!this.reconcileService) { response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Reconciliação não configurada' } }); return; }
      const itemIds = configuredItemIds();
      if (itemIds.length === 0) {
        console.error('PLUGGY_ITEM_IDS não configurado; reconciliação ignorada');
        response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'PLUGGY_ITEM_IDS não configurado' } });
        return;
      }
      const logId = await this.repository.log('cron/reconcile', null, { item_ids: itemIds }).catch(() => null);
      const results = await this.reconcileService.reconcile(itemIds);
      const failed = results.some((result) => result.outcome === 'error');
      if (logId !== null) await this.repository.logStatus(logId, failed ? 'failed' : 'completed').catch(() => undefined);
      const resumo = {
        itens: results.map(({ item_id, outcome }) => ({ item_id, outcome })),
        sincronizados: results.filter(({ outcome }) => ['updated', 'skipped_too_soon', 'managed_externally'].includes(outcome)).length,
        falhas: results.filter(({ outcome }) => outcome === 'error' || outcome === 'needs_attention').length,
        ignorados: results.filter(({ outcome }) => outcome === 'pending').length
      };
      try {
        const resumoId = await this.repository.log('cron/reconcile-summary', null, resumo);
        await this.repository.logStatus(resumoId, resumo.falhas > 0 ? 'failed' : 'completed');
      } catch {
        registrarLog('aviso', 'Falha ao registrar resumo da reconciliação', {
          rota: '/cron/reconcile', evento: 'cron/reconcile-summary'
        });
      }
      response.json({ ok: !failed, itens: results });
    } catch (error) { next(error); }
  };
  webhook: RequestHandler = async (request, response, next) => {
    try {
      const parsed = webhookSchema.safeParse(request.body);
      if (!parsed.success
        || ((relevantEvents.has(parsed.data.event) || deletedEvents.has(parsed.data.event))
          && !z.string().uuid().safeParse(parsed.data.itemId).success)
        || (parsed.data.event === 'transactions/deleted' && !parsed.data.transactionIds)) throw new BadRequest('Payload inválido');
      const payload = parsed.data;
      if (relevantEvents.has(payload.event) || deletedEvents.has(payload.event) || payload.event === 'item/error') {
        response.locals.evento = payload.event;
        response.locals.item = payload.itemId;
      }
      if (payload.clientId && payload.clientId !== process.env.PLUGGY_CLIENT_ID) { response.status(403).json({ erro: { codigo: 'forbidden', mensagem: 'Forbidden' } }); return; }
      const logId = await this.repository.log(payload.event, payload.itemId ?? null, payload);
      try {
        if (relevantEvents.has(payload.event)) {
          const itemId = payload.itemId!;
          if (this.webhookSyncsEmAndamento.has(itemId)) {
            // Retry/entrega duplicada enquanto o sync deste item ainda roda
            // nesta instância (issue #4): não inicia um segundo sync nem
            // sobrescreve a saúde; responde 200 para a Pluggy não reenviar.
            await this.repository.logStatus(logId, 'ignored');
          } else {
            this.webhookSyncsEmAndamento.add(itemId);
            try {
              // item/created é o backfill inicial de um item novo: completo.
              // Os demais eventos sincronizam só a janela recente, para o
              // request caber no tempo que a Pluggy espera (~10s).
              const dateFrom = payload.event === 'item/created'
                ? undefined
                : dataInicialJanela(JANELA_WEBHOOK_DIAS, this.agora());
              try {
                await this.sync.syncItem(itemId, dateFrom);
              } catch (error) {
                await this.health.record({
                  itemId, status: 'error', fonte: 'webhook',
                  pluggyStatus: payload.status ?? null,
                  detalhe: error instanceof Error ? error.message : 'Falha ao sincronizar via webhook'
                });
                throw error;
              }
              await this.health.record({
                itemId, status: 'ok', detalhe: null,
                pluggyStatus: payload.status ?? null, sincronizou: true, fonte: 'webhook'
              });
              await this.repository.logStatus(logId, 'completed');
            } finally {
              this.webhookSyncsEmAndamento.delete(itemId);
            }
          }
        } else if (payload.event === 'transactions/deleted') {
          // Exclusão na Pluggy (issue #11): tombstone em lote, restrito ao
          // item, sem sync e sem tocar a saúde. Id desconhecido ou já
          // excluído é no-op. Sem a migração 009 isto lança, o evento é
          // registrado como failed e a Pluggy reenvia.
          const externalIds = [...new Set(payload.transactionIds!)];
          await this.repository.markDeleted(payload.itemId!, externalIds, 'webhook', this.agora().toISOString());
          await this.repository.logStatus(logId, 'completed');
        } else if (payload.event === 'item/deleted') {
          // Item excluído na Pluggy (issue #11): o histórico fica (é o
          // passado do orçamento); só registra saúde como erro, o que
          // dispara o alerta existente no polling.
          await this.health.record({
            itemId: payload.itemId!,
            status: 'error',
            detalhe: 'Item excluído na Pluggy: histórico mantido; remova o item de PLUGGY_ITEM_IDS ou reconecte o item.',
            pluggyStatus: payload.status ?? null,
            fonte: 'webhook'
          });
          await this.repository.logStatus(logId, 'completed');
        } else if (payload.event.includes('error') && payload.itemId
          && z.string().uuid().safeParse(payload.itemId).success) {
          // item/error e afins (issue #2): registra o estado em vez de
          // ignorar. Erros de login/MFA são needs_attention (só o usuário
          // resolve no portal); os demais são error.
          const code = payload.error?.code ?? '';
          const detail = payload.error?.message ?? `Evento ${payload.event} da Pluggy`;
          await this.health.record({
            itemId: payload.itemId,
            status: NEEDS_ATTENTION_HINT.test(`${code} ${payload.status ?? ''}`) ? 'needs_attention' : 'error',
            detalhe: code ? `${code}: ${detail}` : detail,
            pluggyStatus: payload.status ?? null,
            fonte: 'webhook'
          });
          await this.repository.logStatus(logId, 'completed');
        } else {
          // Evento desconhecido: fica registrado em webhook_events como
          // ignorado, sem tocar o estado de saúde (não sobrescrever um
          // needs_attention conhecido com "desconhecido").
          await this.repository.logStatus(logId, 'ignored');
        }
      } catch (error) {
        await this.repository.logStatus(logId, 'failed');
        throw error;
      }
      response.status(200).json({ ok: true });
    } catch (error) { next(error); }
  };
  /**
   * Saúde dos itens da Pluggy (issue #2): estado persistido de cada item,
   * desde quando, última sincronização ok, falhas consecutivas e ação
   * recomendada. Sem a tabela da migração 005, responde 503 explicando.
   */
  itemHealth: RequestHandler = async (_request, response, _next) => {
    try {
      response.json(await this.health.health(configuredItemIds()));
    } catch (error) {
      console.error('Saúde dos itens indisponível (migração 005 aplicada?)', error instanceof Error ? error.message : 'erro desconhecido');
      response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Saúde dos itens indisponível; verifique as migrações 005/006 no Supabase.' } });
    }
  };
  /**
   * Saldos das contas dos itens configurados (escopo contas:ler).
   * Itens Meu Pluggy: saldo da última atualização do portal (24h ou
   * sync manual), não tempo real. Falha em um item não derruba os
   * outros (vem como `erro` no item).
   */
  accountBalances: RequestHandler = async (_request, response, _next) => {
    if (!this.saldosService) {
      response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'Consulta de saldos não configurada no servidor' } });
      return;
    }
    const itemIds = configuredItemIds();
    if (itemIds.length === 0) {
      response.status(503).json({ erro: { codigo: 'temporarily_unavailable', mensagem: 'PLUGGY_ITEM_IDS não configurado' } });
      return;
    }
    response.json(await this.saldosService.saldos(itemIds));
  };
  reviewPending: RequestHandler = async (_request, response, next) => {
    try {
      response.json({ pendentes: await this.review.pending() });
    } catch (error) { next(error); }
  };
  reviewConfirm: RequestHandler = async (request, response, next) => {
    try {
      const body = z.object({
        chave_tipo: z.enum(['documento', 'estabelecimento']),
        chave: z.string().min(1).max(200),
        categoria: z.enum(categories),
        nome_exibicao: z.string().max(200).nullish()
      }).parse(request.body);
      const entry = await this.review.confirm(body);
      response.json({ ok: true, memoria: entry });
    } catch (error) { next(error instanceof z.ZodError ? new BadRequest('Payload inválido') : error); }
  };
}

/** Estado manual no formato da resposta, instante em America/Sao_Paulo. */
function estadoResposta(transacao: {
  id: string;
  categoria: string;
  categoria_manual: boolean;
  categoria_manual_em: string | null;
}): object {
  return {
    id: transacao.id,
    categoria: transacao.categoria,
    categoria_manual: transacao.categoria_manual,
    categoria_manual_em: transacao.categoria_manual_em
      ? saoPauloTime(transacao.categoria_manual_em) : null
  };
}

/** Erro de negócio da correção no envelope padrão; resto sobe. */
function responderCorrecaoManual(
  error: unknown,
  response: Parameters<RequestHandler>[1],
  next: Parameters<RequestHandler>[2]
): void {
  if (error instanceof CorrecaoManualError) {
    response.status(error.status).json({
      erro: { codigo: error.codigo, mensagem: error.message }
    });
    return;
  }
  next(error);
}
