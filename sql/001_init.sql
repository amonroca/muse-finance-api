create table if not exists public.transactions (
    id text primary key,
    external_id text not null,
    item_id text not null,
    account_id text not null,
    data_hora timestamptz not null,
    descricao text not null,
    estabelecimento text,
    valor_centavos bigint not null check (
        valor_centavos between 0 and 9007199254740991
    ),
    origem text not null check (origem in ('conta_corrente', 'cartao_credito')),
    forma_pagamento text not null check (
        forma_pagamento in ('pix', 'debito', 'dinheiro', 'cartao')
    ),
    categoria text not null check (
        categoria in (
            'Mercado',
            'Restaurante',
            'Delivery',
            'Combustível',
            'Farmácia',
            'Transporte',
            'Lazer',
            'Compras',
            'Casa',
            'Saúde',
            'Educação',
            'Outros',
            'Excluir',
            'Aluguel',
            'Escola',
            'Dízimo',
            'Gás',
            'Transporte escolar',
            'Faculdade',
            'Telefone',
            'Assinaturas',
            'Jogos'
        )
    ),
    tipo text not null check (tipo in ('debito', 'credito')),
    parcela_atual integer,
    parcela_total integer,
    raw_payload jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    check (
        (
            parcela_atual is null
            and parcela_total is null
        )
        or (
            origem = 'cartao_credito'
            and parcela_atual is not null
            and parcela_total is not null
            and parcela_atual > 0
            and parcela_total > 1
            and parcela_atual <= parcela_total
        )
    )
);
create index if not exists transactions_chronological_idx on public.transactions (data_hora asc, id asc);
create index if not exists transactions_item_account_idx on public.transactions (item_id, account_id);
create table if not exists public.categorization_rules (
    id bigint generated always as identity primary key,
    priority integer not null default 100,
    match_field text not null check (
        match_field in (
            'descricao',
            'estabelecimento',
            'origem',
            'tipo',
            'keyword'
        )
    ),
    match_type text not null check (
        match_type in ('contains', 'equals', 'starts_with')
    ),
    pattern text not null check (length(trim(pattern)) > 0),
    target_category text not null check (
        target_category in (
            'Mercado',
            'Restaurante',
            'Delivery',
            'Combustível',
            'Farmácia',
            'Transporte',
            'Lazer',
            'Compras',
            'Casa',
            'Saúde',
            'Educação',
            'Outros',
            'Excluir',
            'Aluguel',
            'Escola',
            'Dízimo',
            'Gás',
            'Transporte escolar',
            'Faculdade',
            'Telefone',
            'Assinaturas',
            'Jogos'
        )
    ),
    active boolean not null default true,
    created_at timestamptz not null default now()
);
create index if not exists categorization_rules_active_priority_idx on public.categorization_rules (priority, id)
where active;
create table if not exists public.webhook_events (
    id bigint generated always as identity primary key,
    event_type text not null,
    item_id text,
    status text not null check (
        status in ('processing', 'completed', 'ignored', 'failed')
    ),
    payload jsonb not null,
    created_at timestamptz not null default now()
);
create index if not exists webhook_events_item_created_idx on public.webhook_events (item_id, created_at desc);
create or replace function public.touch_transaction_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now();
return new;
end;
$$;
drop trigger if exists transactions_touch_updated_at on public.transactions;
create trigger transactions_touch_updated_at before
update on public.transactions for each row execute function public.touch_transaction_updated_at();
create or replace function public.list_muse_transactions(
        p_since timestamptz,
        p_cursor_time timestamptz,
        p_cursor_id text,
        p_limit integer
    ) returns setof public.transactions language sql stable security invoker as $$ (
        select *
        from public.transactions
        where (
                p_since is not null
                or p_cursor_time is not null
            )
            and (
                p_since is null
                or data_hora >= p_since
            )
            and (
                p_cursor_time is null
                or (data_hora, id) > (p_cursor_time, p_cursor_id)
            )
        order by data_hora asc,
            id asc
        limit p_limit
    )
union all
(
    select *
    from (
            select *
            from public.transactions
            where p_since is null
                and p_cursor_time is null
            order by data_hora desc,
                id desc
            limit p_limit
        ) recent
)
order by data_hora asc,
    id asc;
$$;
alter table public.transactions enable row level security;
alter table public.categorization_rules enable row level security;
alter table public.webhook_events enable row level security;
revoke all on public.transactions,
public.categorization_rules,
public.webhook_events
from anon,
    authenticated;
revoke all on function public.list_muse_transactions(timestamptz, timestamptz, text, integer)
from public,
    anon,
    authenticated;
grant execute on function public.list_muse_transactions(timestamptz, timestamptz, text, integer) to service_role;