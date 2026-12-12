-- Executar em banco descartável após as migrações 001 e 008.
begin;

insert into public.transactions (
    id, external_id, item_id, account_id, data_hora, descricao,
    valor_centavos, origem, forma_pagamento, categoria, tipo, raw_payload, created_at
)
select 'retencao-' || idade, 'externo', 'item', 'conta', now(), 'Teste',
    123, 'conta_corrente', 'pix', 'Outros', 'debito',
    case when idade = 'nulo' then null else '{"teste": true}'::jsonb end,
    case idade
        when 'antigo' then now() - interval '90 days 1 second'
        when 'limite' then now() - interval '90 days'
        when 'recente' then now() - interval '89 days'
        else now() - interval '91 days'
    end
from unnest(array['antigo', 'limite', 'recente', 'nulo']) as idade;

insert into public.webhook_events (event_type, status, payload, created_at)
values
    ('teste/webhook', 'completed', '{}', now() - interval '90 days 1 second'),
    ('cron/reconcile', 'completed', '{}', now() - interval '91 days'),
    ('item/health-alert', 'completed', '{}', now() - interval '91 days'),
    ('teste/limite', 'completed', '{}', now() - interval '90 days'),
    ('teste/recente', 'completed', '{}', now() - interval '89 days');

select public.purge_expired_payloads();
select public.purge_expired_payloads();

do $$
begin
    if (select count(*) from public.transactions where id like 'retencao-%') <> 4
        or (select raw_payload is not null from public.transactions where id = 'retencao-antigo')
        or (select raw_payload is not null from public.transactions where id = 'retencao-nulo')
        or (select raw_payload is null from public.transactions where id = 'retencao-limite')
        or (select raw_payload is null from public.transactions where id = 'retencao-recente')
        or exists (
            select 1 from public.transactions
            where id like 'retencao-%'
                and (descricao <> 'Teste' or valor_centavos <> 123 or categoria <> 'Outros')
        ) then
        raise exception 'Falha na retenção de payloads';
    end if;

    if (select count(*) from public.webhook_events) <> 2
        or exists (select 1 from public.webhook_events where event_type not in ('teste/limite', 'teste/recente')) then
        raise exception 'Falha na retenção de eventos';
    end if;

    if has_function_privilege('anon', 'public.purge_expired_payloads()', 'execute')
        or has_function_privilege('authenticated', 'public.purge_expired_payloads()', 'execute') then
        raise exception 'Função de retenção acessível a papéis públicos';
    end if;

    if (select count(*) from cron.job
        where jobname = 'finance-api-data-retention' and schedule = '30 3 * * *' and active) <> 1
        or (select count(*) from cron.job where jobname = 'finance-api-data-retention') <> 1 then
        raise exception 'Agendamento de retenção ausente ou duplicado';
    end if;
end;
$$;

rollback;
