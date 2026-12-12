-- Issue #17, fase 2a: correção pontual de categoria sincronizável.
-- Rode no SQL Editor do Supabase ANTES do merge/deploy desta fase (o
-- deploy da Vercel é automático). A ordem aqui é obrigatória, não só
-- recomendada: o código novo conhece o escopo `categorias:corrigir` e
-- token emitido sem `scope` nasce com TODOS os escopos — se o deploy
-- subir antes desta migração, o check de escopos abaixo ainda não
-- aceita o escopo novo e a emissão de token sem scope quebra com 503.
-- Idempotente: pode ser executada novamente. Pré-requisito: 011.

-- (a) Escopo OAuth2 novo no check da migração 004 (atualizado pela
-- 005 com saude:ler; mesmo padrão aqui).
alter table public.oauth_access_tokens
    drop constraint if exists oauth_access_tokens_scopes_check;
alter table public.oauth_access_tokens
    add constraint oauth_access_tokens_scopes_check check (
        cardinality(scopes) > 0
        and scopes <@ array[
            'transacoes:ler',
            'sync:executar',
            'revisao:ler',
            'revisao:confirmar',
            'saude:ler',
            'categorias:corrigir',
            'contas:ler'
        ]::text[]
    );

-- (b) Evento de desfazer retido: limpar só o marcador apagaria o
-- próprio evento e o feed de correções nunca enxergaria a
-- desproteção (mesmo padrão de restaurada_em no tombstone, sql/009).
-- (c) Fonte do último evento manual (api|app, padrão do
-- exclusao_fonte), para a sincronização ignorar o próprio eco.
alter table public.transactions
    add column if not exists categoria_manual_desfeita_em timestamptz,
    add column if not exists categoria_manual_fonte text;

-- Linhas marcadas manualmente antes desta migração (operação de
-- banco/chat) ganham fonte 'api' para o feed não nascer sem fonte.
update public.transactions
set categoria_manual_fonte = 'api'
where categoria_manual
    and categoria_manual_fonte is null;

-- Consistência: manual se, e somente se, houver o instante da
-- correção (check da 011, reafirmado). Desfeita e fonte são do
-- último evento: podem coexistir com uma correção posterior (o feed
-- ordena pelo maior instante), e fonte só aceita api/app.
alter table public.transactions
    drop constraint if exists transactions_categoria_manual_check;
alter table public.transactions
    add constraint transactions_categoria_manual_check check (
        (categoria_manual and categoria_manual_em is not null)
        or (not categoria_manual and categoria_manual_em is null)
    );
alter table public.transactions
    drop constraint if exists transactions_categoria_manual_fonte_check;
alter table public.transactions
    add constraint transactions_categoria_manual_fonte_check check (
        categoria_manual_fonte is null
        or categoria_manual_fonte in ('api', 'app')
    );

-- Índice do feed: instante do evento mais recente por linha.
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

-- Mesmo padrão fechado das demais funções: só a service role executa.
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

-- RLS já está habilitado em transactions e oauth_access_tokens sem
-- políticas públicas.
