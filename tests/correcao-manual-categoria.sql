-- Executar em banco descartável após as migrações 001, 004, 005, 011
-- e 012. Valida a fase 2a da issue #17: check de escopos com
-- categorias:corrigir, feed de correções manuais, consistência de
-- fonte/desfeita e fatura acima do manual no upsert do sync.
begin;

-- Check de escopos aceita o escopo novo e rejeita desconhecido.
insert into public.oauth_access_tokens (token_hash, client_id, scopes, expires_at)
values (
    repeat('a', 64), 'teste', array['categorias:corrigir'],
    now() + interval '30 minutes'
);
do $$
begin
    begin
        insert into public.oauth_access_tokens (
            token_hash, client_id, scopes, expires_at
        ) values (
            repeat('b', 64), 'teste', array['admin'],
            now() + interval '30 minutes'
        );
        raise exception 'Check de escopos aceitou escopo desconhecido';
    exception when check_violation then
        null;
    end;
end;
$$;

insert into public.transactions (
    id, external_id, item_id, account_id, data_hora, descricao,
    estabelecimento, valor_centavos, origem, forma_pagamento, categoria,
    tipo, raw_payload, categoria_manual, categoria_manual_em,
    categoria_manual_desfeita_em, categoria_manual_fonte
) values
    ('corrigida-1', 'ext-corrigida', 'item', 'conta',
     '2026-12-01T12:00:00-03:00', 'Compra corrigida', 'Loja', 1000,
     'conta_corrente', 'debito', 'Mercado', 'debito',
     '{"teste": true}'::jsonb, true, '2026-12-10T09:00:00-03:00',
     null, 'app'),
    ('desfeita-1', 'ext-desfeita', 'item', 'conta',
     '2026-12-02T12:00:00-03:00', 'Compra desfeita', 'Loja', 2000,
     'conta_corrente', 'pix', 'Compras', 'debito',
     '{"teste": true}'::jsonb, false, null,
     '2026-12-11T09:00:00-03:00', 'api'),
    ('fatura-manual-1', 'ext-fatura', 'item', 'conta',
     '2026-12-03T12:00:00-03:00', 'Compra qualquer', null, 3000,
     'conta_corrente', 'debito', 'Compras', 'debito',
     '{"teste": true}'::jsonb, true, '2026-12-10T10:00:00-03:00',
     null, 'api'),
    ('boleto-cartao-manual-1', 'ext-boleto-cartao', 'item', 'conta',
     '2026-12-04T12:00:00-03:00', 'Compra no cartao', null, 4000,
     'cartao_credito', 'cartao', 'Compras', 'debito',
     '{"teste": true}'::jsonb, true, '2026-12-10T11:00:00-03:00',
     null, 'app');

-- Feed desde o início: correção e desfazer, ordenados pelo evento.
-- Feed com watermark inclusivo no instante do desfazer: só ele e os
-- posteriores (as faturas ainda não sincronizaram neste ponto).
do $$
declare
    ids text[];
begin
    select array_agg(id order by evento, id) into ids
    from (
        select id, greatest(
            coalesce(categoria_manual_em, '-infinity'::timestamptz),
            coalesce(categoria_manual_desfeita_em, '-infinity'::timestamptz)
        ) as evento
        from public.list_muse_correcoes_manuais(null, 100)
    ) feed;
    if ids <> array[
        'corrigida-1', 'fatura-manual-1', 'boleto-cartao-manual-1',
        'desfeita-1'
    ] then
        raise exception 'Feed desde o início incorreto: %', ids;
    end if;

    select array_agg(id) into ids
    from public.list_muse_correcoes_manuais(
        '2026-12-11T09:00:00-03:00'::timestamptz, 100
    );
    if ids <> array['desfeita-1'] then
        raise exception 'Feed com watermark inclusivo incorreto: %', ids;
    end if;

    select array_agg(id) into ids
    from public.list_muse_correcoes_manuais(null, 1);
    if ids <> array['corrigida-1'] then
        raise exception 'Feed com limite incorreto: %', ids;
    end if;
end;
$$;

