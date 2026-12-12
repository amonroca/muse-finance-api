-- Issue #20: cache persistente das cotações PTAX de venda USD/BRL.
-- Sem esta migração, a conversão continua usando o BCB e o cache em memória.
create table if not exists public.exchange_rate_cache (
    data date primary key,
    cotacao_venda text not null check (cotacao_venda::numeric > 0)
);

alter table public.exchange_rate_cache enable row level security;
revoke all on public.exchange_rate_cache from anon, authenticated;
