-- Issue #9: categorização em camadas por contraparte.
-- Rode uma única vez no SQL Editor do Supabase, depois de 001/002.
-- Sem esta migração a API continua funcionando só com o fallback
-- (built-ins, regras e categoria da Pluggy), com warning no log.

-- Memória de contraparte: documento (CPF/CNPJ) ou nome do
-- estabelecimento normalizado -> categoria. Entradas com
-- source = 'cnae_sugestao' e confirmed = false são sugestões por CNAE
-- já aplicadas, aguardando confirmação na fila de revisão.
create table if not exists public.counterparty_memory (
    id bigint generated always as identity primary key,
    key_type text not null check (key_type in ('documento', 'estabelecimento')),
    key text not null check (length(trim(key)) > 0),
    document_kind text check (document_kind in ('cpf', 'cnpj')),
    display_name text,
    category text not null check (
        category in (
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
    source text not null default 'manual' check (source in ('manual', 'cnae_sugestao')),
    confirmed boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (key_type, key),
    check (
        (key_type = 'documento' and document_kind is not null)
        or (key_type = 'estabelecimento' and document_kind is null)
    )
);
create index if not exists counterparty_memory_unconfirmed_idx
    on public.counterparty_memory (confirmed)
    where not confirmed;

-- Cache permanente de consultas de CNPJ (BrasilAPI / dados abertos da
-- Receita): cada CNPJ é consultado no máximo uma vez. Linhas com
-- razao_social nula são cache negativo (CNPJ não encontrado).
create table if not exists public.cnpj_cache (
    cnpj text primary key check (cnpj ~ '^[0-9]{14}$'),
    razao_social text,
    nome_fantasia text,
    cnae_fiscal integer,
    cnae_descricao text,
    suggested_category text check (
        suggested_category in (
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
    looked_up_at timestamptz not null default now()
);

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now();
return new;
end;
$$;
drop trigger if exists counterparty_memory_touch_updated_at on public.counterparty_memory;
create trigger counterparty_memory_touch_updated_at before
update on public.counterparty_memory for each row execute function public.touch_updated_at();

alter table public.counterparty_memory enable row level security;
alter table public.cnpj_cache enable row level security;
revoke all on public.counterparty_memory,
public.cnpj_cache
from anon,
    authenticated;
