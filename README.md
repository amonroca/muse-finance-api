# Muse Finance API

Backend REST para integrar itens Pluggy ao Muse, com PostgreSQL no Supabase e execução local ou na Vercel. Esta implementação é para uma única instalação do Muse: um token dá acesso a todos os itens sincronizados. Não há isolamento entre usuários ou tenants.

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
tests/                       testes automatizados
```

## Supabase

1. Crie um projeto no [Supabase](https://supabase.com/dashboard) e aguarde seu provisionamento.
2. No SQL Editor, execute integralmente [sql/001_init.sql](sql/001_init.sql). Ele cria `transactions`, `categorization_rules` e `webhook_events`, seus índices, validações, trigger e função de paginação. Use-o em um banco novo: `CREATE TABLE IF NOT EXISTS` não migra tabelas preexistentes.
3. Em Project Settings / API, copie a URL e as chaves **secret** e **publishable** para `SUPABASE_URL`, `SUPABASE_SECRET_KEY` e `SUPABASE_PUBLISHABLE_KEY`. Configure `SUPABASE_JWKS_URL` para `https://SEU-PROJETO.supabase.co/auth/v1/.well-known/jwks.json`. `SUPABASE_SERVICE_ROLE_KEY` continua aceito como fallback legado. Chaves secretas contornam RLS: mantenha-as exclusivamente no servidor e nunca as exponha no Muse ou no Git.
4. As tabelas possuem RLS habilitado, sem políticas públicas, e não concedem acesso a `anon`/`authenticated`. A API usa a service role. Os dados brutos e os logs podem conter informações financeiras sensíveis: limite acesso, retenção e backups conforme sua política de segurança.

`transactions` usa o ID da Pluggy prefixado com `pluggy-tx-` como chave estável, `BIGINT` para centavos e `(data_hora, id)` para ordenação e cursor. São aceitos somente valores não negativos de até `Number.MAX_SAFE_INTEGER` centavos para garantir representação exata no JSON. O tipo indica entrada ou saída. `updated_at` é atualizado em cada upsert.

## Configuração local

Requer Node.js 22.12 ou superior e npm. Crie `.env` a partir de [.env.example](.env.example), sem versionar o arquivo. Preencha as credenciais do Supabase e as credenciais da aplicação Pluggy obtidas no dashboard. Conecte previamente o item do MeuPluggy e obtenha seu `itemId`; esta API não cria conexões nem Connect Tokens.

Gere uma credencial Muse aleatória:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Defina o resultado como `MUSE_API_TOKEN` em `.env` e nas variáveis do projeto Vercel. Opcionalmente configure `PLUGGY_CONNECTOR_ID` com o ID real do conector MeuPluggy para rejeitar itens de outros conectores; sem essa variável, qualquer item acessível pelas credenciais Pluggy pode ser sincronizado. Configure também `PLUGGY_WEBHOOK_SECRET` conforme descrito abaixo.

```sh
npm install
npm run dev
```

O servidor local escuta em `http://localhost:3000`, ou na porta `PORT`. Para produção local, use `npm run build` seguido de `npm start`. Execute `npm run typecheck` e `npm test` para verificar o projeto.

## Deploy na Vercel

Importe o repositório, selecione Node.js 22.x nas configurações do projeto e adicione as variáveis de `.env.example` no ambiente apropriado, sem enviar segredos ao repositório. Publique o projeto. A Vercel encaminha as rotas à função Express em [api/index.ts](api/index.ts); o servidor local não é iniciado na função serverless. O limite de duração configurado é 60 segundos e depende do plano e das configurações da Vercel.

## Credencial Muse

Envie `Authorization: Bearer <MUSE_API_TOKEN>` em **cada** requisição a `/transacoes` e `/sync/item/:itemId`. Ausência ou credencial incorreta retorna `401`. A comparação usa hashes de tamanho fixo e `timingSafeEqual`.

Para rotacionar sem interromper os clientes: configure `MUSE_API_TOKEN_PREVIOUS` com o token atual e `MUSE_API_TOKEN` com o novo; faça um novo deploy, atualize o Muse para enviar o novo token, confirme a migração e remova o token anterior com outro deploy. Durante essa janela ambos continuam válidos. Mantenha tokens fora dos logs.

## Pluggy e webhooks

No dashboard da Pluggy, configure a URL pública HTTPS `https://SEU-DOMINIO/webhooks/pluggy` para eventos de itens e transações. Para autenticação, configure um cabeçalho personalizado `X-Webhook-Secret` no webhook do dashboard e coloque o mesmo valor aleatório em `PLUGGY_WEBHOOK_SECRET`. Com essa variável vazia, o endpoint **não autentica** o chamador, portanto não é apropriado para produção. A URL configurada diretamente em um item ou Connect Token não envia cabeçalhos personalizados: use um webhook do dashboard para este mecanismo. Esta implementação não verifica assinatura HMAC da Pluggy.

