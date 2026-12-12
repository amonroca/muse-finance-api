/**
 * Saúde dos itens da Pluggy (issue #2).
 *
 * Motivação real (12/12/2026): a reconciliação horária rodou 11 vezes
 * durante a noite e os dois itens responderam "precisa de ação do
 * usuário" em todas — mas isso só existia nos logs de erro da Vercel.
 * Nenhum sinal chegou ao usuário e as transações pararam em silêncio.
 *
 * Este serviço persiste o estado de cada item (sql/005), alimentado por
 * todas as fontes existentes — reconciliação, webhooks e sync manual — e
 * expõe a leitura em GET /saude/itens. A transição para
 * needs_attention/error gera um registro distinto em webhook_events
 * (event_type 'item/health-alert') e um log de erro estruturado, uma
 * única vez por transição: permanecer no estado só incrementa o
 * contador de falhas consecutivas, sem repetir o alerta a cada hora.
 * A volta para ok registra 'item/health-recovered' e zera o contador.
 *
 * Degradação graciosa: sem a tabela da migração 005, registrar saúde
 * nunca quebra reconcile/sync/webhook (warning uma vez por instância);
 * só o endpoint de leitura responde 503 explicando a migração pendente.
 */

import { registrarLog } from './log';

export type ItemHealthStatus =
  | 'ok'
  | 'managed_externally' // item Meu Pluggy: update é do portal (24h), estado normal (issue #31)
  | 'needs_attention'
  | 'error'
  | 'updating'
  | 'desconhecido';

export interface ItemHealthRecord {
  item_id: string;
  status: ItemHealthStatus;
  /** Detalhe/erro mais recente, em linguagem acionável. */
  detalhe: string | null;
  /** Status cru reportado pela Pluggy (UPDATED, WAITING_USER_INPUT...), quando houver. */
  pluggy_status: string | null;
  ultima_verificacao: string;
  ultima_sincronizacao_ok: string | null;
  /** Desde quando o item está no status atual. */
  estado_desde: string;
  falhas_consecutivas: number;
}

export type ItemHealthSource = 'reconcile' | 'webhook' | 'sync_manual';

export interface ItemHealthObservation {
  itemId: string;
  status: ItemHealthStatus;
  detalhe?: string | null;
  pluggyStatus?: string | null;
  /** true quando esta observação concluiu uma sincronização de transações. */
  sincronizou?: boolean;
  fonte: ItemHealthSource;
}

/** Persistência do estado (implementada por FinanceRepository). */
export interface ItemHealthStore {
  getItemHealth(itemId: string): Promise<ItemHealthRecord | null>;
  upsertItemHealth(record: ItemHealthRecord): Promise<void>;
  listItemHealth(): Promise<ItemHealthRecord[]>;
  log(eventType: string, itemId: string | null, payload: unknown): Promise<number>;
  logStatus(id: number, status: 'completed' | 'ignored' | 'failed'): Promise<void>;
}

const FAILURE = new Set<ItemHealthStatus>(['needs_attention', 'error']);
export const LIMITE_VERIFICACAO_MS = 2 * 60 * 60 * 1000;

/** Ação recomendada por status — o que o usuário faz para destravar. */
export function recommendedAction(status: ItemHealthStatus | 'stale'): string {
  switch (status) {
    case 'ok':
      return 'Nenhuma ação necessária.';
    case 'managed_externally':
      return 'Nenhuma ação necessária: item gerenciado pelo Meu Pluggy, atualizado automaticamente a cada 24h pelo portal (ou manualmente lá); a reconciliação apenas coleta as transações já disponíveis.';
    case 'updating':
      return 'Coleta em andamento na Pluggy; aguardar a próxima reconciliação.';
    case 'needs_attention':
      return 'Reautenticar o item no portal Meu Pluggy (a conexão com o banco pede confirmação/MFA); depois disso a reconciliação horária volta a coletar sozinha.';
    case 'error':
      return 'Verificar o item no portal Meu Pluggy e os logs da API; se persistir, reconectar o item.';
    case 'desconhecido':
      return 'Sem verificação registrada ainda; aguardar a próxima reconciliação.';
    case 'stale':
      return 'Verificar a reconciliação e os logs da API; a última verificação está desatualizada.';
  }
}

export interface ItemHealthView extends Omit<ItemHealthRecord, 'status' | 'ultima_verificacao' | 'estado_desde'> {
  status: ItemHealthStatus | 'stale';
  ultima_verificacao: string | null;
  estado_desde: string | null;
  acao_recomendada: string;
}

export class ItemHealthService {
  private warnedMissingTable = false;

