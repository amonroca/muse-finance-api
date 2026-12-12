import { RequestHandler } from 'express';
import { z } from 'zod';
import { FinanceRepository } from '../repositories/finance';
import { BadRequest, pageResponse, parsePageQuery } from '../services/pagination';
import { SyncService } from '../services/sync';
import { ReviewService } from '../services/review';
import { categories } from '../types/domain';

const webhookSchema = z.object({ event: z.string().min(1).max(100), itemId: z.string().min(1).max(256).optional(), clientId: z.string().optional() }).passthrough();
const relevantEvents = new Set(['item/created', 'item/updated', 'transactions/created', 'transactions/updated']);

export class FinanceController {
  private readonly review: ReviewService;
  constructor(private readonly repository: FinanceRepository, private readonly sync: SyncService) {
    this.review = new ReviewService(repository);
  }
  list: RequestHandler = async (request, response, next) => {
    try {
      const query = parsePageQuery(request.query);
      const recent = query.since === null && query.cursorTime === null;
      const rows = await this.repository.list({ ...query, limit: query.limit + (recent ? 0 : 1) });
      response.json(pageResponse(rows, query));
    } catch (error) { next(error); }
  };
  manualSync: RequestHandler = async (request, response, next) => {
    try {
      const itemId = z.string().uuid().parse(request.params.itemId);
      const total = await this.sync.syncItem(itemId);
      response.json({ item_id: itemId, transacoes_processadas: total });
    } catch (error) { next(error instanceof z.ZodError ? new BadRequest('itemId inválido') : error); }
  };
  webhook: RequestHandler = async (request, response, next) => {
    try {
      const parsed = webhookSchema.safeParse(request.body);
      if (!parsed.success || (relevantEvents.has(parsed.data.event) && !z.string().uuid().safeParse(parsed.data.itemId).success)) throw new BadRequest('Payload inválido');
      const payload = parsed.data;
      if (payload.clientId && payload.clientId !== process.env.PLUGGY_CLIENT_ID) { response.status(403).json({ error: 'Forbidden' }); return; }
      const logId = await this.repository.log(payload.event, payload.itemId ?? null, payload);
      try {
        if (relevantEvents.has(payload.event)) {
          await this.sync.syncItem(payload.itemId!);
          await this.repository.logStatus(logId, 'completed');
        } else await this.repository.logStatus(logId, 'ignored');
      } catch (error) {
        await this.repository.logStatus(logId, 'failed');
        throw error;
      }
      response.status(200).json({ ok: true });
    } catch (error) { next(error); }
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
