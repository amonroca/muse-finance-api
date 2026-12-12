import { ContaIgnorada, PluggyClient, PluggyError, PluggyItemStatus } from './pluggy';
import { dataInicialJanela, JANELA_RECONCILIACAO_DIAS, SyncService } from './sync';
import { ItemHealthService } from './item-health';
import { registrarLog } from './log';

export type ReconcileOutcome =
  | 'updated'            // atualização concluída e transações sincronizadas
  | 'skipped_too_soon'   // Pluggy recusou por intervalo mínimo (409); sincronizou o que já havia
  | 'managed_externally' // item Meu Pluggy: update via API não permitido; sincronizou o que já havia
  | 'pending'            // ainda UPDATING ao fim do orçamento de espera; o webhook item/updated sincroniza depois
  | 'needs_attention'    // MFA/credenciais: só o usuário resolve (portal Meu Pluggy / Pluggy Connect)
  | 'error';             // falha inesperada neste item; os demais continuam

export interface ReconcileItemResult {
  item_id: string;
  outcome: ReconcileOutcome;
  status: string | null;
  execution_status: string | null;
  transacoes_processadas: number | null;
  contas_ignoradas: { quantidade: number; contas: ContaIgnorada[] } | null;
  error: string | null;
}

export interface ReconcileOptions {
  /** Registro de saúde dos itens (issue #2); opcional para testes/legado. */
  health?: ItemHealthService;
  /** Tempo máximo total aguardando itens saírem de UPDATING (a função Vercel tem 60s). */
  waitBudgetMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const NEEDS_ATTENTION = new Set(['WAITING_USER_INPUT', 'LOGIN_ERROR', 'INVALID_CREDENTIALS']);

/**
 * Itens criados dentro do Meu Pluggy não aceitam update via API
 * (issue #31): o PATCH responde 400 MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED.
 * O Meu Pluggy atualiza as conexões originais a cada 24h (ou manualmente
 * no portal) e o item proxy reflete — não é erro nem ação do usuário.
 * Reconhece pelo código quando disponível, com fallback para a mensagem
 * (a resposta real nem sempre traz o código).
 */
export function isMeuPluggyManaged(error: unknown): boolean {
  return error instanceof PluggyError
    && (error.code === 'MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED'
      || /MeuPluggy item can'?t be updated/i.test(error.message));
}

export const MANAGED_EXTERNALLY_DETAIL =
  'Item gerenciado pelo Meu Pluggy: atualização automática a cada 24h pelo portal (ou manual); a reconciliação apenas coleta as transações já disponíveis.';

/**
 * Reconciliação periódica (issue #1): pede à Pluggy a atualização de cada item
 * configurado — o equivalente agendado da sincronização manual no portal Meu
 * Pluggy — aguarda a coleta terminar dentro de um orçamento de tempo e
 * sincroniza as transações reaproveitando o SyncService. Um item que falha,
 * pede MFA ou está no intervalo mínimo não impede os demais.
 */
export class ReconcileService {
  constructor(
    private readonly pluggy: PluggyClient,
    private readonly sync: SyncService,
    private readonly options: ReconcileOptions = {}
  ) {}

  async reconcile(itemIds: string[]): Promise<ReconcileItemResult[]> {
    const waitBudgetMs = this.options.waitBudgetMs ?? 40_000;
    const deadline = this.now() + waitBudgetMs;
    const results: ReconcileItemResult[] = [];
    for (const itemId of itemIds) {
      const result = await this.reconcileItem(itemId, deadline);
      results.push(result);
      await this.recordHealth(result);
    }
    return results;
  }

  /** Alimenta o estado de saúde (issue #2); nunca quebra a reconciliação. */
  private async recordHealth(result: ReconcileItemResult): Promise<void> {
    if (!this.options.health) return;
    const sincronizou = result.outcome === 'updated'
      || result.outcome === 'skipped_too_soon'
      || result.outcome === 'managed_externally';
    const status = result.outcome === 'updated' || result.outcome === 'skipped_too_soon'
      ? 'ok'
      : result.outcome === 'pending'
        ? 'updating'
        : result.outcome;
    await this.options.health.record({
      itemId: result.item_id,
      status,
      detalhe: result.outcome === 'managed_externally' ? MANAGED_EXTERNALLY_DETAIL : result.error,
      pluggyStatus: result.status,
      sincronizou,
      fonte: 'reconcile'
    });
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private async sleep(ms: number): Promise<void> {
    if (this.options.sleep) return this.options.sleep(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async reconcileItem(itemId: string, deadline: number): Promise<ReconcileItemResult> {
    const base: ReconcileItemResult = {
      item_id: itemId, outcome: 'error', status: null, execution_status: null,
      transacoes_processadas: null, contas_ignoradas: null, error: null
    };
    let item: PluggyItemStatus;
    let skippedTooSoon = false;
    let managedExternally = false;
    try {
      item = await this.pluggy.requestItemUpdate(itemId);
    } catch (error) {
      if (isMeuPluggyManaged(error)) {
        // Item Meu Pluggy (issue #31): update via API não é permitido e
        // não há ação do usuário que mude isso. Segue para sincronizar as
        // transações que o Meu Pluggy já coletou (atualização de 24h ou
        // manual no portal) — é a coleta que dá frescor ao fluxo.
        managedExternally = true;
        try {
          item = await this.pluggy.itemStatus(itemId);
        } catch (statusError) {
          return { ...base, error: message(statusError) };
        }
      } else if (error instanceof PluggyError && error.status === 409) {
        // Intervalo mínimo entre atualizações ainda não passou: não é falha.
        // Ainda assim sincroniza o que a Pluggy já coletou, caso um webhook
        // tenha sido perdido — é o papel da reconciliação.
        skippedTooSoon = true;
        try {
          item = await this.pluggy.itemStatus(itemId);
        } catch (statusError) {
          return { ...base, error: message(statusError) };
        }
      } else if (error instanceof PluggyError && error.status === 400) {
        // Ex.: parâmetro de MFA exigido para iniciar a atualização.
        registrarLog('erro', 'Item precisa de ação do usuário', { rota: '/cron/reconcile', item: itemId, evento: 'reconcile/atualizacao' });
        return { ...base, outcome: 'needs_attention', error: error.message };
      } else {
        registrarLog('erro', 'Falha ao pedir atualização do item', { rota: '/cron/reconcile', item: itemId, evento: 'reconcile/atualizacao' });
        return { ...base, error: message(error) };
      }
    }

    try {
      while (item.status === 'UPDATING' && this.now() < deadline) {
        await this.sleep(Math.min(this.options.pollIntervalMs ?? 3_000, Math.max(0, deadline - this.now())));
        item = await this.pluggy.itemStatus(itemId);
      }
    } catch (error) {
      registrarLog('erro', 'Falha ao acompanhar o item', { rota: '/cron/reconcile', item: itemId, evento: 'reconcile/acompanhamento' });
      return { ...base, status: item.status, execution_status: item.executionStatus ?? null, error: message(error) };
    }

    const result: ReconcileItemResult = {
      ...base, status: item.status, execution_status: item.executionStatus ?? null
    };
    if (item.status === 'UPDATING') {
      // A coleta continua na Pluggy; quando terminar, o webhook item/updated
      // dispara a sincronização pelo caminho existente.
      return { ...result, outcome: 'pending' };
    }
    if (NEEDS_ATTENTION.has(item.status)) {
      registrarLog('erro', 'Item precisa de ação do usuário', { rota: '/cron/reconcile', item: itemId, evento: 'reconcile/estado' });
      return { ...result, outcome: 'needs_attention', error: item.error?.message ?? `Item em ${item.status}` };
    }
    // UPDATED, OUTDATED (coleta parcial/com erro recuperável), 409 ou item
    // Meu Pluggy: sincroniza o que estiver disponível; upserts tornam
    // isso idempotente. Janela de 90 dias (issue #4): mais ampla que a do
    // webhook (45), como rede de segurança, sem paginar o histórico todo
    // a cada hora — o sync manual continua completo.
    const contasIgnoradas: ContaIgnorada[] = [];
    try {
      const dateFrom = dataInicialJanela(JANELA_RECONCILIACAO_DIAS, new Date(this.now()));
      result.transacoes_processadas = await this.sync.syncItem(itemId, dateFrom, undefined, contasIgnoradas);
      result.contas_ignoradas = { quantidade: contasIgnoradas.length, contas: contasIgnoradas };
      result.outcome = managedExternally
        ? 'managed_externally'
        : skippedTooSoon ? 'skipped_too_soon' : 'updated';
      return result;
    } catch (error) {
      registrarLog('erro', 'Falha ao sincronizar o item', { rota: '/cron/reconcile', item: itemId, evento: 'reconcile/sincronizacao' });
      return { ...result, outcome: 'error', error: message(error) };
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'unexpected error';
}

/** Lê PLUGGY_ITEM_IDS (UUIDs separados por vírgula). Retorna [] se ausente/inválido. */
export function configuredItemIds(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.PLUGGY_ITEM_IDS?.trim();
  if (!raw) return [];
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return raw.split(',').map((value) => value.trim()).filter((value) => uuid.test(value));
}
