# Arquitetura — KA Imports

> **Última atualização:** 2026-12-30
> Descreve o que *já existe no código*; não especular.

## Changelog

| Data | O quê | Impacto | O que NÃO mudou |
|------|--------|---------|-----------------|
| 2026-12-30 | Principal usa o inbound de atendimento e consulta status da Z-API | `whatsapp-campaign-channel.ts` lê `GET /device` e `GET /status` com timeout curto. `handleMainCampaignSupportHook` roda dentro de `handleWhatsappSupportInbound` depois do token, da Shopee e da moderação, antes do telefone de atendimento e da lista de ignorados. Sem rota nova e sem env nova. O worker da campanha consulta `/status` antes de pegar o destinatário | Schema. Fila de 10 min. Webhook do Ka bot |
| 2026-12-30 | Resposta automática lê e grava instante por unix | `whatsapp-campaign-reply-mysql.ts` lê `sent_at`/`send_after` com `UNIX_TIMESTAMP` e grava `send_after` com `FROM_UNIXTIME`. Sem mudar o timezone do pool | Tabelas e o job de 15 s |
| 2026-12-30 | Status da resposta automática só avança | `whatsapp_campaign_replies.auto_reply_status` aceita `skipped_disabled` e `waiting_text` (`VARCHAR(24)`). `reserveAutoReply` só sai de espera. PATCH da resposta automática reabre sins em espera. Salvar sem mudança confere a linha, não o `affectedRows` | Unique campanha+contato. Sem n8n |
| 2026-12-30 | Resposta automática dos disparos | Colunas `auto_reply_*` em `whatsapp_campaigns` e tabela `whatsapp_campaign_replies` (único campanha+contato e `inbound_message_id`). Boot altera se faltar. `POST /api/whatsapp/campaigns/inbound/:secret` (ou header `x-zapi-campaign-webhook-secret`). `PATCH /api/admin/whatsapp/campaigns/:id/auto-reply`. O job de 15 s também envia a resposta pendente | `POST /api/whatsapp/support/inbound`. Fila de 10 min. Sem n8n |
| 2026-12-30 | Leitor XLSX dos disparos em `whatsapp-campaign-xlsx.ts` | Zip pelo diretório central, XML com ou sem prefixo, primeira aba via `workbook.xml` + rels. Sem pacote novo | Schema, job e rotas de campanha. Sem coluna nova |
| 2026-12-29 | Tabelas `whatsapp_campaigns` e `whatsapp_campaign_recipients` | Schema Drizzle em `whatsapp-outbound-queue.ts` e o boot (`runtime-schema` cria se não existir). Job `startWhatsappCampaignJob` a cada 15 s, com `GET_LOCK` por campanha. Rotas `/api/admin/whatsapp/campaigns*`. Aba **Disparos agendados** | Fila `whatsapp_outbound_queue` e o ritmo de 10 min. Sem coluna nova nas tabelas antigas |
| 2026-12-12 | Meta semanal de comissão | Colunas no boot (`runtime-schema`): `sellers.commission_mode`, `sellers.weekly_goal_tiers`, `orders.paid_at`, `seller_commission_payments.applied_rate`. Regra pura em `seller-weekly-goal.ts`; gravação em `seller-weekly-commission-sync.ts`. `GET /api/admin/seller-weekly-goal`. Card `SellerWeeklyGoalCard` acima do filtro da Visão Geral | Lote de vendedor `flat` continua por `created_at` e snapshot da criação. Sem tabela nova |
| 2026-12-01 | Link do vendedor em ofertas e categoria | `OffersPage` (`/:seller/ofertas`) e `CategoryPage` (`/:seller/categoria/:categoryName`) gravam o slug no render com `rememberSellerFromLink`, antes de qualquer `return`. As outras rotas `/:seller` já gravavam | API, rodízio e a Home |
| 2026-11-28 | Widgets globais dentro do gate da senha | `AppInner` monta `SocialProofWidget` e `FlashOfferHost` como filhos do `SitePasswordGate`. O contexto só libera com `shouldMountStorefrontWidgets` (`src/lib/site-widget-access.ts`) | `PaymentPasswordGate`. A vitrine ainda aparece enquanto o GET carrega, como antes. Toaster continua fora |
| 2026-11-28 | Leitura de `tenant_settings` da loja 1 prefere a linha exata | `mergeTenantSettingRows` em `getTenantSettingsMap` de `routes/settings.ts`. Upsert da loja 1 apaga residual `NULL`/`''` da mesma chave depois de gravar `tenant_loja1` e o espelho em `site_settings`. O admin da liberação espera cada PUT/DELETE e consulta `GET /api/is-protected` | O `getTenantSettingsMap` de `envioecom-config.ts`. Filiais. `DELETE` da setting continua apagando a linha exata e o residual. Esta linha não mexe no boot |
| 2026-11-28 | Bundle da API não descarta o init do zod 4 | `artifacts/api-server/build.ts` passa `ignoreAnnotations: true` no esbuild. O Nixpacks continua gerando `dist/index.cjs`. O CI sobe esse arquivo e espera `GET /api/healthz` 200 (`.github/smoke-api-boot.mjs`, `if: always()`). Script: `pnpm --filter @workspace/api-server smoke:boot` | Minify, externals e o filtro do Nixpacks. Env e o app na DigitalOcean não foram alterados daqui |
| 2026-11-28 | Watchdog do backup no boot da API | `startBackupWatchdogJob` em `index.ts`, a cada 30 min, das 4h às 12h de São Paulo. Lê `site_settings` da loja 1. `running` de hoje há menos de 3 h não avisa; depois disso avisa travado. O claim do alerta é atômico | O cron do dump continua o mesmo comando. Sem tabela nova |
| 2026-11-28 | Install do Nixpacks usa o lockfile | `nixpacks.toml` chama `pnpm install --frozen-lockfile`. CI em `.github/workflows/ci.yml` no PR e no push da `main` | O filtro continua `@workspace/api-server`. O app na DigitalOcean não foi alterado daqui |
| 2026-11-25 | Kit da home lê `products.category` | `isListedKitProduct` e `?categoria=kit` comparam a categoria normalizada. `pharmaMenuCategories` junta as grafias num rótulo Kit. O hero reserva uma vaga e não repete o card se o destaque já é Kit | API, banco, ordem da seção (depois de Retatrutida, antes de Mais vendidos) e o Ver todos |
| 2026-11-25 | Kit virtual só no front da loja 1 | `buildHomeHero` e `buildPharmaShowcases` leem o catálogo já carregado. `?categoria=kit` filtra pelo nome. Sem coluna, sem rota e sem mudança em `GET /api/products` | Categorias reais, os outros presets e o banco |
| 2026-11-24 | Quadro Envio Shopee sem coluna nova | O verde lê `orders.shopee_route_requested_at`, que `mapOrder` do admin já devolve. O botão é `PATCH /api/admin/orders/:id/shopee-board-sent` | Sem migração. `shipping_via` continua só na seta |
| 2026-11-22 | Tabela `whatsapp_group_moderation_log` | Schema Drizzle e o boot (`runtime-schema` cria se não existir). `POST /api/whatsapp/support/inbound` pode gravar a ação de convite. `GET/PUT /api/admin/whatsapp/group-moderation` é do admin principal | A fila `whatsapp_outbound_queue` e `whatsapp_group_send_log`. A tabela não leva telefone completo nem texto |
| 2026-11-18 | Coluna `label_stock_waived_at` em `orders` e `order_shipments` | Schema Drizzle e o boot (`runtime-schema`: `ALTER` se faltar; tabela nova de pacote já nasce com a coluna). Marca `saiu_sem_abater` da lista de etiquetas | `inventory_exited_pools` e `inventory_reserved` continuam a baixa |
| 2026-11-17 | Tabela `whatsapp_outbound_queue` | Schema Drizzle e o boot (`runtime-schema` cria se não existir). Job `startWhatsappOutboundJob` a cada 60 s, depois do schema. `GET /api/admin/whatsapp/outbound-queue` para quem tem acesso global; o admin principal vê todas as lojas | Não guarda token nem o texto na resposta. Grupos continuam em `whatsapp_group_send_log` |
| 2026-11-16 | `order_shipments.shopee_route_sent_at` | Schema Drizzle e o boot (`runtime-schema`: coluna no `CREATE` e `ALTER` se faltar). `mapOrderShipmentPackage` devolve `shopeeRouteSentAt`. O pedido dividido não ganha coluna nova em `orders`: a hora do pedido continua `shopee_route_requested_at` | `shipping_via` continua a coluna Envio Shopee. A lista do cliente não recebe a hora do pacote |
| 2026-11-16 | Colunas da Rota Shopee em `orders` | `shopee_route_requested_at`, `shopee_order_id`, `shopee_route_review_reason`, `shopee_wallet_credited_at`. Schema Drizzle e boot (`runtime-schema`, `columnExists` + `ALTER`, mais dois índices). Settings `shopee_route_product_url` e `shopee_route_message` em `tenant_settings`, fora de `PUBLIC_KEYS` | `shipping_via`, `tracking_code`, `manual_tracking_code` e a carteira `customer_wallet_ledger` |
| 2026-11-16 | Coluna `yury_inventory_balances.qty_santa_catarina` | Schema Drizzle e o boot (`runtime-schema`: tabela nova já nasce com a coluna; tabela existente faz `ALTER TABLE` se faltar). Pool `santa_catarina` cabe em `inventory_exit_pool` e `inventory_pool` (`VARCHAR(16)`) | `inventory_balances` da loja. Job de 3 min e o webhook no mesmo caminho |
| 2026-11-16 | Create EnvioEcom recusado responde 422; valor declarado corta em R$ 1.000 | Cotação e `cost` usam o mesmo teto. A Vercel deixa o JSON passar. 502 continua falha de upstream | Checkout, `defer_payment` e a DC-e abaixo do teto |
| 2026-11-16 | Create EnvioEcom com lote recusado devolve o motivo no 502 | `assessCreatedShipment` lê `results[0].error`, `error_code` e `payment_processing`. O log leva a frase e a conta. `defer_payment` continua `false` | Cotação, etiqueta e o checkout |
| 2026-11-16 | Quote/create EnvioEcom não escolhem conta sozinhos quando há várias | 400 `ACCOUNT_REQUIRED`. Create sem id ou código responde 502 e não grava | Checkout, motoboy, retirada e etiqueta de envio já salvo |
| 2026-11-15 | Tabela `order_delivery_corrections` e coluna `orders.client_data_corrected_at` | Schema Drizzle e o boot (`runtime-schema`: `CREATE TABLE` e `ALTER TABLE`). Página `/corrigir-entrega`. Rotas públicas e `POST /api/admin/orders/:id/delivery-correction/resend` | Sem SuperFrete. Histórico continua em `order_events` (`delivery_correction_sent`, `delivery_correction_failed`, `delivery_correction_saved`) |
| 2026-11-15 | Geocode do Motoboy tenta Photon se Nominatim e AwesomeAPI falharem | Falha de fonte vira `console.warn` com source e reason, sem rua nem CEP. Cache de erro cai para 10 min | Lookup continua km antes da faixa de CEP |
| 2026-11-15 | Lookup Motoboy geocodifica endereço no servidor | `motoboy-geocode.ts` tenta Google → AwesomeAPI → Nominatim → BrasilAPI. Origem fixa na Sé. `geoSource` no match | `GET /api/motoboy-coverage/lookup`. Rota de rua em `motoboy-route.ts`. Faixas iguais |
| 2026-11-15 | `carrier_loss_incidents.order_id` aceita NULL | Schema Drizzle e o boot (`runtime-schema`: cria a tabela já assim e, se a coluna for NOT NULL, `MODIFY COLUMN`). A chave única `(order_id, package_id)` e o índice da cotação ficam | Pedido com id continua na mesma chave. Não apaga linha |
| 2026-11-15 | Sitemap lê o catálogo na DigitalOcean | `api/sitemap.js` chama `https://lobster-app-7f8c2.ondigitalocean.app/api/products` com `x-forwarded-host` do visitante. O preview da Vercel exige login, então a função não pede `/api/products` nela mesma | As URLs do XML continuam no host da visita. O proxy `/api/*` do browser não mudou |
| 2026-11-15 | `robots.txt`, `/sitemap.xml` e pool MySQL sem `ssl-mode` | O `vercel.json` que vale no deploy do front é `artifacts/ka-imports/vercel.json` (o HTML no ar traz o CSP e o `X-Frame-Options` desse arquivo). `public/robots.txt` responde em `/robots.txt`. `/sitemap.xml` reescreve para a função `api/sitemap.js`, na frente do proxy `/api/*`. A função lista `/`, `/ofertas`, `/frete`, `/suporte`, `/kyc`, `/rifas`, `/categoria/:nome` e `/produto/:id`. O pool em `lib/db` tira `ssl-mode` e `sslmode` da URI. Com `DATABASE_CA_CERT`, o TLS verifica o PEM. Sem o PEM, e com modo diferente de `DISABLED`, o TLS fica `rejectUnauthorized: false`, igual ao backup. Sem esses parâmetros, o pool não liga SSL | `drizzle.config.ts` segue com a URI original. O destino do proxy `/api/:path*` não mudou. URL de seller (`/:seller/...`) não entra no sitemap |
| 2026-11-15 | Marca visual só da loja principal | `public/brand/ka/` + `resolveStoreLogo`. `tenant-branding.js` aponta favicon/manifest para essa pasta quando a loja é `tenant_loja1`. O preview de link (`api/link-preview.js`) usa `og.png` se não houver `logo` | `public/favicon.svg` e a logo salva de cada filial. `BrandLoader` |
| 2026-11-14 | Conta de convidado por loja | `customer_users` troca o único de `email` pelo par `(tenant_id, email)`, no schema e no boot depois do backfill null → loja 1. Tabela criada do zero já nasce com `tenant_id`. `lib/customer-guest-account.ts` abre a conta. O crédito usa o id da linha no ledger como hash da `idempotencyKey` | Carteira continua `customer_wallet_ledger`. Sessão do cliente continua em memória |
| 2026-11-14 | Coluna `orders.shipping_via` e `PATCH /api/admin/orders/:id/shipping-channel` | `VARCHAR(16) NULL` no schema Drizzle e no boot (`runtime-schema`, `columnExists` + `ALTER TABLE`). O `UPDATE` usa `buildAdminOrderWhere` (loja e, no seller-scoped, o vendedor). `mapOrder` só inclui `shippingVia` quando não é `forCustomer` | Status, PIX, estoque, webhook e n8n |
| 2026-11-13 | Card grande da home prefere Tirzepatida ou Retatrutida | A escolha continua em `buildHomeHero`, no catálogo já carregado. Sem as duas linhas à venda, o card usa o mais vendido de qualquer categoria | Banner, vitrines e o tema das filiais |
| 2026-11-13 | Agendamento da senha do site | `lib/site-release.ts`. Chaves em `tenant_settings` (`site_release_enabled`, `site_release_at`, `site_release_message`), sem coluna nova. `GET /api/is-protected` devolve `release` e `Cache-Control: no-store`. A tela `SitePasswordGate` mostra os cartões e consulta de novo quando a contagem zera | `payment` na mesma resposta. `POST /api/verify-password`. Cronômetro do topo |
| 2026-11-13 | Settings públicos dizem qual loja é | `GET /api/settings` inclui `tenant_id` e `is_main_store` (`1` só em `tenant_loja1`). Filial sem tema válido recebe `store_theme_preset: default`. O hero da home só monta com `pharma_compact` | Banner, catálogo e os outros três presets |
| 2026-11-13 | Domínio sem loja não serve a vitrine da loja 1 | `tenant-context.ts` + `StoreConfiguringPage`. `GET /api/settings?domain=` segue a mesma regra. Título padrão em `index.html` é “Loja”; `tenant-branding.js` coloca “KA Imports” só no host da loja principal | Rewrite Vercel → DigitalOcean, admin por sessão, webhooks |
| 2026-11-13 | `manual_return_items.tenant_id` e env n8n só na loja 1 | Coluna no schema e no boot (`runtime-schema`). Fila filtra a loja. Webhook n8n da filial não usa env | Backfill null → loja 1 não inclui essa tabela. Loja 1 segue no env |
| 2026-11-13 | PIX da filial não cai no env | Sem par próprio a filial falha. Env e DentPeg só na loja 1. Diferença grava `tenant_id` antes do backfill null → loja 1 | Webhook por `transactionId`. Loja 1 segue no env |
| 2026-11-13 | Piso do número de pedido da loja 1 | `lib/order-number.ts`: `tenant_loja1` reserva `max(MAX, 2789)+1`. O `WHERE` legado (nulo e `''`) continua o mesmo | Sequência das filiais, schema e as rotas que chamam a função |
| 2026-11-13 | Manutenção da vitrine desligada | `MAINTENANCE_MODE_DEFAULT` e `MAINTENANCE_MODE` estão `false`. Fora de `/admin` o front monta o app de novo e `tenant-branding.js` chama `GET /api/settings`. A tela e o atalho dos dois flags continuam no código | API, banco, DNS, env e o app em `/admin` e `/admin/*` |
| 2026-11-13 | API de produção no rewrite e no CSP | `vercel.json` (raiz e `artifacts/ka-imports`) e o `connect-src` de `index.html` apontam para `https://lobster-app-7f8c2.ondigitalocean.app` | `railway.json`, `tenants.ts` e o código em `src/` e `public/` |
| 2026-11-12 | Tela de manutenção da vitrine | `MAINTENANCE_MODE_DEFAULT` em `src/lib/maintenance.ts` (hoje `true`). Fora de `/admin`, o front mostra `MaintenancePage` e não monta Query/Toaster. `public/tenant-branding.js` não chama `GET /api/settings`. `main.tsx` não instala o report de erro do cliente | API, banco, DNS, env e o app em `/admin` e `/admin/*` |
| 2026-11-12 | Loader de marca na vitrine | Suspense, home, categoria, produto, ofertas, farmácia, checkout, PIX, KYC, rifas e pedidos do cliente mostram o símbolo da KA. Só o arco gira | Hero, pagamentos, API, banco e os spinners de botão |
| 2026-11-11 | Hero da home no front | `HomeHero` logo abaixo do banner de cima, antes das prateleiras. Dados do `useGetProducts` da loja do domínio | API, banco e o modal da relâmpago |
| 2026-11-08 | Liquidação PIX centralizada em `lib/pix-settlement.ts` | Webhooks de pedido, cobrança e rifa usam a mesma prova. Log do aviso não imprime o corpo | Stack FE/API/DB e o webhook da EnvioEcom |
| 2026-11-07 | Coluna `paid_source` em `raffle_reservations` | `manual` no pagamento aprovado no admin; `pix` no webhook. O cancelamento manual usa `PATCH /api/admin/raffles/:id/reservations/:reservationId/undo-manual-paid`. A coluna entra no boot (`runtime-schema`) | `transactionId`, números e o status `paid` / `expired` |
| 2026-10-28 | Card não pede senha da baixa Yury | `POST /admin/orders/:id/inventory-exit` e o `enviado` saem sem `password` | Fóz local e o exit da Yury |
| 2026-10-25 | `GET /api/raffles/reservations/:id/status` | A tela `/rifas/pix/:id` lê só o status da reserva. Sem token de checkout e sem o limite do lookup | Webhook PIX, lookup por telefone e refresh do QR |
| 2026-10-23 | `always_show` em `flash_campaign_items` | `PATCH /admin/flash-campaigns/:id/items/:productId`. O sorteio devolve esses produtos sem visita. O `/claim` reserva sem `seen` | Horário, vaga e preço dos outros itens |
| 2026-10-22 | `manual_tracking_code` em `orders` e `order_shipments` | `PATCH /api/admin/orders/:id/manual-tracking`. Coluna no boot (`runtime-schema`). O código não entra em `envioecom_barcode` nem em `tracking_code` | Create, webhook, sync e **Vincular EE** |
| 2026-10-20 | Checkout aceita `flashReservationIds` | PIX e `POST /api/orders` aplicam o preço de cada reserva que está no carrinho e consomem todas | Cartão segue sem preço relâmpago; `flashReservationId` único ainda entra na lista |
| 2026-10-20 | Setting `flash_force_first_visit` | Fora de `PUBLIC_KEYS`. O draw e o `/claim` leem no servidor. A marca fica em `flash_visits` com `campaign_id` `flash-first-visit` | Campanhas, reserva e o carrossel |
| 2026-10-20 | `POST /api/flash-offers/draw` devolve `offers[]` | O modal da loja arrasta entre os produtos das campanhas abertas. `offer` continua o primeiro da lista | `/claim` segue um produto; visita, vaga e horário iguais |
| 2026-10-20 | `DELETE /admin/orders/:id/shipments` | Desfaz o split. Com etiqueta, solta o vínculo local no pedido. `mergeOrderPatch` só zera `packages[]` com `splitCleared` | `POST` realoca e continua exigindo 2 origens; não cancela na EnvioEcom |
| 2026-10-19 | Tabelas `flash_campaigns`, `flash_campaign_items`, `flash_visits`, `flash_reservations` | Criadas no `runtime-schema`. Rotas públicas `/api/flash-offers/*` e admin `/api/admin/flash-campaigns`. Job em `flash-expiry.ts` | `promoPrice`; cupons |
| 2026-10-04 | `/frete` (`FreightLookup`) sem `AppLayout minimal` | Menu da loja no topo; grade Tirzepatida via `useGetProducts` abaixo do CEP | Rota continua só `/frete`; cotação e Motoboy iguais |
| 2026-10-03 | Tabela `affiliate_credit_adjustments` | `POST /api/admin/affiliates/:userId/balance` soma no disponível do afiliado | `affiliate_commissions`; `affiliate_credit_uses`; carteira `customer_wallet_ledger` |
| 2026-09-30 | `resolveCheckoutDeadlineHours` só no `GET /api/shipping-logistics/forecast` | Settings `shipping_queue_manual_*` em `ALLOWED_KEYS`, fora de `PUBLIC_KEYS`. Card `ShippingQueueDeadlineCard` | `findForecast` / `allocateOrderLogistics`; `GET /api/settings` |
| 2026-09-28 | `related-shipments` hidrata `products[].image` pelo catálogo da loja | Alerta e lista do CPF mostram a miniatura | `GET /admin/orders` da fila; quote/create EE |
| 2026-09-27 | Rodízio de vendedor no create do checkout (`seller-round-robin.ts`) | Sem `sellerCode`, PIX e `POST /api/orders` gravam o próximo slug e a comissão; cursor `seller_round_robin_cursor` por tenant | Link com slug; `custom_charges`; reenvio em `support.ts` |
| 2026-09-27 | `/frete` chama `GET /api/motoboy-coverage/lookup` depois do ViaCEP | Card Motoboy só quando o CEP atende; `consult` vira aviso de 200 km | Agenda e whitelist do checkout |
| 2026-09-27 | Página pública `/frete` (`FreightLookup`) | Consulta CEP: preço de `shipping_options` + prazo do `delivery-estimate` | Checkout e rota `/:seller` |
| 2026-09-27 | `GET /api/shipping/delivery-estimate` público, sem token de checkout | Setting `envioecom_checkout_carrier_priority` só no GET/PUT admin | `GET /api/settings` e fila de postagem |
| 2026-09-26 | Setting `motoboy_slot_hours`; `GET /api/motoboy-delivery/availability` devolve `{ start, end, label }` | Reserva grava 1 linha (`slot_hour` = início, `duration_hours` = fim − início) | Tabela `motoboy_delivery_reservations`; apaga a linha ao enviar/cancelar/expirar |
| 2026-09-21 | Modal Reenvio do chamado usa `ProductSelect` com foto do catálogo | Dropdown e itens com thumbnail | Payload `POST .../reenviar` |
| 2026-09-21 | Busca admin destrava `readOnly` no toque; Header mobile foca com `flushSync` | Teclado virtual abre no 1º toque | Autofill Chrome; filtro da lista |
| 2026-09-21 | `GET /admin/orders/:id/related-shipments` + bloco no card + alerta no modal de conta EE | Histórico local por CPF; não entra no GET da lista | Colunas `envioecom_*`; webhook |
| 2026-09-21 | `POST /admin/orders/:id/shipments` realoca split existente; UI **Editar divisão** | Preserva `envioecom_*` do mesmo pool; 409 `SPLIT_HAS_LABEL` se tirar origem com etiqueta | Unlink EE; schema `order_shipments` |
| 2026-09-21 | `POST /admin/envioecom/orders/:id/unlink` + `packageId` no split | Soltar etiqueta local sem cancelar na EE | Colunas `envioecom_*`; create 1:1 |
| 2026-09-19 | Setting público `checkout_insurance_cashback_enabled` (default off) | Snapshot keep/cashback e copy do checkout | Schema de `orders`; carteira; sinistro |
| 2026-09-17 | `orders.is_aguardando_estoque` + `PATCH /admin/orders/:id/aguardando-estoque` | Fila operacional na aba Pedidos | Procurando produto; reenvio; saldo |
| 2026-09-16 | `POST /support/orders-by-cpf` hidrata `products[].image` pelo catálogo; `Support.tsx` mostra thumbnail | Lista de compras no `/suporte` | Tickets; Minha conta |
| 2026-09-16 | `POST /admin/orders/:id/replace-product` + `swappedFrom` no JSON do item; modal Trocar produto | Troca com 2 modos; cliente vê X→Y | `PATCH .../edit`; reenvio |
| 2026-09-16 | `PATCH /admin/orders/:id/tracking-code` + parse/match devolvem `packages[]`; OCR por pacote no `SplitOrderShipments` | Card split não some após Vincular/OCR | Board 1 card; create EE |
| 2026-09-12 | `customer_users.document`; `attachGuestOrdersForCustomer`; split colapsa na Minha conta se `enviado`; tracking-sync por pacote | Claim guest + UI cliente | Sessão in-memory; Admin split |
| 2026-09-12 | `PATCH /admin/customers/:id/password` + `removeCustomerSessionsForUser` | Admin redefine senha; Bearer daquele cliente cai neste processo | Impersonar; sessões in-memory |
| 2026-09-11 | Busca Pedidos/Links: `onChange` imediato no `AdminOrdersChargesSearchShell` | Filtra a cada tecla sem debounce | `goToOrder`; poll visitantes; refresh silencioso |
| 2026-09-11 | Minha conta (`CustomerOrders` + `customer-split-shipping.ts`): status por pacote no split | Só UI/cliente + `packages` no tracking-sync | Split admin, `order_shipments`, baixa |
| 2026-09-10 | `GET /admin/yury-inventory/exit-status` proxy do `exit-status` Yury; senha no POST baixa | Admin vê se precisa de senha | Snapshot 3 min; webhook |
| 2026-09-10 | Compra 48h lê `/admin/yury-inventory` além do Fóz | Cópia abate Motoboy/Minas | Baixa de pedido e aba Estoque |
| 2026-09-09 | `POST .../reenviar` aceita `force: true` para override admin | Sem flag continua 400 `NO_INSURANCE`/`NO_COVERAGE` | Schema; cliente; reenvio Estoque |
| 2026-09-09 | Filho de reenvio fora do `financial-summary` e do lote de comissão (`isReshipmentChildOrder`) | Sem venda/custo/comissão/lucro no filho | Schema; pedido original; `soldQty` já ignorava |
| 2026-09-09 | `canReship`/`evaluateCanReship` em checkout-insurance + insurance-claims-policy; support tickets devolvem plano | Trava de reenvio nas rotas de chamado/reenviar/status | Schema de `orders`/`reshipments`; reenvio manual Estoque |
| 2026-09-04 | Tabela `order_shipments` + `orders.inventory_reserved`; `GET/POST /admin/orders/:id/shipments`; `packageId` nas rotas EE | Split 1:N no runtime; rollup no pai; webhook tenta pacote primeiro | Colunas `envioecom_*` do pedido (fluxo 1:1 sem linhas); reenvio/`parent_order_id` |
| 2026-09-04 | `motoboy-route.ts` + `resolveMotoboyDistanceKm` no lookup | Cotação km no api-server passa a ser rua, não Haversine | Endpoint `GET /api/motoboy-coverage/lookup` e settings iguais |
| 2026-09-03 | Coluna `orders.observation_visible_to_customer` + `mapOrder(..., { forCustomer })` | `/me` e guest não vazam nota interna | Admin continua vendo `observation` sempre; ALTER runtime |
| 2026-09-03 | Tabela `order_events` + `GET /admin/orders/:id/events` + `history` na lista | Auditoria no card do pedido | Stack FE/API; rastreio EE inalterado |
| 2026-09-03 | `totalInsurancePaid` / `insuredOrdersCount` passam a usar `dateFrom`/`dateTo` (`createdAt`) | Card Seguro pago acompanha o De/Até | Demais campos do summary e filtro de vendedor iguais |
| 2026-09-03 | `GET /api/admin/financial-summary` passa a devolver `totalInsurancePaid` / `insuredOrdersCount` (SUM sem filtro de data) | Card Seguro pago no dashboard | Demais campos do summary e filtro De/Até iguais |
| 2026-09-03 | `GET /api/motoboy-coverage/lookup` + libs `motoboy-distance` / `motoboy-geocode` | Cotação km no api-server; settings `motoboy_distance_*` | Stack FE/API/DB; reservas e espelho Yury iguais |
| 2026-09-02 | Colunas de seguro no pedido + `customer_wallet_ledger` + `support_tickets.problem_type`/`insurance_choice` | Snapshot no create; carteira; sinistro no pai | Stack FE/API; crédito de afiliado inalterado |
| 2026-09-01 | `inventory_exit_pool` / `inventory_exited_pools` + POST baixa no pedido | Seletor Fóz/Motoboy/Minas no card | Espelho e job 3 min iguais |
| 2026-08-30 | Tabela `yury_inventory_balances` + job 3 min + webhook `/api/webhooks/yury/inventory` | Espelho Motoboy/Minas da Yury | `inventory_balances` e cobertura Motoboy inalterados |
| 2026-08-29 | `orders.envioecom_account_id` + catálogo de contas EnvioEcom em `tenant_settings` | Roteamento de credencial; ALTER runtime | Stack FE/API e demais colunas EE iguais |
| 2026-08-28 | PIX APPCNPay: `createPixCharge*` / `fetchTransactionStatus` recebem `tenantId`; chaves em `tenant_settings` | Conta gateway por loja | Stack FE/API/DB e DentPeg inalterados |
| 2026-08-26 | Espelho Motoboy Yury: `yury_id` + tabela `yury_webhook_events_processed` | Pull/webhook de cobertura | Pedidos/agenda Motoboy inalterados |
| 2026-08-26 | `motoboy_neighborhoods.interval_hours`; settings Motoboy no checkout | Duração do slot e whitelist/frete grátis 2× | Portal/estoque Motoboy e EnvioEcom inalterados |
| 2026-08-21 | Lista de pedidos admin: JSON leve (sem `data:`/OCR); `GET /admin/orders/:id` carrega mídia | Data e lista mais rápidas; comprovante no clique | Filtros e PIX inalterados |
| 2026-08-18 | Tabela `order_bank_deposits` + resumo em `orders.bank_deposit_*` | Vários PIX por pedido | Stack FE/API inalterada |
| 2026-08-18 | `POST /admin/bank-statement/clear` zera vínculo no pedido | Desfazer na aba Depósitos | Stack FE/API/DB inalterada |
| 2026-08-18 | `GET /admin/bank-deposits` + filtro Inter manual no analyze | Aba Depósitos; Extrato não persiste sessão | Stack FE/API/DB inalterada |
| 2026-08-18 | Colunas `bank_deposit_*` em `orders` + rotas Extrato | Conciliação OFX no api-server | Stack FE/API/DB inalterada |
| 2026-08-15 | `fetchOrders` aborta GET anterior e faz merge que preserva PDF EnvioEcom | Evita corrida com auto-refresh 20s | Stack FE/API/DB inalterada |
| 2026-08-15 | `POST /api/me/orders/tracking-sync` + parser de `status_history` com `location` | Cliente sincroniza rastreio em lote | Colunas `envioecom_*` inalteradas |
| 2026-08-13 | Rotas EnvioEcom + colunas `envioecom_*` em `orders` + R2 PDF | Logística externa no api-server | Stack FE/API/DB inalterada |
| 2026-08-11 | Criação inicial | Mapa de stack/pastas para agentes | Deploy/runtime inalterados |

