-- Issue #11: tombstone de transações excluídas na Pluggy.
-- Rode no SQL Editor do Supabase ANTES do merge/deploy desta fase:
-- sem as colunas, o webhook transactions/deleted falha (a Pluggy reenvia)
-- e GET /transacoes/excluidas responde 503; o restante da API não quebra.
-- Idempotente: pode ser executada novamente.

alter table public.transactions
    add column if not exists excluida_em timestamptz,
    add column if not exists restaurada_em timestamptz,
    add column if not exists exclusao_fonte text;

-- Fonte da exclusão: webhook da Pluggy ou marcação manual futura.
-- O check é recriado para a migração continuar idempotente.
alter table public.transactions
    drop constraint if exists transactions_exclusao_fonte_check;
alter table public.transactions
    add constraint transactions_exclusao_fonte_check
    check (exclusao_fonte is null or exclusao_fonte in ('webhook', 'manual'));

-- Feed de exclusões/restaurações: só linhas com tombstone ou restauração.
create index if not exists transactions_excluida_em_idx
    on public.transactions (excluida_em)
    where excluida_em is not null;
create index if not exists transactions_restaurada_em_idx
    on public.transactions (restaurada_em)
    where restaurada_em is not null;

-- GET /transacoes: mesmo formato e ordenação de sempre, apenas sem as
-- transações com tombstone (excluida_em preenchido).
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

-- Feed de exclusões e restaurações para o cliente (polling por watermark):
-- linhas cujo evento mais recente (exclusão ou restauração) é >= p_desde,
-- ordenadas por esse instante e pelo id. p_desde nulo retorna desde o início.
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

-- RLS já está habilitado em transactions (sql/001) sem políticas públicas;
-- as funções seguem o mesmo padrão fechado da listagem.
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
