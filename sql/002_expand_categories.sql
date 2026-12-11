alter table public.transactions
    drop constraint if exists transactions_categoria_check;

alter table public.transactions
    add constraint transactions_categoria_check check (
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
    );

alter table public.categorization_rules
    drop constraint if exists categorization_rules_target_category_check;

alter table public.categorization_rules
    add constraint categorization_rules_target_category_check check (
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
    );
