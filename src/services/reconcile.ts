import { PluggyClient, PluggyError, PluggyItemStatus } from './pluggy';
import { SyncService } from './sync';
import { ItemHealthService } from './item-health';

export type ReconcileOutcome =
  | 'updated'          // atualização concluída e transações sincronizadas
  | 'skipped_too_soon' // Pluggy recusou por intervalo mínimo (409); sincronizou o que já havia
  | 'pending'          // ainda UPDATING ao fim do orçamento de espera; o webhook item/updated sincroniza depois
  | 'needs_attention'  // MFA/credenciais: só o usuário resolve (portal Meu Pluggy / Pluggy Connect)
  | 'error';           // falha inesperada neste item; os demais continuam

export interface ReconcileItemResult {
  item_id: string;
  outcome: ReconcileOutcome;
  status: string | null;
  execution_status: string | null;
  transacoes_processadas: number | null;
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
    const status = result.outcome === 'updated' || result.outcome === 'skipped_too_soon'
      ? 'ok'
      : result.outcome === 'pending'
        ? 'updating'
        : result.outcome;
    await this.options.health.record({
      itemId: result.item_id,
      status,
      detalhe: result.error,
      pluggyStatus: result.status,
      sincronizou: result.outcome === 'updated' || result.outcome === 'skipped_too_soon',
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
      transacoes_processadas: null, error: null
    };
    let item: PluggyItemStatus;
    let skippedTooSoon = false;
    try {
      item = await this.pluggy.requestItemUpdate(itemId);
    } catch (error) {
      if (error instanceof PluggyError && error.status === 409) {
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
        console.error(`Reconciliação: item ${itemId} precisa de ação do usuário (${error.code ?? error.status})`);
        return { ...base, outcome: 'needs_attention', error: error.message };
      } else {
        console.error(`Reconciliação: falha ao pedir atualização do item ${itemId}: ${message(error)}`);
        return { ...base, error: message(error) };
      }
    }

    try {
      while (item.status === 'UPDATING' && this.now() < deadline) {
        await this.sleep(Math.min(this.options.pollIntervalMs ?? 3_000, Math.max(0, deadline - this.now())));
        item = await this.pluggy.itemStatus(itemId);
      }
    } catch (error) {
      console.error(`Reconciliação: falha ao acompanhar o item ${itemId}: ${message(error)}`);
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
      console.error(`Reconciliação: item ${itemId} em ${item.status}; requer ação do usuário no portal Meu Pluggy`);
      return { ...result, outcome: 'needs_attention', error: item.error?.message ?? `Item em ${item.status}` };
    }
    // UPDATED, OUTDATED (coleta parcial/com erro recuperável) ou 409:
    // sincroniza o que estiver disponível; upserts tornam isso idempotente.
    try {
      result.transacoes_processadas = await this.sync.syncItem(itemId);
      result.outcome = skippedTooSoon ? 'skipped_too_soon' : 'updated';
      return result;
    } catch (error) {
      console.error(`Reconciliação: falha ao sincronizar o item ${itemId}: ${message(error)}`);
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
