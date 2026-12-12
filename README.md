# Muse Finance API

Backend REST para integrar itens Pluggy ao Muse, com PostgreSQL no Supabase e execução local ou na Vercel. Esta implementação é para uma única instalação do Muse: um único cliente OAuth2 acessa todos os itens sincronizados. Não há isolamento entre usuários ou tenants.

## Estrutura

```text
api/index.ts                 entrada serverless
src/app.ts                   aplicação Express
src/server.ts                servidor local
src/config/                  configuração
src/controllers/             controladores HTTP
src/db/                      cliente Supabase
src/mappers/                 normalização de transações
src/middlewares/             autenticação
src/repositories/            acesso ao banco
src/routes/                  rotas
src/services/                Pluggy, sincronização e categorização
src/types/                   tipos do domínio
sql/001_init.sql             tabelas, índices, trigger e função de paginação
sql/002_expand_categories.sql categorias expandidas
sql/003_counterparty_categorization.sql memória de contraparte e cache de CNPJ (issue #9)
sql/004_oauth_tokens.sql      access tokens OAuth2 opacos, só hash (issue #6)
sql/009_transaction_tombstones.sql tombstone de exclusões e feed (issue #11)
sql/010_forma_pagamento_detalhada.sql forma_pagamento detalhada (issue #10)
sql/011_categoria_manual.sql  proteção de correção manual de categoria (issue #17)
sql/012_correcao_manual_categoria.sql correção pontual sincronizável (issue #17, fase 2a)
tests/                       testes automatizados
```

## Supabase

