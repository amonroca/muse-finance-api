-- Issue #10: forma_pagamento detalhada (boleto/ted/tarifa/saque/convenio).
-- Ordem de ativação: app conhecendo os valores novos primeiro, depois
-- esta migração no SQL Editor do Supabase, e só então o merge/deploy da
-- API (o deploy da Vercel é automático). Se a API subir antes, o upsert
-- degrada as formas detalhadas para 'debito' com warning e o sync não
-- quebra; o próximo sync após a migração corrige os valores.
-- Idempotente: pode ser executada novamente.

-- O check é recriado com os valores novos (mesmo padrão da sql/002).
alter table public.transactions
    drop constraint if exists transactions_forma_pagamento_check;

alter table public.transactions
    add constraint transactions_forma_pagamento_check check (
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
    );

-- RLS já está habilitado em transactions (sql/001) sem políticas
-- públicas; esta migração não cria tabela nem função nova.
