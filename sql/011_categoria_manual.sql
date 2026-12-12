-- Issue #17, fase 1: proteção estrutural da correção manual de categoria.
-- Rode no SQL Editor do Supabase ANTES do merge/deploy desta fase (o
-- deploy da Vercel é automático). Se a API subir antes, o sync não
-- quebra: sem a função RPC ele cai para o upsert antigo, com warning,
-- e a proteção só passa a valer depois desta migração. Nenhum backfill
-- automático: toda linha existente nasce automática (categoria_manual
-- = false), porque correções manuais passadas não são identificáveis
-- com certeza. Idempotente: pode ser executada novamente.

alter table public.transactions
    add column if not exists categoria_manual boolean,
    add column if not exists categoria_manual_em timestamptz;

update public.transactions
set categoria_manual = false
where categoria_manual is null;

alter table public.transactions
    alter column categoria_manual set default false,
    alter column categoria_manual set not null;

-- Consistência: manual se, e somente se, houver o instante da correção.
alter table public.transactions
    drop constraint if exists transactions_categoria_manual_check;
alter table public.transactions
    add constraint transactions_categoria_manual_check check (
        (categoria_manual and categoria_manual_em is not null)
        or (not categoria_manual and categoria_manual_em is null)
    );

create index if not exists transactions_categoria_manual_idx
    on public.transactions (categoria_manual_em)
    where categoria_manual;

-- Upsert do sync preservando a categoria de linha manual (issue #17):
-- todos os campos vindos da Pluggy atualizam normalmente (valor,
-- descrição, forma, estabelecimento, payload etc.), mas categoria só
-- muda em linha automática. categoria_manual, categoria_manual_em,
-- tombstone (excluida_em/restaurada_em/exclusao_fonte) e created_at
-- nunca são tocados aqui. Linha nova nasce automática pelos defaults.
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
        entrada.categoria, entrada.tipo, entrada.parcela_atual,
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
            when public.transactions.categoria_manual
                then public.transactions.categoria
            else excluded.categoria
        end,
        tipo = excluded.tipo,
        parcela_atual = excluded.parcela_atual,
        parcela_total = excluded.parcela_total,
        raw_payload = excluded.raw_payload;
$$;

-- Mesmo padrão fechado das demais funções: só a service role executa.
revoke all on function public.upsert_muse_transactions(jsonb)
from public,
    anon,
    authenticated;
grant execute on function public.upsert_muse_transactions(jsonb) to service_role;

-- RLS já está habilitado em transactions (sql/001) sem políticas públicas.
