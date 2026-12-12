import { supabase } from '../db/supabase';
import {
  CategoriaManualEstado, CategoriaManualFonte, Category, CnpjCacheEntry,
  CorrecaoManual, DeletedTransaction, MemoryEntry, PaymentMethod, Rule, Transaction
} from '../types/domain';
import type { TransacaoCorrecaoManual } from '../services/categoria-manual';
import type {
  FormaEstabelecimentoCursor, FormaEstabelecimentoRow
} from '../services/reclassify-forma-estabelecimento';
import type {
  CategoriasCursor, CategoriasRow
} from '../services/reclassify-categorias';
import { OAuthTokenRecord } from '../services/oauth';
import { ItemHealthRecord } from '../services/item-health';

export interface PageQuery { since: string | null; cursorTime: string | null; cursorId: string | null; limit: number }

/** Valores detalhados de forma_pagamento da issue #10 (migração 010). */
const FORMAS_DETALHADAS = new Set(['boleto', 'ted', 'tarifa', 'saque', 'convenio']);

export class FinanceRepository {
  private warnedFormaPagamento = false;
  private warnedCategoriaManual = false;
  async rules(): Promise<Rule[]> {
    const { data, error } = await supabase().from('categorization_rules').select('*').eq('active', true).order('priority').order('id');
    if (error) throw error;
    return data as Rule[];
  }
  /**
   * Upsert do sync (issue #17, fase 1): via RPC
   * upsert_muse_transactions (sql/011), que preserva a categoria de
   * linha com correção manual e atualiza todos os outros campos,
   * atomicamente no banco. Sem a migração 011, degrada para o upsert
   * antigo com warning único — o sync não quebra, só a proteção ainda
   * não vale. Nos dois caminhos, a degradação da forma detalhada
   * (issue #10, check da migração 010) continua funcionando.
   */
  async upsert(transactions: Transaction[]): Promise<void> {
    for (let index = 0; index < transactions.length; index += 100) {
      const batch = transactions.slice(index, index + 100);
      const error = await this.upsertBatchViaRpc(batch);
      if (!error) continue;
      if (this.rpcAusente(error)) {
        if (!this.warnedCategoriaManual) {
          this.warnedCategoriaManual = true;
          console.warn(
            'RPC upsert_muse_transactions indisponível (migração 011 aplicada?); '
            + 'sync seguindo sem a proteção de categoria manual até a migração rodar'
          );
        }
        await this.upsertBatchViaTabela(batch);
        continue;
      }
      if (!this.degradarForma(batch, error)) throw error;
      const retryError = await this.upsertBatchViaRpc(this.batchFormaDegradada(batch));
      if (!retryError) continue;
      if (this.rpcAusente(retryError)) {
        await this.upsertBatchViaTabela(this.batchFormaDegradada(batch));
        continue;
      }
      throw retryError;
    }
  }
  /** Erro do PostgREST/Postgres quando a função RPC ainda não existe. */
  private rpcAusente(error: { code?: string; message?: string }): boolean {
    return error.code === 'PGRST202' || error.code === '42883'
      || (typeof error.message === 'string'
        && error.message.includes('upsert_muse_transactions')
        && /does not exist|could not find/i.test(error.message));
  }
  /**
   * Degradação graciosa (issue #10): se a migração 010 ainda não
   * rodou, o check antigo rejeita as formas detalhadas com 23514.
   * Em vez de quebrar o sync inteiro, o lote é regravado com essas
   * transações como `debito` (o comportamento anterior); quando a
   * migração rodar, o próximo sync corrige os valores. A mensagem do
   * erro não é logada: ela pode conter a linha rejeitada.
   */
  private degradarForma(batch: Transaction[], error: { code?: string }): boolean {
    const degradar = error.code === '23514'
      && batch.some((transaction) => FORMAS_DETALHADAS.has(transaction.forma_pagamento));
    if (degradar && !this.warnedFormaPagamento) {
      this.warnedFormaPagamento = true;
      console.warn(
        'forma_pagamento detalhada rejeitada pelo banco (migração 010 aplicada?); '
        + 'gravando como debito até a migração rodar'
      );
    }
    return degradar;
  }
  private batchFormaDegradada(batch: Transaction[]): Transaction[] {
    return batch.map((transaction) => FORMAS_DETALHADAS.has(transaction.forma_pagamento)
      ? { ...transaction, forma_pagamento: 'debito' as const }
      : transaction);
  }
  private async upsertBatchViaRpc(
    batch: Transaction[]
  ): Promise<{ code?: string; message?: string } | null> {
    // Só os campos do sync vão no payload: marcador manual e tombstone
    // nunca são escritos por aqui, mesmo se a linha lida os trouxer.
    const payload = batch.map(({
      categoria_manual: _manual, categoria_manual_em: _manualEm,
      categoria_manual_desfeita_em: _desfeitaEm,
      categoria_manual_fonte: _manualFonte,
      excluida_em: _excluida, restaurada_em: _restaurada,
      exclusao_fonte: _fonte, ...camposSync
    }) => camposSync);
    const { error } = await supabase().rpc('upsert_muse_transactions', {
      p_transacoes: payload
    });
    return error;
  }
  /** Caminho antigo, só enquanto a migração 011 não rodou. */
  private async upsertBatchViaTabela(batch: Transaction[]): Promise<void> {
    const { error } = await supabase().from('transactions').upsert(batch, { onConflict: 'id' });
    if (!error) return;
    if (!this.degradarForma(batch, error)) throw error;
    const { error: retryError } = await supabase().from('transactions').upsert(
      this.batchFormaDegradada(batch),
      { onConflict: 'id' }
    );
    if (retryError) throw retryError;
  }
  async transactionsByIds(ids: string[]): Promise<Transaction[]> {
    const result: Transaction[] = [];
    for (let index = 0; index < ids.length; index += 100) {
      const { data, error } = await supabase().from('transactions').select('*').in('id', ids.slice(index, index + 100));
      if (error) throw error;
      result.push(...data as Transaction[]);
    }
    return result;
  }
  async list(query: PageQuery): Promise<Transaction[]> {
    const { data, error } = await supabase().rpc('list_muse_transactions', {
      p_since: query.since, p_cursor_time: query.cursorTime, p_cursor_id: query.cursorId, p_limit: query.limit
    });
    if (error) throw error;
    return data as Transaction[];
  }