-- Sync traz as duas linhas manuais como fatura, nos dois caminhos:
-- débito de fatura em conta e boleto registrado no cartão. Fatura
-- vence o manual: Excluir, marcador limpo, desfazer registrado.
select public.upsert_muse_transactions(jsonb_build_array(
    jsonb_build_object(
        'id', 'fatura-manual-1', 'external_id', 'ext-fatura',
        'item_id', 'item', 'account_id', 'conta',
        'data_hora', '2026-12-03T12:00:00-03:00',
        'descricao', 'Pagamento de fatura do cartão de crédito',
        'estabelecimento', null, 'valor_centavos', 3000,
        'origem', 'conta_corrente', 'forma_pagamento', 'boleto',
        'categoria', 'Compras', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', 'novo')
    ),
    jsonb_build_object(
        'id', 'boleto-cartao-manual-1', 'external_id', 'ext-boleto-cartao',
        'item_id', 'item', 'account_id', 'conta',
        'data_hora', '2026-12-04T12:00:00-03:00',
        'descricao', 'PGTO.BOLETO REGISTRADO',
        'estabelecimento', null, 'valor_centavos', 4000,
        'origem', 'cartao_credito', 'forma_pagamento', 'cartao',
        'categoria', 'Compras', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', 'novo')
    ),
    jsonb_build_object(
        'id', 'fatura-nova-1', 'external_id', 'ext-fatura-nova',
        'item_id', 'item', 'account_id', 'conta',
        'data_hora', '2026-12-05T12:00:00-03:00',
        'descricao', 'PGTO FATURA CARTAO',
        'estabelecimento', null, 'valor_centavos', 5000,
        'origem', 'conta_corrente', 'forma_pagamento', 'boleto',
        'categoria', 'Compras', 'tipo', 'debito',
        'parcela_atual', null, 'parcela_total', null,
        'raw_payload', jsonb_build_object('teste', true)
    )
));

do $$
begin
    if exists (
        select 1 from public.transactions
        where id in ('fatura-manual-1', 'boleto-cartao-manual-1')
            and not (
                categoria = 'Excluir'
                and not categoria_manual
                and categoria_manual_em is null
                and categoria_manual_desfeita_em is not null
                and categoria_manual_fonte = 'api'
            )
    ) then
        raise exception 'Fatura não venceu o manual no upsert';
    end if;

    -- Linha nova de fatura já nasce Excluir e automática.
    if not exists (
        select 1 from public.transactions
        where id = 'fatura-nova-1' and categoria = 'Excluir'
            and not categoria_manual and categoria_manual_em is null
    ) then
        raise exception 'Fatura nova não nasceu Excluir/automática';
    end if;

    -- Boleto genérico em conta não é fatura.
    if public.muse_eh_pagamento_fatura(
        'PAGAMENTO DE BOLETO', 'debito', 'conta_corrente'
    ) then
        raise exception 'Boleto genérico em conta virou fatura';
    end if;
    if not public.muse_eh_pagamento_fatura(
        'PAGAMENTO DE BOLETO', 'debito', 'cartao_credito'
    ) then
        raise exception 'Boleto no cartão não virou fatura';
    end if;

    -- Fonte fora de api/app é rejeitada pelo check.
    begin
        update public.transactions
        set categoria_manual_fonte = 'chat'
        where id = 'corrigida-1';
        raise exception 'Check aceitou fonte inválida';
    exception when check_violation then
        null;
    end;

    -- Privilégios fechados das funções novas.
    if has_function_privilege(
            'anon', 'public.list_muse_correcoes_manuais(timestamptz, integer)', 'execute')
        or has_function_privilege(
            'authenticated', 'public.list_muse_correcoes_manuais(timestamptz, integer)', 'execute')
        or not has_function_privilege(
            'service_role', 'public.list_muse_correcoes_manuais(timestamptz, integer)', 'execute')
        or has_function_privilege(
            'anon', 'public.muse_eh_pagamento_fatura(text, text, text)', 'execute')
        or not has_function_privilege(
            'service_role', 'public.muse_eh_pagamento_fatura(text, text, text)', 'execute') then
        raise exception 'Privilégios das funções da 012 incorretos';
    end if;
end;
$$;

rollback;
