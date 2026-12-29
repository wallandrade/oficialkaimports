# Segurança e performance — KA Imports

> **Última atualização:** 2026-12-29
> Descreve o que *já existe no código*; não especular.

## Changelog

| Data | O quê | Impacto | O que NÃO mudou |
|------|--------|---------|-----------------|
| 2026-12-29 | Log do disparo agendado mascara o telefone | Falha de envio e de teste levam `phoneMask` `***` + 4 dígitos, sem texto e sem token. Credencial do Ka bot só no ambiente | A lista do admin autenticado ainda mostra o número, porque o dono precisa conferir o resultado |
| 2026-11-28 | Tela de senha do site sem widget por cima | Prova social e relâmpago não montam em “Acesso Restrito” nem antes da resposta de `GET /api/is-protected`. O draw da visita única não sai nessa tela. A senha continua só no POST de verificação | Falha da consulta ainda abre a vitrine. A senha não é devolvida no GET |
| 2026-11-28 | Ligar a liberação não abre a loja no meio do save | A data e a mensagem são gravadas antes de `site_release_enabled` = `1`. Desligar continua gravando o `0` primeiro | `decideSiteProtection`. Quem já entrou na sessão |
| 2026-11-28 | Card da senha do site segue o estado efetivo | “Proteção ativa” só com `site: true` em `GET /api/is-protected`. Senha salva com a loja aberta não aparece como proteção. `DELETE` de setting sem `res.ok` não tira a chave da tela. A senha não entra nesse texto | Quem já desbloqueou a sessão continua dentro. A senha não vai para o log nem para `PUBLIC_KEYS` |
| 2026-11-28 | Smoke de boot do bundle no CI | O job `verify` roda `pnpm --filter @workspace/api-server build` e `node .github/smoke-api-boot.mjs` com `if: always()`. O script sobe `dist/index.cjs` com env falso (`CHECKOUT_TOKEN_SECRET` de teste, MySQL numa porta fechada) e espera `GET /api/healthz` 200 `{ status: "ok" }` | Typecheck, testes, `pnpm audit --prod --audit-level=high` e gitleaks. Env de produção |
| 2026-11-28 | Status do backup fora da vitrine e do log | `backup_last_status` e `backup_alert_last_date` não entram em `PUBLIC_KEYS`, `ALLOWED_KEYS` nem em `public-settings.ts`. O GET ainda tira as duas se aparecerem. O alerta e o log do cron não levam telefone, SQL, segredo, host nem usuário do MySQL. O claim do aviso não sobrescreve linha de outra loja | A senha do site, o webhook PIX e a fila de WhatsApp do cliente |
| 2026-11-28 | Token admin na query desligado; checkout sem segredo literal; webhook de atendimento por header | `ADMIN_ALLOW_QUERY_TOKEN` nasce `false`. Sem `CHECKOUT_TOKEN_SECRET` a API não sobe. A flag `SECURITY_REQUIRE_CHECKOUT_TOKEN_SECRET` saiu. `POST /api/whatsapp/support/inbound` lê `x-whatsapp-support-token`. `?token=` só com `WHATSAPP_WEBHOOK_ALLOW_QUERY_TOKEN` (padrão `true`). O CI roda `tsc -b --force` e depois o script `typecheck` de cada pacote, compara com `.github/typecheck-baseline.json` e falha se a contagem subir. Testes, audit e gitleaks seguem mesmo se essa conta falhar. `pnpm audit --prod --audit-level=high` | Cookie e Bearer do admin. Token de convidado e o de corrigir entrega. PIX. O gitleaks do CI olha só o diff |
| 2026-11-24 | Quadro Envio Shopee não avisa o cliente | `PATCH /api/admin/orders/:id/shopee-board-sent` não chama WhatsApp. O log de falha leva `orderId` e `code`, sem SQL, telefone ou texto | O atendimento continua sem gravar o texto. O `PATCH /enviado` do card segue igual |
| 2026-11-22 | Log da moderação de grupo sem telefone nem texto | `whatsapp_group_moderation_log` guarda o id da mensagem, o id do grupo, 4 dígitos, o motivo e a ação. O console leva motivo, ação e 6 dígitos do grupo. A aba mostra `***` + 4 dígitos. A URL da Z-API não entra no log | A fila de envio continua com o texto só na tabela, mascarado na resposta |
| 2026-11-17 | Fila de WhatsApp não devolve o texto nem o telefone inteiro | `GET /api/admin/whatsapp/outbound-queue` exige acesso global. A linha mostra origem, estado, tentativas e `***` + 4 dígitos. `last_error` é um código curto (`http_500`, `timeout`). O worker consulta a cada 60 s e segura `GET_LOCK` só durante um envio | O corpo da mensagem fica na tabela, para o worker reenviar. Não vai para o log |
| 2026-11-16 | Texto da Rota Shopee no atendimento não vai para o log | A tentativa em `POST /api/whatsapp/support/inbound` não grava telefone, ID nem texto. Falha segue o menu e responde 200. Continua atrás do token do atendimento. Não abre rota nova | O inbound do n8n segue com `X-N8N-Shopee-Secret` |
| 2026-11-16 | Log não grava telefone da URL | `console.*` mascara telefone em texto e na query (`***` + 4 últimos). CPF, e-mail, nome, token e os parâmetros `query`, `q`, `phone`, `telefone`, `cpf`, `email`, `nome` e `name` saem como `[REDACTED]`. A consulta da rifa no site vai em `POST /api/raffles/reservations/lookup` com JSON. O GET antigo continua, com o mesmo limite e o mesmo token de checkout | SQL, senha, hash e o corpo da resposta do cliente. A lista que a pessoa vê na rifa não muda |
| 2026-11-16 | Inbound da Rota Shopee fechado sem segredo | `N8N_SHOPEE_SECRET` vazio responde 503. Header diferente: 401, comparação em tempo constante. O segredo não vai na query. Link e mensagem não entram em `PUBLIC_KEYS` nem no `localStorage` da vitrine. Log do disparo não grava telefone, texto nem a URL | Webhook PIX, token de atendimento e os outros `N8N_*` |
| 2026-11-15 | Link de correção de entrega com limite por IP | `GET /api/delivery-correction/:token` aceita 40 leituras em 10 min; o POST aceita 8. Acima disso, 429. O IP vem de `x-real-ip` ou do primeiro `x-forwarded-for`. Token expirado ou já usado responde 410. O POST do n8n só sai em https. O log da falha não grava SQL, CPF, telefone, endereço, e-mail nem token | Senha do site e a manutenção não bloqueiam `/corrigir-entrega`. O documento completo não volta no GET (só a máscara) |
| 2026-11-15 | Log de erro de banco sem SQL nem dado de cliente | `console.*` passa por `sanitizeForLog` antes do stdout (o que o App Platform manda ao Better Stack). Erro de banco grava `code` / `errno` / `sqlState` e uma frase genérica (`Registro duplicado` no `ER_DUP_ENTRY`). A resposta HTTP tira `sql` / `sqlMessage` e troca texto de query por essa frase. `Date` de coluna continua ISO, como no `JSON.stringify`. Cadastro com e-mail repetido continua 409 com o texto de conta já existente | Não há cliente Logtail/Pino no código. E-mail da conta criada continua na resposta de sucesso. Webhook PIX, CORS e senha do site |
| 2026-11-15 | Caso antigo da lista negra só no admin global | `POST` e `DELETE /api/admin/envioecom/loss-blacklist` usam o mesmo `hasGlobalAccess` da aba. O snapshot para a outra loja continua sem número de pedido, CEP de 8 dígitos e cliente | Cookie de checkout, tokens da Yury e o DELETE por pedido |
| 2026-11-15 | TLS do pool MySQL e `robots.txt` | Sem `DATABASE_CA_CERT`, o pool cifra quando a URL pedia SSL, com `rejectUnauthorized: false`. Com o PEM, a verificação fica ligada. `robots.txt` pede para não indexar `/admin`, `/checkout`, `/login`, `/pagamento`, `/payment-link`, `/pix/`, `/rifas/pix/` e `/*/checkout`. Isso não substitui login nem auth | CORS, CSP, webhook, senha do site e o backup R2 |
| 2026-11-13 | Abertura da senha do site no servidor | `GET /api/is-protected` decide com a hora do servidor e manda `Cache-Control: no-store`. A contagem da tela usa o tempo decorrido, não o relógio do celular, e pergunta de novo ao zerar. As chaves `site_release_*` não vão para `PUBLIC_KEYS` nem para o `localStorage` | Quem já tem a senha entra. Falha da primeira consulta continua abrindo a vitrine, como antes. A senha em si não é devolvida |
| 2026-11-13 | Prova social, n8n, custo, catálogo do pedido, KYC e retorno manual | Pedido pago de outra loja sai do widget. Env n8n não manda evento da filial para a loja 1. Custo da loja 1 não nasce na cópia. Edição, troca, declaração KYC, fila de retorno e estorno de reenvio ficam na loja | Loja 1, inclusive tenant nulo/`''` nesses pontos. Token de suporte do env |
| 2026-11-13 | Isolamento de loja no Brevo, no PIX e na diferença | Filial não grava a chave Brevo nem exporta os clientes dela. PIX da filial não cai na conta env/DentPeg da loja 1. Diferença grava `tenant_id` | Loja 1, webhook e seller-scoped |
| 2026-11-08 | PIX aceita o token por transação só pelo hash gravado na criação | `pix_charge_proofs` guarda SHA-256. O corpo não cadastra confiança. `whsec` continua para cobrança que já saiu com ele | Cobrança antiga sem hash e sem `whsec` não confirma sozinha |
| 2026-11-08 | PIX não liquida sem segredo, transação, valor e status exato; log do webhook não grava o corpo | 403/409 em aviso sem prova. Código PIX, cliente e `whsec` saem dos logs de criação/aviso | Sessão admin, CORS, HMAC da Yury e a marcação manual do admin |
| 2026-10-28 | Card não pede senha da baixa Yury | Motoboy/Minas saem sem o campo. O KA não guarda essa senha | Fóz e o snapshot |
| 2026-10-15 | Snapshot de extravio exige Bearer próprio | `LOSS_SYNC_TOKEN` libera o GET. `YURY_LOSS_SYNC_TOKEN` só lê a Yury. Valores iguais não disparam o pull | CORS, checkout token e a aba admin da lista negra |
| 2026-09-27 | Página `/frete` usa o mesmo limite da cotação de prazo | 30 consultas reais por IP a cada 10 min; HTTP 429 na tela | Token de checkout; chave da fila fora de `PUBLIC_KEYS` |
| 2026-09-27 | Prazo do checkout: 30 cotações EnvioEcom reais por IP a cada 10 min; cache não conta; chave fora de `PUBLIC_KEYS` | Acima do limite, HTTP 429; CEP inválido e erro da API continuam HTTP 200 vazio | Token de checkout; rate limit global de escrita |
| 2026-09-27 | Primary da loja 1 vê e-mail/senha EnvioEcom de cada loja em `stores` | Nome da filial + login gravado nela | Filial não lista as outras; conta `env` sem senha |
| 2026-09-27 | `GET /admin/envioecom/accounts` devolve usuário e senha da loja/extras | Admin com `hasGlobalAccess` vê o login no card | Senha da conta `env` não sai; status/config mascarados; token mascarado |
| 2026-09-24 | `Admin` volta a ser import estático | `lazy()` quebrava `/admin` com `reading 'default'` no error boundary | Pausa de poll/SSE com a aba oculta |
| 2026-09-24 | Admin pausa poll/SSE com a aba oculta | Voltar para a aba faz um refresh, não uma rajada | Lista de pedidos, intervalo de 20s com a aba visível, webhook PIX |
| 2026-09-12 | Reset de senha do cliente não loga o plaintext; sessões Bearer daquele user são apagadas neste processo | PATCH admin + `removeCustomerSessionsForUser` | Rate limit / CSP / CORS |
| 2026-09-11 | Busca admin: `onChange` imediato no filho, sem debounce/`startTransition` no input | Nome/nº filtram a cada tecla; `Admin` isolado | CSP / CORS / rate limit; refresh silencioso ainda em transition |
| 2026-09-11 | Busca admin isolada do monólito; poll de visitantes ao vivo num filho; refresh silencioso de pedidos em `startTransition` | Digitação e poll 5s não redesenham o `Admin` | CSP / CORS / rate limit; debounce 300ms |
| 2026-09-10 | Senha de baixa Motoboy/Minas só transita no POST (unlock/exit); não grava no KA | Campo no admin; 10 min na Yury | Snapshot; token de sync; Fóz |
| 2026-08-30 | Webhook estoque Yury com body cru + HMAC (igual cobertura) | `POST /api/webhooks/yury/inventory` antes do `json()` | CORS allowlist e rate limit de checkout iguais |
| 2026-08-29 | GET contas EnvioEcom mascara token/e-mail; senha nunca sai | Extra no JSON só no servidor | CSP / CORS / rate limit iguais |
| 2026-08-28 | Chaves APPCNPay mascaradas no GET admin; PUT `***` no-op; fora de `PUBLIC_KEYS` e `localStorage` | Segredo não vaza no browser/cache | CSP / CORS / rate limit iguais |
| 2026-08-21 | Lista admin leve + debounce na busca; data não dispara GET de stats | Menos JSON e menos rerender | CSP / CORS / rate limit iguais |
| 2026-08-16 | CSP do FE: `frame-src 'self' blob: data: https:` | Comprovante PDF no admin abre no iframe | `object-src 'none'` e `frame-ancestors 'none'` iguais |
| 2026-08-11 | Extração de hardening/ops do código | Evitar remover proteções | Sem tuning de infra |