  // Tombstone de exclusões na Pluggy (issue #11, sql/009).
  /**
   * Marca como excluídas as transações do item com os external_id dados.
   * Idempotente: id desconhecido ou já excluído é no-op (o filtro
   * excluida_em is null preserva o instante da primeira exclusão).
   * Retorna quantas linhas foram marcadas agora.
   */
  async markDeleted(itemId: string, externalIds: string[], fonte: 'webhook' | 'manual', agoraIso: string): Promise<number> {
    let marcadas = 0;
    for (let index = 0; index < externalIds.length; index += 500) {
      const { data, error } = await supabase().from('transactions')
        .update({ excluida_em: agoraIso, exclusao_fonte: fonte })
        .eq('item_id', itemId)
        .in('external_id', externalIds.slice(index, index + 500))
        .is('excluida_em', null)
        .select('id');
      if (error) throw error;
      marcadas += data.length;
    }
    return marcadas;
  }
  /**
   * Reaparição no sync: limpa o tombstone das transações (ids internos
   * pluggy-tx-*) que voltaram a existir na Pluggy e grava restaurada_em.
   * Só toca linhas excluídas, para não gerar restauração a cada sync.
   * Retorna quantas foram restauradas agora.
   */
  async restoreTransactions(ids: string[], agoraIso: string): Promise<number> {
    let restauradas = 0;
    for (let index = 0; index < ids.length; index += 500) {
      const { data, error } = await supabase().from('transactions')
        .update({ excluida_em: null, exclusao_fonte: null, restaurada_em: agoraIso })
        .in('id', ids.slice(index, index + 500))
        .not('excluida_em', 'is', null)
        .select('id');
      if (error) throw error;
      restauradas += data.length;
    }
    return restauradas;
  }
  /** Feed de exclusões/restaurações desde o instante pedido (watermark). */
  async listDeleted(desde: string | null, limite: number): Promise<DeletedTransaction[]> {
    const { data, error } = await supabase().rpc('list_muse_excluidas', {
      p_desde: desde, p_limit: limite
    });
    if (error) throw error;
    return data as DeletedTransaction[];
  }

