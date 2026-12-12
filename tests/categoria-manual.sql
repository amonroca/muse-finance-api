-- Executar em banco descartável após as migrações 001 e 011.
-- Valida a proteção da correção manual de categoria (issue #17, fase 1):
-- o upsert do sync preserva a categoria de linha manual e atualiza todo
-- o resto; linha automática continua recategorizando.
begin;

insert into public.transactions (
    id, external_id, item_id, account_id, data_hora, descricao,
    estabelecimento, valor_centavos, origem, forma_pagamento, categoria,
    tipo, raw_payload, categoria_manual, categoria_manual_em,
    excluida_em, exclusao_fonte, created_at
) values
    ('manual-1', 'ext-manual', 'item', 'conta', '2026-12-01T12:00:00-03:00',
     'Compra original', 'Loja Original', 1000, 'conta_corrente', 'debito',
     'Mercado', 'debito', '{"teste": true}'::jsonb, true,
     '2026-12-02T09:00:00-03:00', null, null, '2026-12-01T12:00:00-03:00'),
    ('automatica-1', 'ext-automatica', 'item', 'conta', '2026-12-01T13:00:00-03:00',
     'Compra automatica', null, 2000, 'conta_corrente', 'pix',
     'Outros', 'debito', '{"teste": true}'::jsonb, false, null,
     null, null, '2026-12-01T13:00:00-03:00'),
    ('manual-excluida-1', 'ext-excluida', 'item', 'conta', '2026-12-01T14:00:00-03:00',
     'Compra excluida', null, 3000, 'conta_corrente', 'pix',
     'Farmácia', 'debito', '{"teste": true}'::jsonb, true,
     '2026-12-02T10:00:00-03:00', '2026-12-03T10:00:00-03:00', 'webhook',
     '2026-12-01T14:00:00-03:00');

-- Sync tenta recategorizar tudo para Outros e mudar os demais campos,
-- e ainda insere uma transação nova.
select public.upsert_muse_transactions(jsonb_build_array(
    jsonb_build_object(
        'id', 'manual-1', 'external_id', 'ext-manual', 'item_id', 'item',
        'account_id', 'conta', 'data_hora', '2026-12-01T12:00:00-03:00',
        'descricao', 'Compra corrigida na Pluggy', 'estabelecimento', 'Recebedor Novo',
        'valor_centavos', 1500, 'origem', 'conta_corrente',
        'forma_pagamento', 'boleto', 'categoria', 'Outros', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', 'novo')
    ),
    jsonb_build_object(
        'id', 'automatica-1', 'external_id', 'ext-automatica', 'item_id', 'item',
        'account_id', 'conta', 'data_hora', '2026-12-01T13:00:00-03:00',
        'descricao', 'Compra automatica', 'estabelecimento', 'Loja Nova',
        'valor_centavos', 2000, 'origem', 'conta_corrente',
        'forma_pagamento', 'pix', 'categoria', 'Compras', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', true)
    ),
    jsonb_build_object(
        'id', 'manual-excluida-1', 'external_id', 'ext-excluida', 'item_id', 'item',
        'account_id', 'conta', 'data_hora', '2026-12-01T14:00:00-03:00',
        'descricao', 'Compra excluida', 'estabelecimento', null,
        'valor_centavos', 3000, 'origem', 'conta_corrente',
        'forma_pagamento', 'pix', 'categoria', 'Outros', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', true)
    ),
    jsonb_build_object(
        'id', 'nova-1', 'external_id', 'ext-nova', 'item_id', 'item',
        'account_id', 'conta', 'data_hora', '2026-12-04T12:00:00-03:00',
        'descricao', 'Compra nova', 'estabelecimento', null,
        'valor_centavos', 4000, 'origem', 'conta_corrente',
        'forma_pagamento', 'pix', 'categoria', 'Transporte', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', true)
    )
));

-- Restauração da excluída (update separado, como no sync) e novo upsert:
-- restaurada_em e a categoria manual sobrevivem.
update public.transactions
set excluida_em = null, exclusao_fonte = null,
    restaurada_em = '2026-12-05T10:00:00-03:00'
where id = 'manual-excluida-1';

select public.upsert_muse_transactions(jsonb_build_array(
    jsonb_build_object(
        'id', 'manual-excluida-1', 'external_id', 'ext-excluida', 'item_id', 'item',
        'account_id', 'conta', 'data_hora', '2026-12-01T14:00:00-03:00',
        'descricao', 'Compra excluida', 'estabelecimento', null,
        'valor_centavos', 3100, 'origem', 'conta_corrente',
        'forma_pagamento', 'pix', 'categoria', 'Outros', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', true)
    )
));

-- Idempotência: repetir o mesmo upsert não muda o resultado.
select public.upsert_muse_transactions(jsonb_build_array(
    jsonb_build_object(
        'id', 'manual-1', 'external_id', 'ext-manual', 'item_id', 'item',
        'account_id', 'conta', 'data_hora', '2026-12-01T12:00:00-03:00',
        'descricao', 'Compra corrigida na Pluggy', 'estabelecimento', 'Recebedor Novo',
        'valor_centavos', 1500, 'origem', 'conta_corrente',
        'forma_pagamento', 'boleto', 'categoria', 'Outros', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', 'novo')
    )
));

do $$
begin
    -- Linha manual: categoria preservada, resto atualizado, marcador e
    -- created_at intactos.
    if not exists (
        select 1 from public.transactions
        where id = 'manual-1'
            and categoria = 'Mercado'
            and descricao = 'Compra corrigida na Pluggy'
            and estabelecimento = 'Recebedor Novo'
            and valor_centavos = 1500
            and forma_pagamento = 'boleto'
            and categoria_manual
            and categoria_manual_em = '2026-12-02T09:00:00-03:00'::timestamptz
            and created_at = '2026-12-01T12:00:00-03:00'::timestamptz
    ) then
        raise exception 'Categoria manual não foi preservada ou campos não atualizaram';
    end if;

    -- Linha automática: recategoriza normalmente.
    if not exists (
        select 1 from public.transactions
        where id = 'automatica-1' and categoria = 'Compras'
            and not categoria_manual and categoria_manual_em is null
    ) then
        raise exception 'Linha automática não recategorizou';
    end if;

    -- Linha nova nasce automática.
    if not exists (
        select 1 from public.transactions
        where id = 'nova-1' and categoria = 'Transporte'
            and not categoria_manual and categoria_manual_em is null
    ) then
        raise exception 'Linha nova não nasceu automática';
    end if;

    -- Tombstone e restauração sobrevivem ao upsert, com a categoria manual.
    if not exists (
        select 1 from public.transactions
        where id = 'manual-excluida-1'
            and categoria = 'Farmácia'
            and valor_centavos = 3100
            and excluida_em is null and exclusao_fonte is null
            and restaurada_em = '2026-12-05T10:00:00-03:00'::timestamptz
            and categoria_manual
            and categoria_manual_em = '2026-12-02T10:00:00-03:00'::timestamptz
    ) then
        raise exception 'Restauração ou categoria manual da excluída não sobreviveu';
    end if;

    -- Check de consistência rejeita marcador sem timestamp e o inverso.
    begin
        insert into public.transactions (
            id, external_id, item_id, account_id, data_hora, descricao,
            valor_centavos, origem, forma_pagamento, categoria, tipo,
            categoria_manual, categoria_manual_em
        ) values (
            'inconsistente-1', 'ext', 'item', 'conta', now(), 'Teste',
            100, 'conta_corrente', 'pix', 'Outros', 'debito', true, null
        );
        raise exception 'Check aceitou manual sem timestamp';
    exception when check_violation then
        null;
    end;
    begin
        insert into public.transactions (
            id, external_id, item_id, account_id, data_hora, descricao,
            valor_centavos, origem, forma_pagamento, categoria, tipo,
            categoria_manual, categoria_manual_em
        ) values (
            'inconsistente-2', 'ext', 'item', 'conta', now(), 'Teste',
            100, 'conta_corrente', 'pix', 'Outros', 'debito', false, now()
        );
        raise exception 'Check aceitou timestamp sem manual';
    exception when check_violation then
        null;
    end;

    if has_function_privilege('anon', 'public.upsert_muse_transactions(jsonb)', 'execute')
        or has_function_privilege('authenticated', 'public.upsert_muse_transactions(jsonb)', 'execute')
        or not has_function_privilege('service_role', 'public.upsert_muse_transactions(jsonb)', 'execute') then
        raise exception 'Privilégios do RPC de upsert incorretos';
    end if;
end;
$$;

rollback;