---

## Segurança observada

- **CORS**: allowlist env `CORS_ALLOWED_ORIGINS` ou default `ka-imports.com` + hosts de tenants no DB (cache TTL) — `app.ts`.
- **Origin enforce** (flag): `SECURITY_ORIGIN_ENFORCE`.
- **Checkout token**: `CHECKOUT_TOKEN_SECRET` é obrigatório no boot (`readCheckoutTokenSecret` em `app.ts`). Vazio interrompe a inicialização. Não há segredo literal no código. A flag `SECURITY_REQUIRE_CHECKOUT_TOKEN_SECRET` não existe mais.
- **Admin na query**: `getTokenFromRequest` só aceita `?token=` se `ADMIN_ALLOW_QUERY_TOKEN=true`. O padrão é `false`. Bearer e cookie `admin_session` continuam.
- **Atendimento WhatsApp**: o token entra em `x-whatsapp-support-token`. A query só vale com `WHATSAPP_WEBHOOK_ALLOW_QUERY_TOKEN` (padrão `true`, porque a Z-API não manda esse header).
- **Admin login rate limit**: tentativas/janela/bloqueio configuráveis.
- **Cookies admin**: SameSite/Secure sensíveis a produção (`none`+`secure` típico cross-site FE/API).
- **Erros 500**: menos detalhes em produção. O handler global (`app.ts`) não devolve `stack` nem `err.message` cru. `res.json` passa por `sanitizeHttpBody`. `Date` de coluna sai como ISO, igual ao `JSON.stringify`.
- **Log**: não existe SDK de Better Stack/Logtail, nem Pino/Winston. O processo só escreve em `console.*`, e `safe-log-install.ts` (primeiro import de `index.ts` e `app.ts`) troca esses métodos por uma cópia sanitizada. Fora do log: `sql`, `sqlMessage`, `query` string, `values`/`params` de array, e-mail, senha, hash, salt, token, CPF, telefone, endereço, cookie, `authorization` e corpo (`body`). Telefone dentro de texto ou de URL fica `***` e os 4 últimos dígitos (`11999991234` e `+55 (11) 99999-1234` viram `***1234`). Na query string, `query`, `q`, `phone` e `telefone` seguem essa máscara quando o valor é telefone; `cpf`, `email`, `nome`, `name` e `token` ficam `[REDACTED]`. CPF com pontuação ou com dígitos verificadores válidos também. Erro mysql/Drizzle vira `{ name: "DatabaseError", code, errno, sqlState, message }`. `POST /api/auth/register` com `ER_DUP_ENTRY` responde 409 e a mesma frase de e-mail já cadastrado. Campo de objeto com nome sensível (`phone`, `email`, `query` string) continua `[REDACTED]` inteiro.
- Password gates no FE (site/pagamento). Prova social e o modal da relâmpago não montam na tela “Acesso Restrito” nem antes da resposta de `GET /api/is-protected`. A senha não vai nessa resposta.
- Isolamento tenant/seller (ver `auth-permissoes.md` + smoke scripts). Prova social pública, webhook n8n, custo copiado, catálogo na edição do pedido, declaração KYC, fila de produto voltando e estorno de reenvio usam a loja do visitante, do pedido ou da sessão. Env `N8N_*` de URL e telefone não vale para filial.
- Credenciais APPCNPay da loja: GET `/api/admin/settings` mascara `gateway_appcnpay_*`; PUT com valor já mascarado não sobrescreve; FE não persiste essas keys em `siteSettings`.
- Prazo da transportadora no checkout: `envioecom_checkout_carrier_priority` entra em `ALLOWED_KEYS` e não em `PUBLIC_KEYS`. O admin não grava essa chave em `siteSettings`. `GET /api/shipping/delivery-estimate` não exige token de checkout. Limite próprio: 30 cotações reais à EnvioEcom por IP a cada 10 min (cache em memória não conta); acima disso HTTP 429.
- Baixa Motoboy/Minas na Yury: o card não pede senha e o KA não guarda senha de baixa. O POST `exit` sai sem `password`.
- Lista de extravio entre lojas: `GET /api/integrations/loss-blacklist/snapshot` não usa cookie de admin nem token de checkout. `LOSS_SYNC_TOKEN` e `YURY_LOSS_SYNC_TOKEN` são senhas diferentes. O JSON publicado não leva cliente, CPF, telefone, CEP de 8 dígitos, rastreio nem número de pedido, mesmo quando `order_id` é NULL. O pull não envia o token da nossa lista. Gravar ou tirar o caso antigo exige admin com acesso global.
- Login EnvioEcom da loja: só `GET /admin/envioecom/accounts` (`hasGlobalAccess`) devolve e-mail e senha das contas `tenant` e extras. Primary da loja 1 recebe também `stores` (nome de cada loja + esses logins). Filial não recebe `stores`. Conta `env` (Railway) não devolve senha e não entra em `stores`. Status, config e respostas de POST/PUT seguem mascarados, sem senha. Token permanece mascarado.
- **CSP do FE** (`index.html` + `vercel.json`): `default-src 'self'`; `object-src 'none'`; `frame-ancestors 'none'`; `frame-src 'self' blob: data: https:` (comprovante PDF no admin usa iframe + blob). `img-src` já permite `data:`/`blob:`/`https:`.
- **MySQL do pool**: `ssl-mode` sai da URI. TLS com `DATABASE_CA_CERT` verifica o certificado. Sem o PEM, o modo diferente de `DISABLED` usa `rejectUnauthorized: false` (tráfego cifrado, certificado do servidor não checado), igual a `scripts/src/db-backup-r2.mjs`.
- **`robots.txt`**: só pede ao robô para não listar admin, checkout, login e pagamento. A rota continua no ar.