  // Correção pontual de categoria (issue #17, fase 2a, sql/012).
  /**
   * Linha mínima para decidir a correção. Sem as migrações 011/012 as
   * colunas não existem e o erro (42703/PGRST204) sobe para o serviço
   * traduzir em 503 — escrita nunca acontece sem marcador.
   */
  async transacaoParaCorrecaoManual(id: string): Promise<TransacaoCorrecaoManual | null> {
    const { data, error } = await supabase().from('transactions')
      .select(
        'id, descricao, origem, tipo, categoria, categoria_manual, '
        + 'categoria_manual_em, categoria_manual_desfeita_em, '
        + 'categoria_manual_fonte, excluida_em'
      )
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return data as TransacaoCorrecaoManual | null;
  }
  /**
   * Grava a correção em update único: categoria, marcador, timestamp
   * e fonte juntos, ou nada. `categoria_manual_desfeita_em` é mantido
   * (evento anterior; o feed ordena pelo maior dos dois instantes).
   */
  async gravarCorrecaoManual(
    id: string,
    valores: {
      categoria: Category;
      categoria_manual_em: string;
      categoria_manual_fonte: CategoriaManualFonte;
    }
  ): Promise<CategoriaManualEstado> {
    const { data, error } = await supabase().from('transactions')
      .update({
        categoria: valores.categoria,
        categoria_manual: true,
        categoria_manual_em: valores.categoria_manual_em,
        categoria_manual_fonte: valores.categoria_manual_fonte
      })
      .eq('id', id)
      .select('id, categoria, categoria_manual, categoria_manual_em')
      .single();
    if (error) throw error;
    return data as CategoriaManualEstado;
  }
  /**
   * Desfaz a proteção mantendo a categoria atual até o próximo
   * sync/reclassify recategorizar. Grava o instante do desfazer para
   * o feed enxergar o evento.
   */
  async gravarDesfazerCategoriaManual(
    id: string,
    valores: {
      categoria_manual_desfeita_em: string;
      categoria_manual_fonte: CategoriaManualFonte;
    }
  ): Promise<CategoriaManualEstado> {
    const { data, error } = await supabase().from('transactions')
      .update({
        categoria_manual: false,
        categoria_manual_em: null,
        categoria_manual_desfeita_em: valores.categoria_manual_desfeita_em,
        categoria_manual_fonte: valores.categoria_manual_fonte
      })
      .eq('id', id)
      .select('id, categoria, categoria_manual, categoria_manual_em')
      .single();
    if (error) throw error;
    return data as CategoriaManualEstado;
  }
  /** Feed de correções manuais e desfazeres desde o watermark. */
  async listManualCorrections(desde: string | null, limite: number): Promise<CorrecaoManual[]> {
    const { data, error } = await supabase().rpc('list_muse_correcoes_manuais', {
      p_desde: desde, p_limit: limite
    });
    if (error) throw error;
    return data as CorrecaoManual[];
  }
  async log(eventType: string, itemId: string | null, payload: unknown): Promise<number> {
    const { data, error } = await supabase().from('webhook_events').insert({ event_type: eventType, item_id: itemId, payload, status: 'processing' }).select('id').single();
    if (error) throw error;
    return data.id as number;
  }
  async logStatus(id: number, status: 'completed' | 'ignored' | 'failed'): Promise<void> {
    const { error } = await supabase().from('webhook_events').update({ status }).eq('id', id);
    if (error) throw error;
  }

