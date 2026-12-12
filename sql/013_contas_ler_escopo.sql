-- Escopo OAuth2 novo `contas:ler` (GET /contas/saldos).
-- Rode no SQL Editor do Supabase ANTES do merge/deploy: token
-- emitido sem `scope` nasce com TODOS os escopos, então código que
-- conhece o escopo novo antes desta migração quebra a emissão sem
-- scope com 503 (mesma ordem obrigatória da 012).
-- Idempotente: pode ser executada novamente. Pré-requisito: 012.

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

-- RLS já está habilitado em oauth_access_tokens sem políticas
-- públicas; nenhuma tabela nova é criada por esta migração.