  constructor(
    private readonly store: ItemHealthStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  /**
   * Registra uma observação de estado. Nunca lança: saúde é observabilidade,
   * não pode derrubar reconcile, sync ou webhook (ex.: migração 005 ainda
   * não aplicada).
   */
  async record(observation: ItemHealthObservation): Promise<void> {
    try {
      const previous = await this.store.getItemHealth(observation.itemId);
      const nowIso = this.now().toISOString();
      const sameState = previous?.status === observation.status;
      const record: ItemHealthRecord = {
        item_id: observation.itemId,
        status: observation.status,
        detalhe: observation.detalhe ?? (sameState ? previous?.detalhe ?? null : null),
        pluggy_status: observation.pluggyStatus ?? (sameState ? previous?.pluggy_status ?? null : null),
        ultima_verificacao: nowIso,
        ultima_sincronizacao_ok: observation.sincronizou
          ? nowIso
          : previous?.ultima_sincronizacao_ok ?? null,
        estado_desde: sameState && previous ? previous.estado_desde : nowIso,
        falhas_consecutivas: FAILURE.has(observation.status)
          ? (previous?.falhas_consecutivas ?? 0) + 1
          : observation.status === 'ok' || observation.status === 'managed_externally'
            ? 0
            : previous?.falhas_consecutivas ?? 0
      };
      await this.store.upsertItemHealth(record);

      const enteredFailure = FAILURE.has(observation.status) && !sameState;
      // Sair de uma falha para ok ou managed_externally é recuperação:
      // o item Meu Pluggy que estava em needs_attention por alarme falso
      // (issue #31) volta ao normal sem ação do usuário.
      const recovered = (observation.status === 'ok' || observation.status === 'managed_externally')
        && previous !== null
        && FAILURE.has(previous.status);
      if (enteredFailure) {
        // Alerta de transição: uma vez por entrada no estado, com registro
        // distinto em webhook_events — não uma linha igual às outras a
        // cada hora. Permanecer no estado só sobe o contador.
        registrarLog('erro', 'Saúde do item em falha', { item: observation.itemId, evento: 'item/health-alert' });
        await this.logTransition('item/health-alert', record, previous?.status ?? null, observation.fonte);
      } else if (recovered) {
        console.info(`Saúde do item ${observation.itemId}: recuperado (${previous.status} -> ${observation.status}) [fonte: ${observation.fonte}]`);
        await this.logTransition('item/health-recovered', record, previous.status, observation.fonte);
      }
    } catch (error) {
      if (!this.warnedMissingTable) {
        this.warnedMissingTable = true;
        console.warn(
          'Saúde dos itens indisponível (migrações 005/006 aplicadas?); seguindo sem registrar estado:',
          error instanceof Error ? error.message : 'erro desconhecido'
        );
      }
    }
  }

  private async logTransition(
    eventType: 'item/health-alert' | 'item/health-recovered',
    record: ItemHealthRecord,
    from: ItemHealthStatus | null,
    fonte: ItemHealthSource
  ): Promise<void> {
    try {
      const logId = await this.store.log(eventType, record.item_id, {
        de: from,
        para: record.status,
        detalhe: record.detalhe,
        pluggy_status: record.pluggy_status,
        falhas_consecutivas: record.falhas_consecutivas,
        estado_desde: record.estado_desde,
        fonte
      });
      await this.store.logStatus(logId, 'completed');
    } catch {
      // O estado já foi persistido e o log de erro já saiu; falhar o
      // registro do alerta não pode derrubar quem chamou.
    }
  }

  /** Leitura para GET /saude/itens. Lança se a tabela não existir (503 no controller). */
  async health(itemIds: string[] = []): Promise<{ ok: boolean; itens: ItemHealthView[] }> {
    const records = await this.store.listItemHealth();
    const itens: ItemHealthView[] = records.map((record) => {
      const verificadoEm = Date.parse(record.ultima_verificacao);
      const stale = !Number.isFinite(verificadoEm) || this.now().getTime() - verificadoEm > LIMITE_VERIFICACAO_MS;
      const status = stale
        ? 'stale' : record.status;
      const acaoRecomendada = stale && FAILURE.has(record.status)
        ? recommendedAction(record.status)
        : recommendedAction(status);
      return { ...record, status, acao_recomendada: acaoRecomendada };
    });
    const existentes = new Set(records.map((record) => record.item_id.toLowerCase()));
    for (const itemId of itemIds) {
      if (existentes.has(itemId.toLowerCase())) continue;
      existentes.add(itemId.toLowerCase());
      itens.push({
        item_id: itemId, status: 'desconhecido', detalhe: null, pluggy_status: null,
        ultima_verificacao: null, ultima_sincronizacao_ok: null, estado_desde: null,
        falhas_consecutivas: 0, acao_recomendada: recommendedAction('desconhecido')
      });
    }
    itens.sort((a, b) => a.item_id.localeCompare(b.item_id));
    return { ok: itens.every((item) => item.status !== 'stale' && item.status !== 'desconhecido' && !FAILURE.has(item.status)), itens };
  }
}

/** Status cru da Pluggy -> status de saúde. */
export function healthStatusFromPluggy(status: string | null | undefined): ItemHealthStatus {
  switch (status) {
    case 'UPDATED':
      return 'ok';
    case 'UPDATING':
      return 'updating';
    case 'WAITING_USER_INPUT':
    case 'LOGIN_ERROR':
    case 'INVALID_CREDENTIALS':
      return 'needs_attention';
    case 'OUTDATED':
      // Coleta parcial/com erro recuperável: sincroniza o que houver,
      // mas não é "ok" — merece visibilidade sem virar alerta de ação.
      return 'error';
    default:
      return 'desconhecido';
  }
}