  // Categorização em camadas por contraparte (issue #9, sql/003).
  async memoryEntries(): Promise<MemoryEntry[]> {
    const { data, error } = await supabase().from('counterparty_memory')
      .select('key_type, key, document_kind, display_name, category, source, confirmed');
    if (error) throw error;
    return data as MemoryEntry[];
  }
  async upsertMemory(entry: MemoryEntry): Promise<void> {
    // Issue #17: sugestão automática de CNAE nunca sobrescreve memória
    // existente — em especial a manual confirmada, inclusive se a
    // confirmação acontecer durante um sync. ON CONFLICT DO NOTHING
    // via ignoreDuplicates. Confirmar/corrigir (manual) continua
    // sobrescrevendo, porque é intenção explícita do usuário.
    const automatica = entry.source === 'cnae_sugestao' && !entry.confirmed;
    const { error } = await supabase().from('counterparty_memory')
      .upsert(entry, { onConflict: 'key_type,key', ignoreDuplicates: automatica });
    if (error) throw error;
  }
  async cnpjCacheEntries(): Promise<CnpjCacheEntry[]> {
    const { data, error } = await supabase().from('cnpj_cache')
      .select('cnpj, razao_social, nome_fantasia, cnae_fiscal, cnae_descricao, suggested_category');
    if (error) throw error;
    return data as CnpjCacheEntry[];
  }
  async upsertCnpjCache(entry: CnpjCacheEntry): Promise<void> {
    const { error } = await supabase().from('cnpj_cache')
      .upsert(entry, { onConflict: 'cnpj' });
    if (error) throw error;
  }
  /** Débitos recentes para montar a fila de revisão (issue #9). */
  async recentDebits(limit: number): Promise<Transaction[]> {
    const { data, error } = await supabase().from('transactions')
      .select('*').eq('tipo', 'debito')
      .order('data_hora', { ascending: false }).order('id', { ascending: false })
      .limit(limit);
    if (error) throw error;
    // Excluídas (issue #11) fora da fila. Filtro em memória: sem a
    // migração 009 a coluna não existe e o campo vem undefined.
    return (data as Transaction[]).filter((row) => !row.excluida_em);
  }
  /**
   * Update de categoria do reclassify padrão (issue #17): a guarda
   * categoria_manual = false no próprio update garante que linha com
   * correção manual nunca é sobrescrita, mesmo em corrida com o
   * script. Sem a migração 011 a coluna não existe e o erro é
   * traduzido para a causa, em vez de degradar sem proteção.
   */
  async updateCategory(id: string, categoria: Category): Promise<void> {
    const { error } = await supabase().from('transactions')
      .update({ categoria })
      .eq('id', id)
      .eq('categoria_manual', false);
    if (!error) return;
    if (error.code === '42703' || error.code === 'PGRST204') {
      throw new Error(
        'Coluna categoria_manual ausente: rode a migração sql/011 antes do reclassify --apply'
      );
    }
    throw error;
  }
  /**
   * Página do histórico após o cursor (data_hora, id). Cursor em vez
   * de offset: sync concorrente inserindo linhas não faz a paginação
   * pular nem repetir registros.
   */
  private async pageAfter<T>(
    cursor: FormaEstabelecimentoCursor | null,
    limit: number,
    columns: string
  ): Promise<T[]> {
    let query = supabase().from('transactions')
      .select(columns)
      .order('data_hora', { ascending: true }).order('id', { ascending: true })
      .limit(limit);
    if (cursor) {
      query = query.or(
        `data_hora.gt."${cursor.data_hora}",`
        + `and(data_hora.eq."${cursor.data_hora}",id.gt."${cursor.id}")`
      );
    }
    const { data, error } = await query;
    if (error) throw error;
    return data as T[];
  }
  /** Página da fase 3 da issue #10: só as colunas da derivação/guardas. */
  async transactionsPageAfter(
    cursor: FormaEstabelecimentoCursor | null,
    limit: number
  ): Promise<FormaEstabelecimentoRow[]> {
    return this.pageAfter(
      cursor, limit,
      'id, data_hora, origem, tipo, forma_pagamento, estabelecimento, raw_payload, excluida_em'
    );
  }
  /**
   * Página do reclassify de categorias (issue #17): linha completa,
   * incluindo categoria_manual quando a migração 011 já rodou (sem
   * ela, o campo vem undefined e nenhuma linha é tratada como manual).
   */
  async transactionsCategoriasPageAfter(
    cursor: CategoriasCursor | null,
    limit: number
  ): Promise<CategoriasRow[]> {
    return this.pageAfter(cursor, limit, '*');
  }
  /**
   * Único update da fase 3 da issue #10: grava somente
   * forma_pagamento e estabelecimento. Categoria nunca entra aqui —
   * é a garantia estrutural contra sobrescrever correção manual
   * (issue #17).
   */
  async updateFormaEstabelecimento(
    id: string,
    valores: { forma_pagamento: PaymentMethod; estabelecimento: string | null }
  ): Promise<void> {
    const { error } = await supabase().from('transactions')
      .update({
        forma_pagamento: valores.forma_pagamento,
        estabelecimento: valores.estabelecimento
      })
      .eq('id', id);
    if (error) throw error;
  }