1. Crie um projeto no [Supabase](https://supabase.com/dashboard) e aguarde seu provisionamento.
2. No SQL Editor, execute integralmente [sql/001_init.sql](sql/001_init.sql). Ele cria `transactions`, `categorization_rules` e `webhook_events`, seus índices, validações, trigger e função de paginação. Use-o em um banco novo: `CREATE TABLE IF NOT EXISTS` não migra tabelas preexistentes.
3. Em Project Settings / API, copie a URL e a chave **secret** para `SUPABASE_URL` e `SUPABASE_SECRET_KEY`. `SUPABASE_SERVICE_ROLE_KEY` continua aceito como fallback legado. Chaves secretas contornam RLS: mantenha-as exclusivamente no servidor e nunca as exponha no Muse ou no Git.
4. As tabelas possuem RLS habilitado, sem políticas públicas, e não concedem acesso a `anon`/`authenticated`. A API usa a service role. Os dados brutos e os logs podem conter informações financeiras sensíveis: limite o acesso e proteja os backups. Veja [Retenção de dados](#retenção-de-dados-issue-14).

`transactions` usa o ID da Pluggy prefixado com `pluggy-tx-` como chave estável, `BIGINT` para centavos e `(data_hora, id)` para ordenação e cursor. São aceitos somente valores não negativos de até `Number.MAX_SAFE_INTEGER` centavos para garantir representação exata no JSON. O tipo indica entrada ou saída. `updated_at` é atualizado em cada upsert.

## Configuração local

Requer Node.js 22.12 ou superior e npm. Crie `.env` a partir de [.env.example](.env.example), sem versionar o arquivo. Preencha as credenciais do Supabase e as credenciais da aplicação Pluggy obtidas no dashboard. Conecte previamente o item do MeuPluggy e obtenha seu `itemId`; esta API não cria conexões nem Connect Tokens.

Gere uma credencial Muse aleatória:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Defina o resultado como `MUSE_API_TOKEN` em `.env` e nas variáveis do projeto Vercel. Esse token fixo é só o caminho de transição: a autenticação definitiva é o OAuth2 descrito em [Autenticação: OAuth2](#autenticação-oauth2-issue-6), com `OAUTH_CLIENT_ID`/`OAUTH_CLIENT_SECRET_HASH`. Opcionalmente configure `PLUGGY_CONNECTOR_ID` com o ID real do conector MeuPluggy para rejeitar itens de outros conectores; sem essa variável, qualquer item acessível pelas credenciais Pluggy pode ser sincronizado. Configure também `PLUGGY_WEBHOOK_SECRET` conforme descrito abaixo.

```sh
npm install
npm run dev
```

O servidor local escuta em `http://localhost:3000`, ou na porta `PORT`. Para produção local, use `npm run build` seguido de `npm start`. Execute `npm run typecheck` e `npm test` para verificar o projeto.

## Deploy na Vercel

Importe o repositório, selecione Node.js 22.x nas configurações do projeto e adicione as variáveis de `.env.example` no ambiente apropriado, sem enviar segredos ao repositório. Publique o projeto. A Vercel encaminha as rotas à função Express em [api/index.ts](api/index.ts); o servidor local não é iniciado na função serverless. O limite de duração configurado é 60 segundos e depende do plano e das configurações da Vercel.

## Autenticação: OAuth2 (issue #6)

As rotas do Muse usam OAuth2 *client credentials*: o cliente troca `client_id` + `client_secret` por um `access_token` opaco válido por **30 minutos** e usa esse token como Bearer. Só o hash SHA-256 do token é guardado no Supabase (`oauth_access_tokens`, migração `sql/004`); o valor cru existe apenas na resposta da emissão e no cliente. Token expirado ou revogado (`revoked_at` preenchido) retorna `401`; token válido sem o escopo da rota retorna `403`.

Escopos:

| Escopo | Rota |
| --- | --- |
| `transacoes:ler` | `GET /transacoes`, `GET /transacoes/excluidas`, `GET /transacoes/correcoes-manuais` |
| `sync:executar` | `POST /sync/item/:itemId` |
| `revisao:ler` | `GET /revisao/categorias` |
| `revisao:confirmar` | `POST /revisao/categorias/confirmar` |
| `saude:ler` | `GET /saude/itens` |
| `categorias:corrigir` | `POST /transacoes/:id/categoria`, `POST /transacoes/:id/categoria/desfazer` |
| `contas:ler` | `GET /contas/saldos` |

Sem `scope` no pedido, o token nasce com todos; pedir um subconjunto limita o token, e escopo desconhecido retorna `400 invalid_scope`. **Ordem de ativação do escopo novo:** como token sem `scope` nasce com todos, código que conhece um escopo novo antes da migração que o adiciona ao check de `oauth_access_tokens` quebra a emissão sem `scope` com `503` — a migração (a `012`, para `categorias:corrigir`; a `013`, para `contas:ler`) roda **antes** do merge/deploy. O webhook da Pluggy (`PLUGGY_WEBHOOK_SECRET`) e a reconciliação agendada (`CRON_SECRET`) têm autenticação própria e não usam OAuth2.

### Configuração

1. No SQL Editor do Supabase, execute [sql/004_oauth_tokens.sql](sql/004_oauth_tokens.sql) uma única vez. Sem a tabela, emissão e validação OAuth2 falham fechadas (`503`), sem afetar o token fixo da transição.
2. Gere o `client_secret` e o hash dele:

```sh
node -e "const c=require('crypto');const s=c.randomBytes(32).toString('hex');console.log('secret:',s);console.log('hash:',c.createHash('sha256').update(s).digest('hex'))"
```

3. Na Vercel (e no `.env` local), configure `OAUTH_CLIENT_ID` (um identificador qualquer, ex.: `muse`) e `OAUTH_CLIENT_SECRET_HASH` com o hash gerado — o servidor nunca precisa do secret em texto puro. Guarde o secret apenas no cliente (cofre do Muse). Sem essas variáveis, `POST /oauth/token` responde `503` e nenhum token é emitido.

Troca de token (corpo `application/x-www-form-urlencoded`, padrão OAuth2; JSON e `Authorization: Basic` também são aceitos):

```sh
curl -X POST "https://SEU-DOMINIO/oauth/token" \
  -d grant_type=client_credentials \
  -d client_id=muse \
  -d client_secret=SEU_SECRET \
  -d scope=transacoes:ler
# {"access_token":"mfa_...","token_type":"Bearer","expires_in":1800,"scope":"transacoes:ler"}

curl "https://SEU-DOMINIO/transacoes?limite=100" -H "Authorization: Bearer mfa_..."
```

Forma alternativa para o cofre seguro do Muse — que guarda um único segredo por conexão e o injeta num cabeçalho definido, sem montar o corpo form/Basic do OAuth2 padrão: o `client_secret` vai no cabeçalho `X-Client-Secret`, com `client_id`, `grant_type` e `scope` no corpo (form ou JSON). O `client_id` continua explícito e obrigatório. Se o cabeçalho estiver presente, ele tem precedência e qualquer `client_secret` no corpo ou no Basic é ignorado (as fontes nunca são combinadas). Secret errado por essa forma retorna `401 invalid_client` e conta no mesmo rate limiting das outras formas.

```sh
curl -X POST "https://SEU-DOMINIO/oauth/token" \
  -H "X-Client-Secret: SEU_SECRET" \
  -d grant_type=client_credentials \
  -d client_id=muse \
  -d scope=transacoes:ler
```

Todas as rotas retornam erros como `{"erro":{"codigo":"invalid_request","mensagem":"..."}}`. O endpoint de token mantém os códigos `invalid_client`, `invalid_scope`, `unsupported_grant_type` e `invalid_request` nesse formato (em vez do envelope OAuth2 `error`/`error_description`). Tentativas com credencial errada são limitadas por IP (10 falhas em 5 minutos → `429` com `Retry-After`; o contador é em memória por instância serverless, proteção contra força bruta casual). Tokens expirados são apagados oportunisticamente a cada nova emissão. Para revogar tudo na hora: `update public.oauth_access_tokens set revoked_at = now() where revoked_at is null and expires_at > now();`.

Trocar o `client_secret` é manual: gere outro, atualize `OAUTH_CLIENT_SECRET_HASH` na Vercel, faça redeploy e atualize o cliente. Tokens já emitidos continuam válidos até expirar (no máximo 30 minutos), salvo revogação no banco.

### Migração do token fixo (sem downtime)

Durante a transição, as rotas aceitam **tanto** o token fixo (`MUSE_API_TOKEN`/`MUSE_API_TOKEN_PREVIOUS`, com todos os escopos) **quanto** tokens OAuth2. Ordem sugerida:

1. Aplique a migração `004` e configure `OAUTH_CLIENT_ID`/`OAUTH_CLIENT_SECRET_HASH` na Vercel (redeploy). O token fixo continua funcionando.
2. Atualize o cliente (Muse) para trocar as credenciais por token em `POST /oauth/token` e renovar antes dos 30 minutos, pedindo só os escopos de que precisa (o polling, por exemplo, só `transacoes:ler`).
3. Confirme que o fluxo segue normal só com OAuth2 e, então, **remova `MUSE_API_TOKEN` e `MUSE_API_TOKEN_PREVIOUS`** da Vercel e faça redeploy. A partir daí a API fica só-OAuth2: o token fixo antigo passa a receber `401`.

## Pluggy e webhooks

No dashboard da Pluggy, configure a URL pública HTTPS `https://SEU-DOMINIO/webhooks/pluggy` para eventos de itens e transações. Para autenticação, configure um cabeçalho personalizado `X-Webhook-Secret` no webhook do dashboard e coloque o mesmo valor aleatório em `PLUGGY_WEBHOOK_SECRET`. Com essa variável ausente ou vazia, o endpoint rejeita as requisições com status 503. A URL configurada diretamente em um item ou Connect Token não envia cabeçalhos personalizados: use um webhook do dashboard para este mecanismo. Esta implementação não verifica assinatura HMAC da Pluggy.

Os eventos `item/created`, `item/updated`, `transactions/created` e `transactions/updated` consultam o item e sincronizam as páginas das contas correntes e cartões de crédito. Para o request caber no tempo que a Pluggy espera (~10 segundos), `item/updated`, `transactions/created` e `transactions/updated` sincronizam apenas uma **janela recente de 45 dias**; `item/created` mantém a sincronização **completa**, como backfill inicial de um item novo. A reconciliação horária usa uma janela mais ampla, de **90 dias** (ver abaixo), e o sync manual continua completo — é a válvula de escape para backfill ou para corrigir algo fora das janelas. O servidor obtém uma API key em `/auth`, renova antecipadamente e tenta novamente uma vez após `401`. Upserts pelo ID tornam reentregas idempotentes. Eventos não tratados são registrados como `ignored`. `transactions/deleted` e `item/deleted` têm tratamento próprio, descrito em [Exclusões e restaurações](#exclusões-e-restaurações-issue-11). A tabela de logs registra cada tentativa, inclusive reentregas e falhas.

Se um segundo webhook do mesmo item chegar enquanto o sync do primeiro ainda está em andamento **na mesma instância**, ele é registrado como `ignored` e responde `200` imediatamente, sem iniciar um segundo sync nem sobrescrever o estado de saúde. Limitação: instâncias serverless distintas não compartilham esse controle, então retries que caírem em outra instância ainda podem sincronizar em paralelo (os upserts são idempotentes); a reconciliação horária, com sua janela de 90 dias, cobre o que for coalescido pelo dedup.

O processamento é síncrono e só responde `200` após concluir; erros retornam `500` para permitir novas tentativas. A Pluggy espera uma resposta em até 10 segundos e pode reenviar o evento se a sincronização da janela demorar mais, inclusive antes do limite da Vercel. Para produção com histórico grande ou alta frequência, implemente uma fila durável e um worker independente: persistir o trabalho antes de responder `202`, com tentativas e monitoramento. Não execute trabalho em background após responder em uma função serverless. Transações em USD são convertidas para BRL usando a cotação PTAX da data ou do último dia útil anterior, e o payload original é preservado em `raw_payload`; outros formatos de moeda não são suportados. Frações de centavo são rejeitadas. Falhas e timeouts exigem monitoramento e eventual sincronização manual.

As cotações PTAX obtidas com sucesso são armazenadas por data no Supabase e reutilizadas entre invocações. Para ativar o cache persistente, execute [sql/007_exchange_rate_cache.sql](sql/007_exchange_rate_cache.sql) no SQL Editor do Supabase. Sem a migração ou se o cache estiver indisponível, a conversão continua consultando o BCB e usando o cache em memória, com warning no log; cotações indisponíveis não são armazenadas.

Sincronização sob demanda:

```sh
curl -X POST "https://SEU-DOMINIO/sync/item/ITEM_UUID" -H "Authorization: Bearer SEU_TOKEN"
```

O sync manual sincroniza o **histórico completo**, sem janela de datas — diferente do webhook (45 dias) e da reconciliação horária (90 dias). A resposta do sync manual contém `item_id`, `transacoes_processadas` (inseridas + atualizadas), `transacoes_inseridas`, `transacoes_atualizadas`, `transacoes_ignoradas` (inválidas ou não mapeáveis) e `transacoes_duplicadas` (IDs repetidos na página ou registros sem alterações). A comparação inclui o payload original e a categoria, e os upserts continuam ocorrendo para registros inalterados. As contagens comparam com o estado lido antes de cada gravação; gravações concorrentes podem alterar o resultado dessa comparação.

Contas fora do filtro (`BANK`/`CHECKING_ACCOUNT` e `CREDIT`/`CREDIT_CARD`) não são sincronizadas. Cada conta ignorada gera um warning estruturado `conta_ignorada`; o sync manual também retorna `contas_ignoradas` com `quantidade` e `contas`, uma lista de `{ conta_id, motivo }`. O identificador é o UUID da conta, ou `null` se não estiver em formato UUID; não são expostos nome, número, saldo ou subtipo recebido. O motivo é `subtipo_ausente` para subtipo nulo ou ausente e `tipo_ou_subtipo_nao_suportado` nos demais casos. Essas contas não entram em `transacoes_ignoradas`.

## Exclusões e restaurações (issue #11)

Transação excluída na Pluggy não é apagada do banco: ela ganha um **tombstone** (`excluida_em` + `exclusao_fonte`, migração [sql/009_transaction_tombstones.sql](sql/009_transaction_tombstones.sql)) e some de `GET /transacoes`, cujo formato não muda. Isso é reversível e auditável, porque a deleção na Pluggy pode não ser permanente: se a transação reaparecer num sync, o tombstone é limpo e `restaurada_em` é gravado.

**Ordem de ativação:** execute a migração `009` no SQL Editor do Supabase **antes** do merge/deploy desta fase (o deploy da Vercel é automático). Sem ela, o resto da API continua funcionando, mas o webhook `transactions/deleted` falha e é registrado como `failed` (a Pluggy reenvia o evento) e `GET /transacoes/excluidas` responde `503` explicando a migração pendente. A migração é idempotente e pode ser executada novamente.

Comportamento dos eventos (o webhook do dashboard deve estar assinado para todos os eventos, `all`):

- `transactions/deleted` traz só os ids (`transactionIds`, em chunks de até 1.000). A API marca o tombstone em lote, restrito ao item do evento, sem sincronizar e sem tocar o estado de saúde. Id desconhecido ou já excluído é no-op e o evento é registrado como `completed`; payload inválido (item não-UUID, ids ausentes/vazios/acima do teto defensivo de 5.000) retorna `400`.
- `item/deleted` **não apaga transações**: o histórico é o passado do orçamento e fica. O item é registrado na saúde como `error` com detalhe acionável, o que dispara o alerta existente no polling; a ação é remover o item de `PLUGGY_ITEM_IDS` ou reconectá-lo.
- Reaparição: qualquer sync (webhook, reconciliação ou manual) que volte a enxergar uma transação com tombstone limpa a exclusão e grava `restaurada_em`, em update separado do upsert principal. Se a migração `009` ainda não rodou, essa restauração degrada com warning e o sync segue normalmente.
- Fechamento de fatura pode deletar uma transação e recriá-la com id novo, sem ligação entre os ids: a antiga sai pelo tombstone e a nova entra pelo sync normal, sem contagem dupla na API.

Feed para o cliente consumir as mudanças (mesmo escopo `transacoes:ler` de `GET /transacoes`):

```sh
curl "https://SEU-DOMINIO/transacoes/excluidas?desde=2026-12-12T00%3A00%3A00-03%3A00&limite=100" \
  -H "Authorization: Bearer SEU_TOKEN"
# {"excluidas":[{"id":"pluggy-tx-...","excluida_em":"2026-12-12T12:00:00.000-03:00",
#   "restaurada_em":null,"data_hora":"2026-12-09T12:34:00.000-03:00",
#   "descricao":"...","valor_centavos":1000,"tipo":"debito"}]}
```

Semântica do feed: `desde` é **inclusivo** sobre o instante do evento mais recente de cada transação (o maior entre `excluida_em` e `restaurada_em`); sem `desde`, retorna desde o início. A ordem é por esse instante e pelo `id`; `limite` vai de 1 a 500, padrão 100. O cliente avança o watermark para o maior instante retornado e repete a chamada inclusiva, deduplicando por `id` — o mesmo padrão de `desde` em `GET /transacoes`. Linha com `excluida_em` preenchido é exclusão vigente; linha só com `restaurada_em` é reaparição. Os campos de snapshot (`data_hora`, `descricao`, `valor_centavos`, `tipo`) ajudam o cliente a casar lançamentos legados. O tombstone é guardado indefinidamente (é pequeno; o `raw_payload` continua expurgado em 90 dias pela retenção), para um cliente offline não perder a deleção.

Nesta fase, só a API muda: a remoção do lançamento já importado no Controle de Gastos (coluna `external_id` no app e watermark de exclusões no poller) vem nas fases seguintes da issue #11. Até lá, uma transação excluída some de `GET /transacoes` e aparece no feed, mas o lançamento antigo continua no app.

## Forma de pagamento e estabelecimento (issue #10)

`GET /transacoes` mantém formato, ordem e cursor; só os valores de `forma_pagamento` e `estabelecimento` ficaram mais fiéis ao payload da Pluggy. Antes, tudo que não era Pix ou dinheiro virava `debito` e o estabelecimento vinha só de `merchant.name` (nulo em quase todo Pix e boleto).

Valores de `forma_pagamento`, derivados de `operationType`/`paymentMethod` com match exato ou prefixo controlado (nada de substring: `CASHBACK` não é dinheiro):

| Valor | Quando |
| --- | --- |
| `cartao` | compra de cartão de crédito, pela origem da conta |
| `pix` | `PIX` |
| `dinheiro` | `CASH` exato |
| `boleto` | débito `BOLETO` |
| `ted` | débito `TED` ou `DOC` |
| `tarifa` | débito `TARIFA` ou `TARIFA_*` |
| `saque` | débito `SAQUE` |
| `convenio` | débito `CONVENIO_ARRECADACAO` (arrecadação/débito automático de contas) |
| `debito` | compra no débito e fallback (`PAGAMENTO`, `OUTROS`, `OPERACAO_CREDITO` etc.) |

Os valores detalhados (`boleto`, `ted`, `tarifa`, `saque`, `convenio`) só aparecem em **débito** de conta corrente. Crédito mantém o comportamento anterior (`pix`, `dinheiro` ou fallback `debito`), sem valor novo inventado para entrada de dinheiro.

`estabelecimento` é `merchant.name` quando existe; sem ele, em débito, é o nome do recebedor (`paymentData.receiver.name`, com trim e teto de 120 caracteres) — é o que identifica Pix, boleto, TED e convênio. Em crédito fica nulo, porque o recebedor é o próprio usuário. Só o nome é gravado, nunca documento (CPF/CNPJ). Preencher o estabelecimento **não muda a categorização**: as camadas por documento/CNAE/memória e o fallback continuam enxergando só `merchant.name`, e o nome do recebedor não vira chave de memória.

**Ordem de ativação:** primeiro o cliente (Controle de Gastos e regras de importação) conhecendo os valores novos, depois a migração [sql/010_forma_pagamento_detalhada.sql](sql/010_forma_pagamento_detalhada.sql) no SQL Editor do Supabase, e só então o merge/deploy da API (o deploy da Vercel é automático). Se a API subir antes da migração, o sync não quebra: o upsert detecta a rejeição do check antigo, regrava o lote com as formas detalhadas como `debito` e registra um warning; quando a migração rodar, o próximo sync corrige os valores. A migração é idempotente e pode ser executada novamente. Transações antigas são corrigidas conforme voltam a passar pelo sync (janelas de webhook/reconciliação); o histórico completo é corrigido pelo modo `--forma-estabelecimento` do script de reclassificação, descrito a seguir.

### Reclassificação histórica de forma e estabelecimento (fase 3)

O script de reclassificação tem um modo separado que corrige **só** `forma_pagamento` e `estabelecimento` do histórico, a partir do `raw_payload` já salvo e com a mesma função de derivação do sync. Ele não instancia o categorizador, não lê regras de categoria e o update grava somente essas duas colunas — categoria, inclusive correção manual, fica intocada (o risco de sobrescrever correção manual é da issue #17 e pertence ao modo padrão do script, ver abaixo). Guardas: linha sem `raw_payload` é pulada e contada, nunca recalculada nem apagada; linha excluída (tombstone) é pulada e contada; estabelecimento já preenchido nunca é sobrescrito, só nulo é preenchido, e derivado divergente de um valor já gravado vira alerta no relatório. A paginação é por cursor `(data_hora, id)` e a operação é idempotente.

Ordem de execução (gates): dry-run, aprovação do relatório, `--apply`, dry-run de novo com zero mudanças como prova de idempotência. O relatório tem só contagens — transições de forma, estabelecimento preenchido por forma, alertas, quebra por ano-mês — sem nome de recebedor, documento ou descrição. Pré-requisitos: migrações `sql/009` e `sql/010` aplicadas e as variáveis do Supabase no `.env` local. **Prazo:** rode antes de a retenção de 90 dias começar a expurgar o `raw_payload`, por volta de março/2027; linha com payload expurgado fica como está para sempre.

Rode pelo `tsx` direto — no PowerShell, `npm run reclassify -- --flag` perde a flag e o script cai no modo padrão (de categorias) sem avisar:

```sh
npx tsx scripts/reclassify-history.ts --forma-estabelecimento           # dry-run: só o relatório
npx tsx scripts/reclassify-history.ts --forma-estabelecimento --apply   # grava, após aprovar o relatório
npx tsx scripts/reclassify-history.ts --forma-estabelecimento           # de novo: zero mudanças
```

## Reconciliação agendada

Webhooks só chegam quando a Pluggy atualiza o item; em itens sem auto-sync ativo, a atualização depende de disparo manual no portal Meu Pluggy e os dados param de fluir em silêncio. Para não depender disso, `GET`/`POST /cron/reconcile` pede à Pluggy uma nova coleta de cada item configurado (`PATCH /items/{id}` com as credenciais armazenadas — o equivalente via API da sincronização manual no portal), aguarda a coleta terminar dentro de um orçamento de 40 segundos e sincroniza as transações de uma **janela de 90 dias** — mais ampla que a do webhook (45 dias), como rede de segurança para eventos perdidos ou coalescidos pelo dedup, sem paginar o histórico completo a cada hora. Se a coleta passar do orçamento, o resultado é `pending` e o webhook `item/updated` sincroniza quando ela terminar.

Configuração:

- `PLUGGY_ITEM_IDS`: UUIDs dos itens separados por vírgula. Sem ela, o endpoint responde `503`.
- `CRON_SECRET`: segredo do endpoint. A chamada exige `Authorization: Bearer <CRON_SECRET>`; sem a variável configurada o endpoint recusa todas as chamadas (fail-closed). O mesmo valor precisa estar configurado na Vercel e no Vault do Supabase (ver agendamento abaixo). Na Vercel, o cron envia esse cabeçalho automaticamente quando a variável está definida no projeto.

### Agendamento principal: cron do Supabase (de hora em hora)

O agendador principal é o cron do próprio Supabase (`pg_cron` + `pg_net`), que chama o endpoint de hora em hora — o intervalo mínimo de atualização da Pluggy por item (aplicações novas: 1 hora; pedir antes disso retorna `409` e o resultado é `skipped_too_soon`, sem tratar como falha). Rode o SQL abaixo uma única vez no SQL Editor do Supabase, substituindo o placeholder pelo mesmo valor de `CRON_SECRET` configurado na Vercel:

```sql
-- Reconciliação agendada da muse-finance-api (issue #1).
-- Rode uma única vez no SQL Editor do Supabase.

-- 1) Extensões: pg_cron agenda, pg_net faz a chamada HTTP.
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 2) Guarda o CRON_SECRET no Vault (não fica em texto puro no job).
--    Substitua o placeholder pelo MESMO valor configurado na Vercel.
--    Rode uma única vez; para trocar o valor depois, use vault.update_secret.
select vault.create_secret('SUBSTITUA_PELO_MESMO_CRON_SECRET_DA_VERCEL', 'finance_api_cron_secret');

-- 3) Job de hora em hora (minuto 5, horário UTC) chamando o endpoint.
--    O timeout de 55s cobre a espera pela coleta da Pluggy (até ~40s).
select cron.schedule(
  'finance-api-reconcile',
  '5 * * * *',
  $$
  select net.http_post(
    url := 'https://muse-finance-api-eta.vercel.app/cron/reconcile',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'finance_api_cron_secret'
      )
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  ) as request_id;
  $$
);

-- Verificação (rode quando quiser conferir):
--   select jobid, jobname, schedule, active from cron.job;
--   select * from cron.job_run_details order by start_time desc limit 10;
--   select * from net._http_response order by created desc limit 10;
--   (cada execução também é registrada em public.webhook_events
--    com event_type = 'cron/reconcile')

-- Para remover o job:
--   select cron.unschedule('finance-api-reconcile');
```

Ressalvas do cron do Supabase: os horários do `pg_cron` são sempre UTC; no plano gratuito, o projeto pausa após cerca de 7 dias sem atividade e o cron para junto (nesta API o banco é usado o tempo todo, então o risco é baixo); e o `pg_cron` não tem retry nem alerta de falha — a repetição de hora em hora e o registro de cada execução em `webhook_events` cobrem o básico.

### Redundância: cron diário da Vercel

O `vercel.json` também agenda a reconciliação uma vez por dia (`0 9 * * *` UTC, ou seja, entre 06:00 e 06:59 em São Paulo), como rede de segurança caso o job do Supabase pare. No plano Hobby da Vercel, cron jobs rodam no máximo uma vez por dia, em qualquer minuto dentro da hora agendada; uma expressão mais frequente faz o deploy falhar. Chamadas sobrepostas dos dois agendadores são inofensivas: a Pluggy responde `409` e o resultado é `skipped_too_soon`.

A resposta traz o resultado por item (`outcome`): `updated`, `skipped_too_soon`, `managed_externally`, `pending`, `needs_attention` (MFA ou credenciais — só o usuário resolve, no portal Meu Pluggy) ou `error`. Uma falha em um item não impede os demais, e cada execução é registrada em `webhook_events` com `event_type = 'cron/reconcile'`. Ao concluir, `cron/reconcile-summary` registra os outcomes e as contagens, sem detalhes ou payload bruto: `sincronizados` conta `updated`, `skipped_too_soon` e `managed_externally` (todos sincronizam o que estiver disponível); `falhas` conta `error` e `needs_attention`; `ignorados` conta `pending` (coleta ainda em andamento, aguardando webhook). O evento-resumo fica `failed` quando há qualquer `error` ou `needs_attention`, enquanto a resposta e o evento principal `cron/reconcile` ficam `ok`/`completed` quando não há `error` — `needs_attention` é indicado no resultado por item e no resumo. Falha ao registrar o resumo não interrompe a resposta.

Cada item sincronizado com sucesso também inclui `contas_ignoradas` no mesmo formato do sync manual; para itens não sincronizados ou com falha o campo é `null`, não uma contagem zero.

**Itens Meu Pluggy** (issue #31): conexões criadas dentro do Meu Pluggy não aceitam update via API — o `PATCH /items/{id}` responde `400 MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED`. O Meu Pluggy atualiza as conexões originais automaticamente a cada 24 horas (ou manualmente no portal) e o item na API apenas reflete. Para esses itens, a reconciliação não força update nem gera alerta: o resultado é `managed_externally` e ela apenas sincroniza as transações que já estiverem disponíveis — é essa coleta horária que traz o que o portal atualizou. Se o item refletir um erro de login/MFA de verdade, o resultado continua sendo `needs_attention`.

## Retenção de dados (issue #14)

Execute integralmente [sql/008_data_retention.sql](sql/008_data_retention.sql) no SQL Editor do Supabase, após `sql/001_init.sql`. A migração habilita `pg_cron` e agenda `finance-api-data-retention` diariamente às 03:30 UTC; pode ser executada novamente sem duplicar o job. Até a migração ser aplicada, não há expurgo automático.

Em cada execução, transações com `created_at` há **mais de 90 dias** têm somente `raw_payload` anulado; eventos de `webhook_events` com `created_at` há mais de 90 dias são removidos, inclusive reconciliações e alertas de saúde. O limite exato de 90 dias não é removido. Transações e campos normalizados permanecem; o trigger existente atualiza `updated_at` quando o payload é anulado. O estado atual em `pluggy_item_health` não é apagado. Dados de contraparte disponíveis apenas no payload antigo deixam de estar disponíveis para a fila de revisão de categorias.

Uma sincronização pode gravar novamente o payload de uma transação antiga; ele será anulado na próxima limpeza. O prazo é verificado diariamente, não em tempo real. O job também para quando o projeto Supabase está pausado e volta a executar no próximo horário após a retomada. A política não apaga dados de backups.

Para executar a limpeza manualmente, com o mesmo usuário que aplicou a migração, ou verificar o agendamento e o estado das execuções, use o SQL Editor:

```sql
select public.purge_expired_payloads();
select jobid, jobname, schedule, active from cron.job where jobname = 'finance-api-data-retention';
select status, start_time, end_time from cron.job_run_details
where jobid = (select jobid from cron.job where jobname = 'finance-api-data-retention')
order by start_time desc limit 10;
```

Cada limpeza registra no log do PostgreSQL somente as contagens de payloads anulados e eventos removidos, sem conteúdo ou identificadores. As retenções dos logs da plataforma são independentes desta política. A função não concede execução a `public`, `anon` ou `authenticated`.

## Saúde dos itens da Pluggy

O estado de cada item é persistido em `pluggy_item_health` (migração `sql/005_item_health.sql`) e alimentado por todas as fontes: reconciliação horária, webhooks da Pluggy (`item/error` inclusive; eventos desconhecidos ficam registrados em `webhook_events` como ignorados, sem tocar o estado) e sync manual. Sem a tabela, tudo continua funcionando como antes — o registro degrada com warning — e só `GET /saude/itens` responde `503` explicando a migração pendente.

A transição para `needs_attention` ou `error` gera um registro distinto em `webhook_events` (`event_type = 'item/health-alert'`) e um log de erro estruturado, **uma única vez por transição**: permanecer no estado só incrementa `falhas_consecutivas`, sem repetir o alerta a cada hora. A volta para `ok` (ou `managed_externally`, no caso dos itens Meu Pluggy) registra `item/health-recovered` e zera o contador.

Itens em `PLUGGY_ITEM_IDS` sem registro aparecem como `desconhecido`. A idade da última verificação é calculada no servidor: após **2 horas**, o status exibido passa a `stale`. Ambos tornam `ok` falso; o registro persistido não é alterado.

Consulta (escopo `saude:ler`):

```bash
curl -s https://SUA-API.vercel.app/saude/itens \
  -H "Authorization: Bearer <access_token com escopo saude:ler>"
# {"ok":false,"itens":[{"item_id":"...","status":"needs_attention",
#   "detalhe":"...","pluggy_status":"WAITING_USER_INPUT",
#   "ultima_verificacao":"...","ultima_sincronizacao_ok":"...",
#   "estado_desde":"...","falhas_consecutivas":11,
#   "acao_recomendada":"Reautenticar o item no portal Meu Pluggy ..."}]}
```

| Status | Significado | O que fazer |
| --- | --- | --- |
| `ok` | Última verificação sincronizou | Nada |
| `managed_externally` | Item Meu Pluggy: o portal atualiza a cada 24h e a reconciliação só coleta o disponível | Nada |
| `updating` | Coleta em andamento na Pluggy | Aguardar a próxima reconciliação |
| `needs_attention` | A conexão com o banco pede confirmação/MFA ou as credenciais falharam | Reautenticar o item no portal Meu Pluggy; depois a reconciliação volta a coletar sozinha |
| `error` | Falha na coleta/sincronização | Verificar o item no portal e os logs; se persistir, reconectar |
| `desconhecido` | Sem verificação registrada | Aguardar a próxima reconciliação |
| `stale` | Última verificação há mais de 2 horas | Verificar a reconciliação e os logs da API |

Ativação: execute [sql/005_item_health.sql](sql/005_item_health.sql) uma única vez no SQL Editor do Supabase. Além da tabela de saúde, ele atualiza o check de escopos de `oauth_access_tokens` para incluir `saude:ler` (sem isso, emitir token com o escopo novo falha). Depois, execute [sql/006_item_health_managed_externally.sql](sql/006_item_health_managed_externally.sql) para o status `managed_externally` dos itens Meu Pluggy poder ser gravado — sem ele, a reconciliação e a coleta funcionam normalmente, mas o registro de saúde desses itens degrada com warning até a migração rodar. Nenhuma variável de ambiente nova.

## Saldos das contas

`GET /contas/saldos` (escopo `contas:ler`) consulta as contas dos itens em `PLUGGY_ITEM_IDS` na Pluggy e devolve, por item, as contas (corrente e cartão) com saldo em centavos com sinal (`saldo_centavos`, `null` quando a Pluggy não informa), moeda e `atualizado_em` quando presente, mais `total_contas_correntes_brl_centavos` somando só as contas-correntes em BRL. Falha em um item não derruba os outros: o item volta com `erro` estruturado. Número de conta, agência e documentos nunca são expostos.

**Frescor:** os itens são proxy do Meu Pluggy, então o saldo reflete a última atualização do portal (a cada 24 horas ou sync manual), não o saldo em tempo real do banco — `atualizado_em` indica essa idade.

```bash
curl -s https://SUA-API.vercel.app/contas/saldos \
  -H "Authorization: Bearer <access_token com escopo contas:ler>"
# {"consultado_em":"...","itens":[{"item_id":"...","contas":[
#   {"conta_id":"...","tipo":"BANK","subtipo":"CHECKING_ACCOUNT",
#    "moeda":"BRL","saldo_centavos":190846,"atualizado_em":"..."}]}],
#  "total_contas_correntes_brl_centavos":190846}
```

Ativação: execute [sql/013_contas_ler_escopo.sql](sql/013_contas_ler_escopo.sql) no SQL Editor do Supabase **antes** do merge/deploy (ordem obrigatória, como na `012`: token sem `scope` nasce com todos os escopos e o check do banco precisa aceitar `contas:ler`). Nenhuma variável de ambiente nova.

## Categorização

Pagamentos identificados na descrição como fatura de cartão (débito com descrição iniciada por `pagamento`, `pgto` ou `pagto`, contendo `fatura` e `cartão`) são classificados como `Excluir`, independentemente do valor e da memória de contraparte, para não contar a fatura duas vezes. Boletos genéricos em conta corrente não são identificados como fatura apenas pelo valor; quando necessário, use uma regra de categorização ou a memória de contraparte.

### Correção manual protegida (issue #17)

São três mecanismos diferentes, e não se confundem:

- **Correção manual pontual** — vale só para aquela transação. A linha ganha o marcador `categoria_manual` (+ `categoria_manual_em`, migração [sql/011_categoria_manual.sql](sql/011_categoria_manual.sql)) e o upsert do sync passa a preservar a categoria dela atomicamente no banco, atualizando todo o resto (valor, descrição, forma de pagamento, estabelecimento, payload). Webhook, reconciliação, sync manual e importação não desfazem a correção, e regra ou memória nova também não altera linha protegida. Correções manuais anteriores à migração não são identificáveis com certeza e não ganham backfill automático: toda linha existente nasce automática. A correção em si é feita pelos endpoints abaixo (fase 2a); marcar direto no banco continua possível (`categoria_manual = true` com `categoria_manual_em = now()`, sempre os dois juntos — há check de consistência), mas sem fonte registrada o feed nasce sem `categoria_manual_fonte`.
- **Memória de contraparte** — vale para o grupo (documento ou estabelecimento), confirmada na fila de revisão. Confirmar **não** congela cada transação como manual: as transações seguem a memória conforme a janela de cada sync recategorizar (webhook 45 dias, reconciliação 90 dias, sync manual completo), e uma linha já protegida pontualmente não muda quando a memória muda. Para corrigir o grupo, reconfirme com a categoria certa.
- **Regra de categorização** — pattern sobre descrição/estabelecimento/etc., criada por SQL em `categorization_rules`. É a camada mais fraca antes do fallback e também não altera linha protegida.

**Ordem de ativação:** execute as migrações `011` e `012` no SQL Editor do Supabase **antes** do merge/deploy (o deploy da Vercel é automático). Na `011`, se a API subir antes, o sync não quebra: sem a função RPC `upsert_muse_transactions`, ele cai para o upsert antigo com um warning e a proteção só passa a valer depois da migração. Na `012` a ordem é obrigatória: ela adiciona o escopo `categorias:corrigir` ao check de `oauth_access_tokens`, e token emitido sem `scope` nasce com todos os escopos — código novo antes da migração quebra essa emissão com `503`. As migrações são idempotentes e podem ser executadas novamente.

#### Endpoints de correção (fase 2a)

```sh
# Corrigir a categoria de uma transação (escopo categorias:corrigir).
# fonte é opcional: api (padrão) ou app, para a sincronização ignorar
# o próprio eco no feed.
curl -X POST "https://SEU-DOMINIO/transacoes/pluggy-tx-.../categoria" \
  -H "Authorization: Bearer <access_token com escopo categorias:corrigir>" \
  -H "Content-Type: application/json" \
  -d '{"categoria":"Mercado","fonte":"app"}'
# {"ok":true,"transacao":{"id":"pluggy-tx-...","categoria":"Mercado",
#   "categoria_manual":true,"categoria_manual_em":"2026-12-12T19:00:00.000-03:00"}}

# Desfazer a proteção: a categoria atual fica até o próximo
# sync/reclassify recategorizar. Corpo opcional {"fonte":"app"}.
curl -X POST "https://SEU-DOMINIO/transacoes/pluggy-tx-.../categoria/desfazer" \
  -H "Authorization: Bearer <access_token com escopo categorias:corrigir>" \
  -H "Content-Type: application/json" -d '{}'
```

Regras: categoria fora do enum de 22 é `400` (validação exata, sem normalização — `mercado` não vira `Mercado`); transação inexistente é `404`; excluída (tombstone) e pagamento de fatura são `409` — fatura fica acima do manual, qualquer que seja a categoria pedida, inclusive `Excluir`, para não contar duas vezes e não gravar marcador em fatura. Entrar em `Excluir` manualmente fora de fatura é permitido (transferência própria etc.). Repetir a mesma correção é no-op sem renovar o timestamp, e desfazer linha já automática também é no-op, então retry do cliente não gera evento. Sem as migrações `011`/`012`, a escrita responde `503` e não grava nada — nunca categoria sem marcador. Só correção manual sincroniza com o cliente: recategorização automática nova não desce sozinha para lançamento já importado.

O marcador é exposto em `GET /transacoes` como `categoria_manual`/`categoria_manual_em` (campo aditivo, `false`/`null` em banco pré-`011`), e os eventos vão pelo feed próprio, para correção em transação antiga chegar ao cliente sem depender da janela de sync:

```sh
curl "https://SEU-DOMINIO/transacoes/correcoes-manuais?desde=2026-12-12T00%3A00%3A00-03%3A00&limite=100" \
  -H "Authorization: Bearer <access_token com escopo transacoes:ler>"
# {"correcoes":[{"id":"pluggy-tx-...","categoria":"Mercado",
#   "categoria_manual":true,"categoria_manual_em":"2026-12-12T19:00:00.000-03:00",
#   "categoria_manual_desfeita_em":null,"categoria_manual_fonte":"app",
#   "data_hora":"2026-12-09T12:34:00.000-03:00","descricao":"...",
#   "valor_centavos":1000,"tipo":"debito"}]}
```

Mesma semântica do feed de exclusões: `desde` inclusivo sobre o instante do evento mais recente (o maior entre `categoria_manual_em` e `categoria_manual_desfeita_em` — o desfazer é retido justamente para o feed enxergá-lo), ordem por esse instante e pelo `id`, `limite` de 1 a 500. Sem a migração `012`, o feed responde `503` explicando. Se uma linha protegida virar fatura num sync (descrição mudou), o upsert grava `Excluir`, limpa o marcador e registra o desfazer com fonte `api`, para o cliente remover o lançamento pelo feed.

A categoria dos demais débitos é decidida em camadas por contraparte (issue #9), nesta ordem — a correção manual pontual protegida fica acima de todas, pela preservação no upsert:

1. **Memória manual por documento** — CPF/CNPJ do recebedor (`paymentData.receiver.documentNumber`, validado pelo dígito verificador) confirmado uma vez em `counterparty_memory`. Cobre bem Pix e boleto.
2. **Memória manual por estabelecimento** — `merchant.name` normalizado (sem acentos/caixa/pontuação, sem prefixo de adquirente, sufixo societário ou código de loja) confirmado uma vez. É a camada das compras de cartão/débito, cujo payload não traz documento da loja. Vence a sugestão de CNAE não confirmada.
3. **Sugestão por CNAE** — para CNPJ novo, a API consulta a [BrasilAPI](https://brasilapi.com.br) (dados abertos da Receita, sem chave) e sugere a categoria pelo CNAE principal (mapa inicial em `src/services/cnae.ts`: supermercado/atacado alimentício → `Mercado`, posto → `Combustível`, farmácia → `Farmácia`, restaurante → `Restaurante`, escola → `Educação` etc.; CNAEs ambíguos como banco e imobiliária não geram sugestão). Cada CNPJ é consultado **uma única vez** e fica em `cnpj_cache` para sempre, inclusive o resultado negativo. A sugestão é aplicada de imediato, mas nasce **não confirmada** na memória, aparece na fila de revisão até ser confirmada ou corrigida e **nunca sobrescreve memória manual** — nem se a confirmação acontecer durante um sync. Falha transitória da BrasilAPI não é cacheada nem quebra a sincronização — a próxima camada decide e a consulta é refeita na próxima sync. Há um orçamento de consultas por sincronização para caber no limite da função serverless.
4. **Fallback** — comportamento anterior: exclusões e categorias fixas por descrição, regras ativas de `categorization_rules` em ordem de `priority`/`id` (`match_field` aceita `descricao`, `estabelecimento`, `origem`, `tipo` ou `keyword`; `match_type` aceita `contains`, `equals` ou `starts_with`; comparação sem caixa e acentos) e, por fim, subcategoria/categoria/categoria do estabelecimento da Pluggy. Desconhecidos tornam-se `Outros`.

Créditos não usam as camadas 1–3 (o recebedor é o próprio usuário). Sem as tabelas da migração `003`, a API degrada para o fallback com warning no log — o deploy pode preceder a migração.

### Migração e reclassificação do histórico

1. No SQL Editor do Supabase, execute [sql/003_counterparty_categorization.sql](sql/003_counterparty_categorization.sql) uma única vez. Ele cria `counterparty_memory` e `cnpj_cache`, com RLS habilitado e sem acesso para `anon`/`authenticated`, no mesmo padrão das demais tabelas.
2. Opcionalmente, reclassifique o histórico a partir do `raw_payload` já salvo, sem reconsultar a Pluggy. Rode pelo `tsx` direto — no PowerShell, `npm run reclassify -- --flag` perde a flag e cai no modo padrão sem avisar. Por padrão é dry-run **somente leitura de verdade**: só reporta quantas transações mudariam de categoria, por camada e por transição, sem gravar categoria, memória nem cache de CNAE:

```sh
npx tsx scripts/reclassify-history.ts                    # dry-run, zero escrita
npx tsx scripts/reclassify-history.ts --apply            # grava as mudanças
npx tsx scripts/reclassify-history.ts --sem-brasilapi    # usa só o cache de CNPJ existente
npx tsx scripts/reclassify-history.ts --aquecer-cache-cnae  # dry-run gravando só memória/cache de CNAE
```

O relatório conta separadamente as linhas puladas: correção manual protegida (nunca recategorizada, nem com `--apply` — o update repete a guarda `categoria_manual = false` no banco), excluídas (tombstone) e sem `raw_payload` (expurgado pela retenção; nunca recalculadas só pela descrição). A paginação é por cursor `(data_hora, id)`. Pré-requisitos: migração `003` e, para o `--apply`, a `011` — sem ela o update falha explicando a migração pendente, em vez de gravar sem proteção. Para corrigir só forma de pagamento e estabelecimento do histórico, sem tocar categoria, use o modo `--forma-estabelecimento` descrito em [Forma de pagamento e estabelecimento](#forma-de-pagamento-e-estabelecimento-issue-10).

Confirmações feitas na fila de revisão valem conforme a janela de cada sync recategorizar cada transação (webhook 45 dias, reconciliação 90 dias, sync manual completo); o script é só para aplicar de imediato e enxergar o impacto antes.

### Fila de revisão

Com o mesmo Bearer token de `/transacoes`:

```sh
# O que precisa de decisão: desconhecidos em Outros agrupados por
# contraparte (com sugestão de CNAE quando houver) e sugestões de CNAE
# aplicadas aguardando confirmação.
curl "https://SEU-DOMINIO/revisao/categorias" -H "Authorization: Bearer SEU_TOKEN"

# Confirmar (ou corrigir) a categoria de uma contraparte.
curl -X POST "https://SEU-DOMINIO/revisao/categorias/confirmar" \
  -H "Authorization: Bearer SEU_TOKEN" -H "Content-Type: application/json" \
  -d '{"chave_tipo":"documento","chave":"52998224725","categoria":"Transporte escolar","nome_exibicao":"Ariana"}'
curl -X POST "https://SEU-DOMINIO/revisao/categorias/confirmar" \
  -H "Authorization: Bearer SEU_TOKEN" -H "Content-Type: application/json" \
  -d '{"chave_tipo":"estabelecimento","chave":"Farmácia Central","categoria":"Farmácia"}'
```

`chave_tipo` aceita `documento` (CPF/CNPJ, com ou sem formatação) ou `estabelecimento` (nome como aparece na transação; a normalização é feita no servidor). Grupos só por descrição aparecem na fila com `confirmavel: false` — para eles, crie uma regra em `categorization_rules`:

```sql
insert into public.categorization_rules (priority, match_field, match_type, pattern, target_category)
values (10, 'keyword', 'contains', 'padaria', 'Mercado');
```

Contas bancárias sem método reconhecido usam `debito`, cartões usam `cartao`, e o tipo de movimento vem de `type` da Pluggy. Não há cálculos de fechamento de fatura, ciclo salarial ou metas.

## Polling de transações

Primeira chamada, usando uma janela inicial inclusiva:

```powershell
Invoke-RestMethod `
  -Uri "https://SEU-DOMINIO/transacoes?desde=2026-11-27T00%3A00%3A00-03%3A00&limite=100" `
  -Headers @{ Authorization = "Bearer SEU_TOKEN" }
```

Enquanto `cursor` não for `null`, faça outra chamada enviando exatamente o valor recebido:

```powershell
Invoke-RestMethod `
  -Uri "https://SEU-DOMINIO/transacoes?cursor=CURSOR_RECEBIDO&limite=100" `
  -Headers @{ Authorization = "Bearer SEU_TOKEN" }
```

Não envie `desde` nas chamadas seguintes quando iniciar a primeira chamada com `desde`: o cursor já conserva essa data. Se preferir repetir `desde`, envie o mesmo valor exato usado na primeira chamada. Não envie um novo `desde` diferente durante a mesma sequência.

`desde` deve ser ISO 8601 com fuso e é **inclusivo** (`>=`): retorna também os registros exatamente na fronteira, portanto o cliente deve deduplicar por `id`. `limite` é inteiro de 1 a 500, padrão 100. Parâmetros desconhecidos são ignorados. Sem `desde` e sem `cursor`, a API devolve os `limite` registros mais recentes em ordem crescente, mas não cria cursor. Para iniciar o histórico a partir de 27/11/2026, use a primeira chamada acima. A resposta contém `transacoes` e `cursor`; continue até `cursor` ser `null`. O cursor preserva a precisão do PostgreSQL e o desempate por ID.

O cursor não cria um snapshot: inserções retroativas e alterações de transações antigas não são um feed de mudanças, e um polling baseado apenas na última `data_hora` não consegue detectar esses casos — para evitar perdas, o Muse deve consultar periodicamente uma janela de sobreposição suficiente e fazer upsert por ID. Exclusões e restaurações têm feed próprio, `GET /transacoes/excluidas` (ver abaixo), com watermark pelo instante do evento. O valor de `data_hora` exposto tem precisão de milissegundos; o cursor conserva a precisão original.

## Referências

- [Autenticação Pluggy](https://docs.pluggy.ai/pt/docs/authentication)
- [Webhooks Pluggy](https://docs.pluggy.ai/pt/docs/developer-tools/webhooks-ref)
- [Transações com cursor](https://docs.pluggy.ai/pt/reference/transaction/transactions-list-by-cursor)