## Precedência

Código > esta memória > suposições. Se `replit.md` ou docs `*_ANALYSIS.md` divergirem do código, **seguir o código**.

---

## Visão geral

Monorepo **pnpm workspaces** + TypeScript.

| Pacote | Path | Papel |
|--------|------|--------|
| FE loja/admin | `artifacts/ka-imports` | React 19 + Vite + Wouter + Zustand + TanStack Query + Tailwind/Radix |
| API | `artifacts/api-server` | Express 5, bundle esbuild |
| Sandbox UI | `artifacts/mockup-sandbox` | Não é o app de produção |
| DB | `lib/db` | Drizzle + **MySQL** (`mysql2`) |
| OpenAPI | `lib/api-spec` | `openapi.yaml` + Orval |
| Client FE gerado | `lib/api-client-react` | React Query hooks |
| Zod gerado | `lib/api-zod` | Validators |
| Scripts | `scripts` | Admin, smoke tenant, backfills, R2 migrate |

**Não é** Next.js / Nest / Prisma / Postgres (apesar de docs antigos citarem Postgres).

## Banco

- Dialect: **MySQL** — `drizzle.config.ts`, `lib/db/src/index.ts`.
- Pool: `mysqlPoolOptionsFromUrl` (`lib/db/src/pool-config.ts`) tira `ssl-mode` / `sslmode` da `DATABASE_URL` antes do `mysql2`. `DATABASE_CA_CERT` liga TLS com verificação. Sem o PEM, modo `REQUIRED` (ou qualquer um fora de `DISABLED`) liga TLS com `rejectUnauthorized: false`. URL sem esses parâmetros não manda `ssl` (MySQL local).
- Schema: `lib/db/src/schema/*.ts` (export em `schema/index.ts`).
- Push: `drizzle-kit push` (scripts no `lib/db` e no start do api-server).
- Runtime schema extras: `artifacts/api-server/src/runtime-schema.ts`.