  // Tokens OAuth2 opacos (issue #6, sql/004): só o hash é persistido.
  async saveOAuthToken(record: OAuthTokenRecord): Promise<void> {
    const { error } = await supabase().from('oauth_access_tokens').insert(record);
    if (error) throw error;
  }
  async findOAuthToken(tokenHash: string): Promise<OAuthTokenRecord | null> {
    const { data, error } = await supabase().from('oauth_access_tokens')
      .select('token_hash, client_id, scopes, expires_at, revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();
    if (error) throw error;
    return data as OAuthTokenRecord | null;
  }
  async deleteExpiredOAuthTokens(nowIso: string): Promise<void> {
    const { error } = await supabase().from('oauth_access_tokens').delete().lt('expires_at', nowIso);
    if (error) throw error;
  }

  // Saúde dos itens da Pluggy (issue #2, sql/005).
  async getItemHealth(itemId: string): Promise<ItemHealthRecord | null> {
    const { data, error } = await supabase().from('pluggy_item_health')
      .select('item_id, status, detalhe, pluggy_status, ultima_verificacao, ultima_sincronizacao_ok, estado_desde, falhas_consecutivas')
      .eq('item_id', itemId)
      .maybeSingle();
    if (error) throw error;
    return data as ItemHealthRecord | null;
  }
  async upsertItemHealth(record: ItemHealthRecord): Promise<void> {
    const { error } = await supabase().from('pluggy_item_health')
      .upsert({ ...record, atualizado_em: new Date().toISOString() }, { onConflict: 'item_id' });
    if (error) throw error;
  }
  async listItemHealth(): Promise<ItemHealthRecord[]> {
    const { data, error } = await supabase().from('pluggy_item_health')
      .select('item_id, status, detalhe, pluggy_status, ultima_verificacao, ultima_sincronizacao_ok, estado_desde, falhas_consecutivas')
      .order('item_id');
    if (error) throw error;
    return data as ItemHealthRecord[];
  }

  async getExchangeRate(date: string): Promise<string | null> {
    const { data, error } = await supabase().from('exchange_rate_cache')
      .select('cotacao_venda').eq('data', date).maybeSingle();
    if (error) throw error;
    return data?.cotacao_venda ?? null;
  }
  async saveExchangeRate(date: string, rate: string): Promise<void> {
    const { error } = await supabase().from('exchange_rate_cache')
      .upsert({ data: date, cotacao_venda: rate }, { onConflict: 'data', ignoreDuplicates: true });
    if (error) throw error;
  }
}
