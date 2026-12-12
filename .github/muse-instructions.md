# Instruções para o Copilot — muse-finance-api

API pessoal (usuário único) que coleta transações bancárias via Pluggy, categoriza e expõe para o app Controle de Gastos. Stack: TypeScript/Express em funções serverless na Vercel, Supabase (Postgres) como banco, OAuth2 com tokens opacos.

## Regras gerais

- Escreva código, comentários, documentação e descrições de PR em **português**, seguindo o estilo do README.
- **Escopo mínimo**: resolva a issue sem refatorar o resto do código. Referencie a issue no PR (`Closes #N`).
- Antes de abrir o PR: **typecheck, build e suíte de testes completa verdes**. Toda mudança de comportamento ganha teste novo (mocks, sem rede real).
- Nunca commite segredos, tokens, credenciais ou IDs reais de itens da Pluggy. Configuração somente por variável de ambiente, documentada no `.env.example` e no README.

## Contratos que não mudam sem a issue pedir explicitamente

- Formato de resposta de `GET /transacoes` (ordem cronológica, cursor, campos) — há um cliente em produção dependendo dele.
- Escopos OAuth2 existentes (`transacoes:ler`, `sync:executar`, `revisao:ler`, `revisao:confirmar`, `saude:ler`, `categorias:corrigir`) e o fluxo de token opaco de 30 minutos. Escopo novo exige migração do check de escopos **antes** do deploy: token sem `scope` nasce com todos e a emissão quebra com 503 se o banco ainda não aceita o escopo novo (issue #17, fase 2a).
- Categorias do domínio e as regras de exclusão da importação (pagamento de fatura, transferências próprias etc.).

## Pluggy — itens são do Meu Pluggy

- Os itens configurados são **itens proxy do Meu Pluggy**: não podem ser atualizados via `PATCH /items/{id}`. A API retorna 400 `MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED` — isso **não é erro** nem pede ação do usuário; o Meu Pluggy atualiza as conexões a cada 24 horas e a reconciliação apenas coleta o que já está disponível (estado `managed_externally`).
- Erro de login/MFA refletido no item (`LOGIN_ERROR`, `WAITING_USER_INPUT`, `INVALID_CREDENTIALS`) continua sendo `needs_attention` de verdade.

## Banco e migrações

- Migrações SQL numeradas em `sql/` (próxima: conferir a maior existente + 1), idempotentes quando possível, com **RLS fechado** e `revoke` de `anon`/`authenticated`, como nas existentes.
- O código deve **degradar graciosamente** se uma migração ainda não foi executada: o deploy pode preceder a migração, então nada pode quebrar sem a tabela/coluna nova — no máximo um warning e a funcionalidade nova indisponível (503 explicando a migração pendente, quando for endpoint de leitura).
- Ao adicionar valor a um check constraint, atualize também a migração que o criou, para instalações novas nascerem corretas.

## Segurança

- Endpoints novos nascem autenticados (escopo OAuth2 próprio) e **fail-closed**: sem configuração, negam acesso.
- Nunca exponha segredos, payloads brutos ou documentos (CPF/CNPJ) em respostas, logs ou mensagens de erro.
- Webhooks validam assinatura/segredo antes de processar; evento desconhecido é registrado e ignorado, sem quebrar o fluxo.