### Tabelas principais (não exaustivo)

- `tenants`, `admin_users`, `admin_user_tenants`, `admin_sessions`
- `orders` (incl. `envioecom_*`, `enviado`, `manual_tracking_code`, `shopee_route_requested_at`, `shopee_order_id`, `shopee_route_review_reason`, `shopee_wallet_credited_at`, `inventory_exit_pool`, `inventory_exited_pools`, `inventory_reserved`, `label_stock_waived_at`, `is_prioridade`, `is_procurando_produto`, `is_aguardando_estoque`, `tracking_*`, `bank_deposit_*`, `insurance_plan`, `insurance_keep_amount`, `insurance_cashback_amount`, `insurance_claim_status`, `insurance_reship_count`, `insurance_cashback_granted`, `parent_order_id`, `store_credit_used`, `observation`, `observation_visible_to_customer`), `order_shipments` (N envios EE por pedido; `manual_tracking_code`, `shopee_route_sent_at`, `label_stock_waived_at`; unique `(order_id, inventory_pool)`), `order_events` (auditoria do pedido), `order_bank_deposits` (vários PIX OFX por pedido), `custom_charges`, `products`, `coupons`, `sellers`
- `customer_users`, `customer_wallet_ledger` (carteira da loja; não é afiliado), `affiliates` (+ referrals/commissions/credit uses/credit adjustments)
- `kyc_documents`, `site_settings` / `tenant_settings`
- `shipping_options`, `motoboy_*` (incl. `yury_id` na cobertura), `yury_webhook_events_processed`, `order_logistics_allocations`
- `inventory_balances` / `inventory_movements`, `yury_inventory_balances` (espelho Motoboy/Minas/Santa Catarina da Yury; `qty_santa_catarina`), `reshipments`, `manual_*` (`manual_return_items.tenant_id` nullable; linha antiga sem loja fica na loja 1 pela consulta, sem backfill)
- `raffles*`, `order_bumps`, `support_tickets` (`problem_type`, `insurance_choice`), `filial_purchase_*`
- `marketing_expenses`, `seller_commission_payments`, `social_proof_*`, `product_cost_history`
- `flash_campaigns`, `flash_campaign_items` (`always_show`), `flash_visits` (único campanha+visitante), `flash_reservations`