## Ops / health

- `GET /api/healthz` → `{ status: "ok" }` (Zod `HealthCheckResponse`). `GET /health` devolve o texto `OK`.
- O CI sobe o mesmo `dist/index.cjs` do Nixpacks e chama `GET /api/healthz` (`.github/smoke-api-boot.mjs`). O banco do smoke aponta para uma porta fechada; `ensureRuntimeSchema` registra a falha e o processo continua.
- Jobs periódicos: expiração pedidos 24h; raffle expiry; reconcile logistics no boot; cobertura Motoboy Yury 15 min; estoque Motoboy/Minas Yury 3 min; lista de extravio da Yury 10 min.
- Unhandled rejection / uncaughtException: log sem derrubar processo (`index.ts`).

## Performance / cache (código)

- Cache de hosts CORS de tenants (TTL env).
- Produtos: caminhos de cache/fallback Sheets documentados em rotas/docs de catálogo — validar no arquivo antes de “otimizar”.
- FE assets: headers long-cache em `/assets/*` no `vercel.json`; HTML `no-store`.
- Admin Pedidos: busca em `AdminOrdersChargesSearchShell` (`onChange` imediato no filho; o `Admin` só recebe semente de `goToOrder`). Visitantes ao vivo em `AdminLiveVisitorStats` (poll 5s, parado com `document.hidden`). Refresh silencioso de 20s (pedidos, cobranças, stats) também não roda com a aba oculta; ao voltar, um refresh só, com folga de 4s para não coincidir com o intervalo. SSE que cai com a aba oculta espera `visibilitychange` em vez de reconectar a cada 1s. `Admin` continua import estático em `App.tsx` (`lazy()` gerava `Cannot read properties of undefined (reading 'default')` no `/admin`). Refresh silencioso de `GET /admin/orders` aplica `setOrders` via `startTransition`. Troca de `dateFrom`/`dateTo` não chama `fetchStatsData` (stats tem intervalo próprio). `GET /admin/orders` devolve lista sem `data:` de comprovante/etiqueta e sem `trackingLabelText`; `GET /admin/orders/:id` hidrata na abertura do comprovante.
- Análise longa em `PERFORMANCE_OPTIMIZATION_ANALYSIS.md` — **não** ler por padrão; só se a tarefa for perf.

