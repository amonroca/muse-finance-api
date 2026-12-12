-- Issue #6: OAuth2 client credentials substituindo o token fixo.
-- Rode uma única vez no SQL Editor do Supabase, depois de 001/002/003.
-- Sem esta migração a emissão/validação OAuth2 falha fechada (503/401),
-- mas o token fixo da transição (MUSE_API_TOKEN) continua funcionando.

-- Access tokens opacos: só o hash SHA-256 é guardado, nunca o valor cru.
-- Validade de 30 minutos (expires_at); revogação manual preenchendo
-- revoked_at. Tokens expirados são apagados oportunisticamente a cada
-- nova emissão; para limpar na mão:
--   delete from public.oauth_access_tokens where expires_at < now();
-- Para revogar todos os tokens ativos de uma vez:
--   update public.oauth_access_tokens set revoked_at = now()
--   where revoked_at is null and expires_at > now();
create table if not exists public.oauth_access_tokens (
    id bigint generated always as identity primary key,
    token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
    client_id text not null check (length(trim(client_id)) > 0),
    scopes text[] not null check (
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
    ),
    issued_at timestamptz not null default now(),
    expires_at timestamptz not null,
    revoked_at timestamptz,
    check (expires_at > issued_at)
);
create index if not exists oauth_access_tokens_expires_at_idx
    on public.oauth_access_tokens (expires_at);

alter table public.oauth_access_tokens enable row level security;
revoke all on public.oauth_access_tokens
from anon,
    authenticated;