## API

- Entry: `artifacts/api-server/src/index.ts` → `app.ts` → `routes/index.ts`.
- Bundle de produção: `build.ts` (esbuild, minify) grava `artifacts/api-server/dist/index.cjs`. O Nixpacks roda `pnpm --filter @workspace/api-server build`. `ignoreAnnotations: true` impede o esbuild de honrar o `sideEffects` do zod 4 (só `./compile`). Sem isso, o `await import("@workspace/db")` joga o zod no `__esm` lazy, o init some e o boot quebra com `TypeError: e is not a constructor`.
- Health: `GET /api/healthz` devolve `{ status: "ok" }` (`HealthCheckResponse`). `GET /health` devolve o texto `OK`.
- Jobs no boot: reconciliação (expiração 24h), raffle expiry, reconcile logistics, pull de cobertura Motoboy Yury (15 min, se token), pull de estoque Motoboy/Minas/Santa Catarina Yury (3 min, se token), fila de WhatsApp do cliente (60 s, no máximo 1 envio a cada 10 min por número), watchdog do backup (na subida e a cada 30 min, só entre 4h e 12h de São Paulo; `running` recente não avisa; claim único por dia, até 3 tentativas se o envio falhar).
- Aviso de postagem: `GET /api/shipping-logistics/forecast` (público, por tenant). `promisedHours` pode ser o manual (`shipping-queue-deadline.ts`); `availableSlots` sai de `getOrderLogisticsForecast`. A gravação da vaga não lê essas settings.
- Checkout Motoboy: `GET /api/motoboy-coverage/lookup` (público, por tenant). Geocode do destino no servidor (`motoboy-geocode.ts`: Google → AwesomeAPI → Nominatim → Photon → BrasilAPI; cache CEP+número, erro 10 min). Origem fixa na Sé. Km de rua em `motoboy-route.ts`. A faixa de CEP só entra se o km não tiver coordenada. Settings de km em `ALLOWED_KEYS`, fora de `PUBLIC_KEYS`.
- Webhook cobertura Motoboy: `POST /api/webhooks/yury/motoboy-coverage` (body cru + HMAC) **antes** de `express.json()`.
- Webhook estoque Yury: `POST /api/webhooks/yury/inventory` (mesmo HMAC; grava `balances`, não o delta).
- Baixa no pedido: `POST /api/admin/orders/:id/inventory-exit` (Fóz local ou Yury Motoboy/Minas/Santa Catarina) a partir do card (1:1); após split a baixa é por pacote (`debitPackageInventory`, `referenceId = pkg:{id}`). `ensureOrderMarkedEnviado` no split debita cada pacote. `GET/POST /admin/orders/:id/shipments` aloca/lista `packages[]`. Motoboy, Minas e Santa Catarina chamam o exit da Yury sem senha no body.
- EnvioEcom: `artifacts/api-server/src/routes/envioecom.ts` + webhook em `webhooks.ts`. Contas em `lib/envioecom-accounts.ts` (env + tenant + JSON `envioecom_accounts`). Client cacheia token por `tenantId:accountId`. Coluna `orders.envioecom_account_id`. Split: `packageId` em quote/create/labels/sync/cancel/unlink/bind e no `PATCH /admin/orders/:id/tracking-code`; persistência em `order_shipments` + rollup no pai (`lib/order-shipments.ts`). Rastreio de balcão: `PATCH /admin/orders/:id/manual-tracking` grava `manual_tracking_code` no pacote ou, sem divisão, em `orders`; não chama a EnvioEcom. Pedido sem linhas = colunas `envioecom_*` do pedido. `GET /admin/orders/:id/related-shipments` (auth do pedido; busca CPF em toda a loja) usa `related-cpf-shipments.ts` + `order_shipments`; **não** chama a EnvioEcom. Cada produto traz `image` (snapshot do JSON ou `products.image`). Quote e create com mais de uma conta exigem `accountId`. Create sem id ou código não grava.
- APPCNPay: `gateway.ts` + `lib/pix-gateway-credentials.ts`. Par por tenant (`gateway_appcnpay_public_key` / `_secret_key`). Fallback env só na loja 1. Filial sem par falha com `PIX não configurado para esta loja`. DentPeg (`DENTPEG_API_KEY`) também só na loja 1. Webhook PIX resolve tenant pelo `transactionId`. Cobrança de diferença grava `custom_charges.tenant_id`; no boot, linha vazia com `order_id` copia o tenant do pedido antes do backfill para `tenant_loja1`.
- WhatsApp n8n: `lib/whatsapp-n8n.ts` + `lib/tenant-store-scope.ts`. Env `N8N_*` de URL, atendente, slugs e instância poly só na loja 1. Filial só `tenant_settings`.
- Prova social: `GET /api/social-proof/feed` filtra pedido `paid` pela loja do host. Cópia de produto (`tenant-product-sync`) grava `cost_price` 0 na filial e não atualiza esse campo.
- Extrato OFX: `artifacts/api-server/src/routes/bank-statement.ts` (`analyze`/`apply`/`clear`/`bank-deposits`) + `order_bank_deposits`. Painéis FE: `AdminBankStatementPanel.tsx` (sessão) e `AdminBankDepositsPanel.tsx` (histórico + Desfazer por FITID).
- Lista admin: `GET /admin/orders` em modo leve (sem `data:`/OCR); `GET /admin/orders/:id` devolve mídia completa. `mapOrder` inclui `packages[]` (vazio = 1:1). Histórico de gestão: `order_events` + `history` na lista/`GET :id` + `GET /admin/orders/:id/events`. `mapOrder` no admin inclui `observation` + `observationVisibleToCustomer`; rotas de cliente/guest passam `{ forCustomer: true }` (`order-observation-visibility.ts`). PATCH observação: `/admin/orders/:id/observation`.
- Seguro: `lib/checkout-insurance.ts` + `insurance-claims-policy.ts` + `customer-wallet.ts`; rotas `routes/wallet.ts` (`/api/me/wallet`, `/api/admin/wallet/*`); ALTERs em `runtime-schema.ts`. Settings `checkout_insurance_*` em `PUBLIC_KEYS` (inclui `checkout_insurance_cashback_enabled`). Cashback na entrega exige `orders.status === completed`. Dashboard: `totalInsurancePaid` / `insuredOrdersCount` em `financial-summary.ts` (SUM no mesmo De/Até do faturamento, pedidos pagos). Reenvio de suporte: `canReship` / `evaluateCanReship` em abrir chamado, `POST .../reenviar` e “marcar resolvido”+endereço; lista admin devolve `includeInsurance`/`insurancePlan`. `POST /support/orders-by-cpf` devolve `products[].image` (snapshot ou catálogo pelo id).
- Senha do site: `GET /api/is-protected` e `POST /api/verify-password` leem o mapa da loja do host (`getTenantSettingsMap` em `routes/settings.ts`). A decisão de abrir no horário está em `lib/site-release.ts` (relógio do servidor, America/Sao_Paulo). Sem ALTER: chave ausente = desligado. Na loja 1 o mapa prefere a linha `tenant_loja1`; residual `NULL` ou `''` só entra se não houver linha exata. O upsert dessa loja apaga o residual da chave. O card do admin segue `site` e `release` de `GET /api/is-protected`, não a chave sozinha. Os widgets globais da vitrine leem o mesmo estado no front (`shouldMountStorefrontWidgets`) e não montam na tela de senha nem na espera do GET.
- OpenAPI cobre só um subconjunto (health/products/pix/orders…); **muitas rotas existem só no Express** — não assumir que Orval cobre tudo.

