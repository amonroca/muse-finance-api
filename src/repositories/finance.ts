import { supabase } from '../db/supabase';
import { Rule, Transaction } from '../types/domain';

export interface PageQuery { since: string | null; cursorTime: string | null; cursorId: string | null; limit: number }
export class FinanceRepository {
  async rules(): Promise<Rule[]> {
    const { data, error } = await supabase().from('categorization_rules').select('*').eq('active', true).order('priority').order('id');
    if (error) throw error;
    return data as Rule[];
  }
  async upsert(transactions: Transaction[]): Promise<void> {
    for (let index = 0; index < transactions.length; index += 100) {
      const { error } = await supabase().from('transactions').upsert(transactions.slice(index, index + 100), { onConflict: 'id' });
      if (error) throw error;
    }
  }
  async list(query: PageQuery): Promise<Transaction[]> {
    const { data, error } = await supabase().rpc('list_muse_transactions', {
      p_since: query.since, p_cursor_time: query.cursorTime, p_cursor_id: query.cursorId, p_limit: query.limit
    });
    if (error) throw error;
    return data as Transaction[];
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
}