## Anti-padrões

- Remover rate limit / CORS / checkout token “para facilitar”.
- Tirar `frame-src` do CSP do FE e voltar a iframe de comprovante em `data:` (quebra o PDF no Chrome).
- Mandar comprovante/etiqueta em `data:` e OCR (`trackingLabelText`) em **toda** a lista `GET /admin/orders`; a lista é leve e o detalhe vem em `GET /admin/orders/:id`.
- Reativar polling de gateway.
- Guardar o poll de visitantes ao vivo (`/api/admin/tracking/live` a cada 5s) no estado do `Admin`; isso redesenha o monólito. Usar `AdminLiveVisitorStats`. Não deixar esse poll, o refresh de 20s nem o reconnect do SSE rodarem com a aba oculta — ao voltar, a rajada trava a pintura.
- Carregar `Admin` com `React.lazy`. O chunk chega sem `default` e o error boundary derruba `/admin`.
- Envolver o `setSearch` da busca em `startTransition` ou debounce+estado local no input — a lista não filtra. O `onChange` atualiza o estado do filho na hora.
- Logar tokens/senhas em claro (há redaction parcial em admin-auth). Reset de senha do cliente loga só `customerId` + admin.
- Logar o objeto cru do mysql2/Drizzle (`sql`, `sqlMessage`, `query`, `params`). O stdout vai para o Better Stack. Usar o `console` já instalado; não contornar com `process.stdout.write` nem `JSON.stringify` do erro inteiro.