## Frontend

- Rotas: `artifacts/ka-imports/src/App.tsx` (wouter). Com manutenção ligada, `App` só monta o `WouterRouter`; `AppOrMaintenance` mostra `MaintenancePage` em qualquer rota que não seja `/admin` ou `/admin/*`. `/admin` continua `QueryClientProvider` + `AppInner`. A tela lê `site_name` e `logo` do `localStorage` `siteSettings` (sem API). Sem logo, a loja principal mostra o wordmark de `/brand/ka/header.svg`; as outras continuam no `BrandLoader`.
- Link `/:seller`: `SellerPage`, `SellerCheckoutPage` e `ProductDetail` gravam `sellerCode` no render. `OffersPage` (`/:seller/ofertas`) e `CategoryPage` (`/:seller/categoria/:categoryName`) fazem o mesmo com `rememberSellerFromLink`, antes de qualquer `return`. Slug vazio não apaga. Não há TTL. A Home não mexe nessa chave.
- Marca: `src/lib/store-logo.ts`. Header, checkout, rodapé, login e manutenção usam `logo` do admin quando existe. Sem ele, só `tenant_loja1` usa o wordmark. Tema `editorial_noir` usa `header-on-dark.svg`. Favicon da aba: `public/tenant-branding.js` (loja 1 → `/brand/ka/favicon.svg` + png 32, apple-touch 180 e manifest; filial → `/favicon.svg`).
- Manutenção desligada: `MAINTENANCE_MODE_DEFAULT = false` em `src/lib/maintenance.ts` **e** `MAINTENANCE_MODE = false` em `public/tenant-branding.js`. Para ligar de novo, os dois voltam a `true` no mesmo redeploy. `VITE_MAINTENANCE=0` ou `=1` só vale no bundle do Vite; o script público continua no próprio flag.
- Home: o banner de cima continua primeiro. `HomeHero` entra logo abaixo só na loja 1 com `pharma_compact` e a query limpa, antes das vitrines. Monta o card com o catálogo público já pedido por `useGetProducts` (tenant do domínio). O card grande prefere Tirzepatida ou Retatrutida; sem as duas à venda com foto, usa o mais vendido de qualquer categoria. Sem rota nova. Filial sem preset usa o tema `default`.
- Carrinho: Zustand persist `src/store/use-cart.ts`.
- Admin monolítico: `src/pages/Admin.tsx` (arquivo grande — leitura seletiva). `fetchOrders` usa AbortController + seq e não apaga `envioecomLabelUrl` se o GET vier vazio. `onSetOrderPatched` não zera `packages[]` se o patch vier vazio. Busca de Pedidos/Links: `AdminOrdersChargesSearchShell` (estado + filtro no filho; `onChange` imediato; `goToOrder` semeia). `OrdersSearchInput` começa `readOnly` (anti-autofill) e destrava no `touchStart`/`mouseDown` para o teclado mobile abrir. Visitantes ao vivo: `AdminLiveVisitorStats` (poll 5s próprio). Refresh silencioso de pedidos usa `startTransition`. Troca de data da lista não chama `fetchStatsData`. Aba **Seguro**: `AdminInsurancePanel.tsx` (primary-only). Checkout: `CheckoutInsuranceOffer.tsx` (2 cards, clique de novo = none). Suporte: `Support.tsx` lista pedidos com thumbnail do produto + card de chamado no admin usam `canReship`; modal **Reenvio do chamado** usa `ProductSelect` com `products[].image`. Split de envio: `SplitOrderShipments.tsx` (**Editar divisão** no card já dividido) + `packageId` em `EnvioEcomOrderActions.tsx` (OCR **Etiqueta/Rastreio** por pacote; linha de status se houver barcode mesmo sem status EE); **Trocar produto**: `ReplaceOrderProductModal.tsx`. Últimos envios do CPF: `RelatedCpfShipments.tsx` no card (fechado até o clique); alerta no clique **EnvioEcom** (`EnvioEcomOrderActions`). Cliente em `CustomerOrders.tsx` + `customer-split-shipping.ts` (Envio 1/2 se ainda não `enviado`; colapsa pacote sem etiqueta depois da expedição; “Trocado de X” se `swappedFrom`). Header da loja: busca mobile abre com `flushSync` + `.focus()` no mesmo toque; ícone da lupa é `pointer-events-none`.
- Proxy/API: requests sob `/api` (Vercel rewrite → DigitalOcean App Platform). A função `api/link-preview.js` e `api/sitemap.js` ficam no front e não passam por esse proxy: a Vercel entrega o arquivo da função antes do rewrite. `/sitemap.xml` aponta para `/api/sitemap`. `/robots.txt` é o `public/robots.txt`.
- Sitemap: páginas fixas `/`, `/ofertas`, `/frete`, `/suporte`, `/kyc`, `/rifas`, mais `/categoria/${encodeURIComponent(nome)}` e `/produto/${encodeURIComponent(id)}` dos produtos ativos. A função pede `GET /api/products` em `https://lobster-app-7f8c2.ondigitalocean.app` e manda `x-forwarded-host` do visitante. Esgotado entra. Inativo não entra. Sem slug de seller. `lastmod` do produto usa `createdAt` (o GET público não manda `updatedAt`). Falha do catálogo responde 503.
- SW: `public/sw.js` — **somente notificações admin**, não PWA offline/sync.