Os eventos `item/created`, `item/updated`, `transactions/created` e `transactions/updated` consultam o item e sincronizam todas as páginas das contas correntes e cartões de crédito. O servidor obtém uma API key em `/auth`, renova antecipadamente e tenta novamente uma vez após `401`. Upserts pelo ID tornam reentregas idempotentes. Eventos não tratados são registrados como `ignored`; `transactions/deleted` e `item/deleted` **não removem** registros, exigindo reconciliação operacional. A tabela de logs registra cada tentativa, inclusive reentregas e falhas.

O processamento é síncrono e só responde `200` após concluir; erros retornam `500` para permitir novas tentativas. A Pluggy espera uma resposta em até 10 segundos e pode reenviar o evento se uma sincronização completa demorar mais, inclusive antes do limite da Vercel. Para produção com histórico grande ou alta frequência, implemente uma fila durável e um worker independente: persistir o trabalho antes de responder `202`, com tentativas e monitoramento. Não execute trabalho em background após responder em uma função serverless. Transações em USD são convertidas para BRL usando a cotação PTAX da data ou do último dia útil anterior, e o payload original é preservado em `raw_payload`; outros formatos de moeda não são suportados. Frações de centavo são rejeitadas. Falhas e timeouts exigem monitoramento e eventual sincronização manual.

Sincronização sob demanda:

```sh
curl -X POST "https://SEU-DOMINIO/sync/item/ITEM_UUID" -H "Authorization: Bearer SEU_TOKEN"
```

## Reconciliação agendada

Webhooks só chegam quando a Pluggy atualiza o item; em itens sem auto-sync ativo, a atualização depende de disparo manual no portal Meu Pluggy e os dados param de fluir em silêncio. Para não depender disso, `GET`/`POST /cron/reconcile` pede à Pluggy uma nova coleta de cada item configurado (`PATCH /items/{id}` com as credenciais armazenadas — o equivalente via API da sincronização manual no portal), aguarda a coleta terminar dentro de um orçamento de 40 segundos e sincroniza as transações pelo mesmo caminho do webhook. Se a coleta passar do orçamento, o resultado é `pending` e o webhook `item/updated` sincroniza quando ela terminar.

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

A resposta traz o resultado por item (`outcome`): `updated`, `skipped_too_soon`, `pending`, `needs_attention` (MFA ou credenciais — só o usuário resolve, no portal Meu Pluggy) ou `error`. Uma falha em um item não impede os demais, e cada execução é registrada em `webhook_events` com `event_type = 'cron/reconcile'`.

## Categorização

Regras ativas em `categorization_rules` são avaliadas em ordem de `priority` crescente e depois `id`. `match_field` aceita `descricao`, `estabelecimento`, `origem`, `tipo` ou `keyword` (descrição e estabelecimento); `match_type` aceita `contains`, `equals` ou `starts_with`. A comparação ignora caixa e acentos. Antes das regras do banco, a API aplica exclusões e categorias fixas sugeridas para o MeuPluggy. Em seguida são consultadas subcategoria, categoria e categoria do estabelecimento retornadas pela Pluggy; valores desconhecidos tornam-se `Outros`. O banco aceita as categorias existentes e as categorias `Excluir`, `Aluguel`, `Escola`, `Dízimo`, `Gás`, `Transporte escolar`, `Faculdade`, `Telefone`, `Assinaturas` e `Jogos`.

Exemplo no SQL Editor:

```sql
insert into public.categorization_rules (priority, match_field, match_type, pattern, target_category)
values (10, 'keyword', 'contains', 'padaria', 'Mercado');
```

Mudanças em regras são aplicadas na próxima sincronização; elas não recategorizam registros anteriores automaticamente. Contas bancárias sem método reconhecido usam `debito`, cartões usam `cartao`, e o tipo de movimento vem de `type` da Pluggy. Não há cálculos de fechamento de fatura, ciclo salarial ou metas.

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

`desde` deve ser ISO 8601 com fuso e é **inclusivo** (`>=`): retorna também os registros exatamente na fronteira, portanto o cliente deve deduplicar por `id`. `limite` é inteiro de 1 a 500, padrão 100. Sem `desde` e sem `cursor`, a API devolve os `limite` registros mais recentes em ordem crescente, mas não cria cursor. Para iniciar o histórico a partir de 27/11/2026, use a primeira chamada acima. A resposta contém `transacoes` e `cursor`; continue até `cursor` ser `null`. O cursor preserva a precisão do PostgreSQL e o desempate por ID.

O cursor não cria um snapshot: inserções retroativas, alterações de transações antigas e exclusões não são um feed de mudanças. Um polling baseado apenas na última `data_hora` não consegue detectar esses casos. Para evitar perdas, o Muse deve consultar periodicamente uma janela de sobreposição suficiente e fazer upsert por ID; para garantias completas é necessário implementar um feed baseado em alterações e tombstones. O valor de `data_hora` exposto tem precisão de milissegundos; o cursor conserva a precisão original.

## Referências

- [Autenticação Pluggy](https://docs.pluggy.ai/pt/docs/authentication)
- [Webhooks Pluggy](https://docs.pluggy.ai/pt/docs/developer-tools/webhooks-ref)
- [Transações com cursor](https://docs.pluggy.ai/pt/reference/transaction/transactions-list-by-cursor)
