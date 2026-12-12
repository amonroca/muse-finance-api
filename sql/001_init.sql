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
    -- Valores detalhados em débito (boleto/ted/tarifa/saque/convenio)
    -- vieram da issue #10 (sql/010); instalações novas já nascem com eles.
    forma_pagamento text not null check (
        forma_pagamento in (
            'pix',
            'debito',
            'dinheiro',
            'cartao',
            'boleto',
            'ted',
            'tarifa',
            'saque',
            'convenio'
        )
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
    -- Tombstone de exclusão na Pluggy (issue #11, sql/009): excluida_em
    -- preenchido tira a transação da listagem sem apagar o registro;
    -- reaparição limpa a exclusão e grava restaurada_em.
    excluida_em timestamptz,
    restaurada_em timestamptz,
    exclusao_fonte text check (
        exclusao_fonte is null or exclusao_fonte in ('webhook', 'manual')
    ),
    -- Correção manual de categoria (issue #17, sql/011): linha manual
    -- preserva a categoria no upsert do sync, que atualiza todo o resto.
    -- Desfeita/fonte (sql/012) registram o último evento manual para o
    -- feed de correções; fatura fica acima do manual no upsert.
    categoria_manual boolean not null default false,
    categoria_manual_em timestamptz,
    categoria_manual_desfeita_em timestamptz,
    categoria_manual_fonte text check (
        categoria_manual_fonte is null
        or categoria_manual_fonte in ('api', 'app')
    ),
    check (
        (categoria_manual and categoria_manual_em is not null)
        or (not categoria_manual and categoria_manual_em is null)
    ),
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
create index if not exists transactions_excluida_em_idx on public.transactions (excluida_em)
where excluida_em is not null;
create index if not exists transactions_restaurada_em_idx on public.transactions (restaurada_em)
where restaurada_em is not null;
create index if not exists transactions_categoria_manual_idx on public.transactions (categoria_manual_em)
where categoria_manual;
create index if not exists transactions_correcoes_manuais_idx
    on public.transactions (
        greatest(
            coalesce(categoria_manual_em, '-infinity'::timestamptz),
            coalesce(categoria_manual_desfeita_em, '-infinity'::timestamptz)
        ),
        id
    )
    where categoria_manual_em is not null
        or categoria_manual_desfeita_em is not null;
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
        where excluida_em is null
            and (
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
            where excluida_em is null
                and p_since is null
                and p_cursor_time is null
            order by data_hora desc,
                id desc
            limit p_limit
        ) recent
)
order by data_hora asc,
    id asc;
$$;
-- Feed de exclusões e restaurações (issue #11): linhas cujo evento mais
-- recente (exclusão ou restauração) é >= p_desde, ordenadas por esse
-- instante e pelo id. p_desde nulo retorna desde o início.
create or replace function public.list_muse_excluidas(
        p_desde timestamptz,
        p_limit integer
    ) returns table (
        id text,
        excluida_em timestamptz,
        restaurada_em timestamptz,
        data_hora timestamptz,
        descricao text,
        valor_centavos bigint,
        tipo text
    ) language sql stable security invoker as $$
        select
            t.id,
            t.excluida_em,
            t.restaurada_em,
            t.data_hora,
            t.descricao,
            t.valor_centavos,
            t.tipo
        from public.transactions t
        where (t.excluida_em is not null or t.restaurada_em is not null)
            and (
                p_desde is null
                or greatest(
                    coalesce(t.excluida_em, '-infinity'::timestamptz),
                    coalesce(t.restaurada_em, '-infinity'::timestamptz)
                ) >= p_desde
            )
        order by greatest(
                coalesce(t.excluida_em, '-infinity'::timestamptz),
                coalesce(t.restaurada_em, '-infinity'::timestamptz)
            ) asc,
            t.id asc
        limit p_limit;
    $$;
-- Pagamento de fatura de cartão: ÚNICA duplicação em SQL da regra
-- isCardBillPayment (src/services/categorization.ts) — mudou lá,
-- mude aqui. Dois caminhos, decisão explícita da fase 2a:
-- 1. débito com descrição iniciada por pagamento/pgto/pagto contendo
--    fatura e cartão;
-- 2. origem cartão de crédito com pagamento de boleto registrado
--    (a fatura vista do lado do cartão).
-- Normalização sem acentos/caixa, como o normalize() do TypeScript.
create or replace function public.muse_eh_pagamento_fatura(
    p_descricao text,
    p_tipo text,
    p_origem text
) returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
    select coalesce(
        (
            p_tipo = 'debito'
            and normalizada ~ '^\s*(pagamento|pgto|pagto)\y'
            and normalizada ~ '\yfatura\y'
            and normalizada ~ '\ycartao\y'
        )
        or (
            p_origem = 'cartao_credito'
            and (
                normalizada like '%pagamento de boleto%'
                or normalizada like '%pgto.boleto registrado%'
            )
        ),
        false
    )
    from (
        select lower(translate(
            coalesce(p_descricao, ''),
            'ÁÀÂÃÄÅÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑáàâãäåéèêëíìîïóòôõöúùûüçñ',
            'AAAAAAEEEEIIIIOOOOOUUUUCNaaaaaaeeeeiiiiooooouuuucn'
        )) as normalizada
    ) as entrada;
$$;

-- Upsert do sync redefinido (fase 2a): como na 011, preserva a
-- categoria de linha manual e atualiza todo o resto — exceto fatura,
-- que fica acima do manual: linha entrante que é pagamento de fatura
-- grava 'Excluir' e limpa o marcador (registrando o desfazer com
-- fonte 'api' se havia correção, para o feed avisar o cliente).
-- Tombstone e created_at continuam intocados.
create or replace function public.upsert_muse_transactions(p_transacoes jsonb)
returns void
language sql
security invoker
set search_path = public, pg_temp
as $$
    insert into public.transactions (
        id, external_id, item_id, account_id, data_hora, descricao,
        estabelecimento, valor_centavos, origem, forma_pagamento,
        categoria, tipo, parcela_atual, parcela_total, raw_payload
    )
    select
        entrada.id, entrada.external_id, entrada.item_id, entrada.account_id,
        entrada.data_hora, entrada.descricao, entrada.estabelecimento,
        entrada.valor_centavos, entrada.origem, entrada.forma_pagamento,
        case
            when public.muse_eh_pagamento_fatura(
                entrada.descricao, entrada.tipo, entrada.origem
            ) then 'Excluir'
            else entrada.categoria
        end,
        entrada.tipo, entrada.parcela_atual,
        entrada.parcela_total, entrada.raw_payload
    from jsonb_populate_recordset(null::public.transactions, p_transacoes) as entrada
    on conflict (id) do update set
        external_id = excluded.external_id,
        item_id = excluded.item_id,
        account_id = excluded.account_id,
        data_hora = excluded.data_hora,
        descricao = excluded.descricao,
        estabelecimento = excluded.estabelecimento,
        valor_centavos = excluded.valor_centavos,
        origem = excluded.origem,
        forma_pagamento = excluded.forma_pagamento,
        categoria = case
            when public.muse_eh_pagamento_fatura(
                excluded.descricao, excluded.tipo, excluded.origem
            ) then 'Excluir'
            when public.transactions.categoria_manual
                then public.transactions.categoria
            else excluded.categoria
        end,
        categoria_manual = case
            when public.muse_eh_pagamento_fatura(
                excluded.descricao, excluded.tipo, excluded.origem
            ) then false
            else public.transactions.categoria_manual
        end,
        categoria_manual_em = case
            when public.muse_eh_pagamento_fatura(
                excluded.descricao, excluded.tipo, excluded.origem
            ) then null
            else public.transactions.categoria_manual_em
        end,
        categoria_manual_desfeita_em = case
            when public.muse_eh_pagamento_fatura(
                excluded.descricao, excluded.tipo, excluded.origem
            ) and public.transactions.categoria_manual
                then now()
            else public.transactions.categoria_manual_desfeita_em
        end,
        categoria_manual_fonte = case
            when public.muse_eh_pagamento_fatura(
                excluded.descricao, excluded.tipo, excluded.origem
            ) and public.transactions.categoria_manual
                then 'api'
            else public.transactions.categoria_manual_fonte
        end,
        tipo = excluded.tipo,
        parcela_atual = excluded.parcela_atual,
        parcela_total = excluded.parcela_total,
        raw_payload = excluded.raw_payload;
$$;

-- Feed de correções manuais e desfazeres (watermark inclusivo, padrão
-- do feed de exclusões): linhas cujo evento manual mais recente
-- (correção ou desfazer) é >= p_desde, ordenadas por esse instante e
-- pelo id. p_desde nulo retorna desde o início. Sem documento nem
-- payload: só o snapshot que o cliente precisa para sincronizar.
create or replace function public.list_muse_correcoes_manuais(
        p_desde timestamptz,
        p_limit integer
    ) returns table (
        id text,
        categoria text,
        categoria_manual boolean,
        categoria_manual_em timestamptz,
        categoria_manual_desfeita_em timestamptz,
        categoria_manual_fonte text,
        data_hora timestamptz,
        descricao text,
        valor_centavos bigint,
        tipo text
    ) language sql stable security invoker as $$
        select
            t.id,
            t.categoria,
            t.categoria_manual,
            t.categoria_manual_em,
            t.categoria_manual_desfeita_em,
            t.categoria_manual_fonte,
            t.data_hora,
            t.descricao,
            t.valor_centavos,
            t.tipo
        from public.transactions t
        where (t.categoria_manual_em is not null
                or t.categoria_manual_desfeita_em is not null)
            and (
                p_desde is null
                or greatest(
                    coalesce(t.categoria_manual_em, '-infinity'::timestamptz),
                    coalesce(t.categoria_manual_desfeita_em, '-infinity'::timestamptz)
                ) >= p_desde
            )
        order by greatest(
                coalesce(t.categoria_manual_em, '-infinity'::timestamptz),
                coalesce(t.categoria_manual_desfeita_em, '-infinity'::timestamptz)
            ) asc,
            t.id asc
        limit p_limit;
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
revoke all on function public.list_muse_excluidas(timestamptz, integer)
from public,
    anon,
    authenticated;
grant execute on function public.list_muse_excluidas(timestamptz, integer) to service_role;
revoke all on function public.muse_eh_pagamento_fatura(text, text, text)
from public,
    anon,
    authenticated;
grant execute on function public.muse_eh_pagamento_fatura(text, text, text) to service_role;
revoke all on function public.upsert_muse_transactions(jsonb)
from public,
    anon,
    authenticated;
grant execute on function public.upsert_muse_transactions(jsonb) to service_role;
revoke all on function public.list_muse_correcoes_manuais(timestamptz, integer)
from public,
    anon,
    authenticated;
grant execute on function public.list_muse_correcoes_manuais(timestamptz, integer) to service_role;