## Auth (resumo)

- Admin: sessão DB + cookie; ver `auth-permissoes.md`.
- Customer: Bearer token em Map in-memory no processo (`middlewares/customer-auth.ts`). Admin pode redefinir senha (`PATCH /admin/customers/:id/password`) e `removeCustomerSessionsForUser` limpa os tokens daquele `userId` neste processo.
- Checkout: token de segurança (`checkout-security.ts` + `/api/security/checkout-token` no app). Sem `sellerCode`, `assignNextOrganicSeller` (`lib/seller-round-robin.ts`) escolhe o próximo slug na mesma transação do pedido. O número sequencial sai de `reserveNextOrderNumber` (`lib/order-number.ts`), chamado também em `orders.ts` e no reenvio de `support.ts`. Loja 1 (`tenant_loja1`, com tenant nulo/`''` no máximo) usa piso 2789; filial usa só `MAX+1`.


## Storage / mídia

- Cloudflare R2 via S3 SDK (`artifacts/api-server/src/lib/r2.ts`).
- Env: `CLOUDFLARE_R2_*`.
- O cron `scripts/src/db-backup-r2.mjs` manda o dump para `kaimports-db-backups/mysql/` e espelha a mídia da loja em `media/` sem apagar. Status em `site_settings` (`backup_last_status`), fora da vitrine.

