-- Issue #2: saúde dos itens da Pluggy registrada e consultável.
-- Rode uma única vez no SQL Editor do Supabase, depois de 001-004.
-- Sem esta migração, reconcile/sync/webhook continuam funcionando como
-- hoje (o registro de saúde degrada com warning) e GET /saude/itens
-- responde 503 explicando a migração pendente.

-- Estado atual de cada item, alimentado pela reconciliação horária,
-- pelos webhooks da Pluggy e pelo sync manual. Transições para
-- needs_attention/error também geram um registro distinto em
-- webhook_events (event_type 'item/health-alert'; a recuperação gera
-- 'item/health-recovered'), uma única vez por transição.
create table if not exists public.pluggy_item_health (
    item_id text primary key check (length(trim(item_id)) > 0),
    status text not null check (
        status in ('ok', 'managed_externally', 'needs_attention', 'error', 'updating', 'desconhecido')
    ),
    detalhe text,
    pluggy_status text,
    ultima_verificacao timestamptz not null,
    ultima_sincronizacao_ok timestamptz,
    estado_desde timestamptz not null,
    falhas_consecutivas integer not null default 0 check (falhas_consecutivas >= 0),
    atualizado_em timestamptz not null default now()
);

alter table public.pluggy_item_health enable row level security;
revoke all on public.pluggy_item_health
from anon,
    authenticated;

-- Novo escopo OAuth2 saude:ler (GET /saude/itens): o check da migração
-- 004 limita os escopos graváveis, então ele precisa ser atualizado
-- para tokens com o escopo novo poderem ser emitidos. O escopo
-- categorias:corrigir (issue #17) entrou depois, na migração 012, e
-- já consta aqui para instalações novas nascerem corretas.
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
            'categorias:corrigir'
        ]::text[]
    );
