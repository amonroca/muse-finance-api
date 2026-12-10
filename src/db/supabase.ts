import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { requiredEnv } from '../config/env';

let client: SupabaseClient | undefined;
export function supabase(): SupabaseClient {
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim()
    || requiredEnv('SUPABASE_SERVICE_ROLE_KEY');
  return client ??= createClient(requiredEnv('SUPABASE_URL'), secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
}