## Deploy / ambientes conhecidos

| Camada | Evidência |
|--------|-----------|
| FE prod | `artifacts/ka-imports/vercel.json` (Root Directory do projeto). O `vercel.json` da raiz do repo repete o proxy e o rewrite do sitemap, mas não é o arquivo que a Vercel aplica: o HTML no ar tem o CSP e o `X-Frame-Options` só do arquivo do front |
| API prod | Rewrite Vercel → `https://lobster-app-7f8c2.ondigitalocean.app/api/...` |
| SEO | `/robots.txt` estático. `/sitemap.xml` → função `artifacts/ka-imports/api/sitemap.js`. O fallback da SPA já ignora os dois nomes |
| Railway | `railway.json` continua no repo; a API de produção não usa mais essa URL |
| Nixpacks | `nixpacks.toml` (Node 22, pnpm 9, filter api-server, `pnpm install --frozen-lockfile`) |
| Replit | `.replit` / `replit.md` (legado/dev — docs podem estar desatualizados) |

## Offline

- Sem sync offline / IndexedDB de pedidos. SW = push/local notification only.

## Áreas caras de contexto (leitura seletiva)

- `artifacts/ka-imports/src/pages/Admin.tsx`
- `artifacts/api-server/src/routes/orders.ts`, `checkout.ts`
- `lib/api-client-react/src/generated/**`, `lib/api-zod/src/generated/**`
- Docs longos na raiz (`*_ANALYSIS.md`, `*_CATALOG_*.md`, `PERFORMANCE_*.md`)
- `ka-imports-frontend-backup.zip`, `attached_assets/`, `node_modules/`, `dist/`
- `artifacts/mockup-sandbox/**` (só se a tarefa for sandbox)

## TODO confirmar com humano

- Lista completa de domínios de tenants em produção (além de ka-imports.com).
- Se OpenAPI será expandido para cobrir todas as rotas novas.
