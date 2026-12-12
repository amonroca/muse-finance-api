-- Issue #14: retenção de 90 dias para payloads e eventos.
create extension if not exists pg_cron;

create or replace function public.purge_expired_payloads() returns void
language plpgsql
security invoker
as $$
declare
    payloads_removidos bigint;
    eventos_removidos bigint;
begin
    update public.transactions
    set raw_payload = null
    where created_at < now() - interval '90 days'
        and raw_payload is not null;
    get diagnostics payloads_removidos = row_count;

    delete from public.webhook_events
    where created_at < now() - interval '90 days';
    get diagnostics eventos_removidos = row_count;

    raise log 'Retenção: payloads removidos=%, eventos removidos=%',
        payloads_removidos, eventos_removidos;
end;
$$;

revoke all on function public.purge_expired_payloads()
from public, anon, authenticated;

select cron.schedule(
    'finance-api-data-retention',
    '30 3 * * *',
    $$select public.purge_expired_payloads();$$
);
