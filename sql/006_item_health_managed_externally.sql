-- Issue #31: itens Meu Pluggy têm estado de saúde próprio.
-- Rode uma única vez no SQL Editor do Supabase, depois da 005.
--
-- Itens criados dentro do Meu Pluggy não aceitam update via API
-- (400 MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED); o portal atualiza as
-- conexões a cada 24h e a reconciliação apenas coleta as transações
-- já disponíveis. Esse estado é normal — não é needs_attention nem
-- gera alerta — e passa a ser gravado como 'managed_externally'.
--
-- Sem esta migração, o registro de saúde desses itens falha no check
-- e degrada com warning (reconcile/sync/webhook seguem funcionando);
-- só o estado deixa de ser persistido até a migração rodar.

alter table public.pluggy_item_health
    drop constraint if exists pluggy_item_health_status_check;
alter table public.pluggy_item_health
    add constraint pluggy_item_health_status_check check (
        status in (
            'ok',
            'managed_externally',
            'needs_attention',
            'error',
            'updating',
            'desconhecido'
        )
    );
