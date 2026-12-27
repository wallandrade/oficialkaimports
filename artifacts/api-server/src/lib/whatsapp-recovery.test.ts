import assert from "node:assert/strict";
import test from "node:test";
import { addRecoverySpend, canonicalRecoveryPhone, paidTimesForRecoveryPhone, pickRecoveryCandidate, recoveryAmountAfterMessage, pickRecoveryReplyTenant, recoveryAnswerId, recoveryBelongsToTenant, recoveryCanSend, recoveryDirectUnavailable, recoveryMessage, recoveryOptionList, recoveryOrderAmount, recoveryQuietHours, recoveryRecoveredPercent, recoveryReplyMessage, recoverySaleAfterMessage, salesForRecoveryPhone, recoverySurveyStats, recoveryTenantId, RECOVERY_PRICE_ASK, RECOVERY_THANKS } from "./whatsapp-recovery";

const day = 24 * 60 * 60 * 1000;

test("recuperação começa pelo cliente mais antigo e pula quem já recebeu", () => {
  const now = new Date("2026-10-23T15:00:00.000Z");
  const old = { phone: "5535991111111", name: "Ana", lastAt: new Date(now.getTime() - 80 * day) };
  const older = { phone: "5535992222222", name: "Bia", lastAt: new Date(now.getTime() - 120 * day) };
  const recent = { phone: "5535993333333", name: "Caio", lastAt: new Date(now.getTime() - 10 * day) };
  const picked = pickRecoveryCandidate({
    customers: [old, older, recent],
    sent: [{ phone: older.phone, lastOrderAt: older.lastAt }],
    ignored: new Set(),
    now,
    days: 40,
  });
  assert.equal(picked?.phone, old.phone);
});

test("recuperação não repete o mesmo telefone quando a data gravada volta um pouco menor", () => {
  const now = new Date("2026-10-23T15:00:00.000Z");
  const first = { phone: "5535991111111", name: "Ana", lastAt: new Date(now.getTime() - 80 * day) };
  const next = { phone: "5535992222222", name: "Bia", lastAt: new Date(now.getTime() - 70 * day) };
  const picked = pickRecoveryCandidate({
    customers: [first, next],
    sent: [{ phone: first.phone, lastOrderAt: new Date(first.lastAt.getTime() - 3 * 60 * 60 * 1000) }],
    ignored: new Set(),
    now,
    days: 40,
  });
  assert.equal(picked?.phone, next.phone);
});

test("gasto soma só os pedidos pagos do mesmo telefone", () => {
  const spent = new Map<string, number>();
  addRecoverySpend(spent, "5511986747851", "80.50");
  addRecoverySpend(spent, "11986747851", 19.5);
  addRecoverySpend(spent, "5561996250634", "10.00");
  assert.equal(spent.get("5511986747851"), 10000);
  assert.equal(canonicalRecoveryPhone("556196250634"), "5561996250634");
});

test("pedido antigo sem total usa o valor pago ou os produtos", () => {
  assert.equal(recoveryOrderAmount({ total: "0.00", paidAmount: "150,00" }), 150);
  assert.equal(recoveryOrderAmount({
    total: 0,
    products: [{ quantity: 2, price: "40.00", lineDiscount: 10 }],
    shippingCost: "20.00",
    discountAmount: 0,
  }), 90);
});

test("pesquisa reconhece o clique e calcula a porcentagem", () => {
  assert.equal(recoveryAnswerId("preco"), "preco");
  assert.equal(recoveryAnswerId("2"), "objetivo");
  assert.equal(recoveryAnswerId("outro"), null);
  const list = recoveryOptionList();
  assert.equal(list.options.length, 4);
  assert.ok(list.options.every((option) => option.title.length <= 24));
  const stats = recoverySurveyStats(new Map([["preco", 5], ["vendas", 5], ["", 30]]));
  assert.equal(stats.answered, 10);
  assert.equal(stats.unanswered, 30);
  assert.equal(stats.options[0].percent, 50);
  assert.equal(recoveryReplyMessage("preco"), RECOVERY_PRICE_ASK);
  assert.equal(recoveryReplyMessage("objetivo"), RECOVERY_THANKS);
  assert.match(RECOVERY_PRICE_ASK, /print ou a tabela de preço/);
});

test("horário salvo libera o envio dentro da faixa", () => {
  const night = new Date("2026-10-23T23:30:00.000Z");
  assert.equal(recoveryQuietHours(night, 10, 19), true);
  assert.equal(recoveryQuietHours(night, 10, 22), false);
  assert.equal(recoveryQuietHours(new Date("2026-10-23T14:30:00.000Z"), 10, 19), false);
});

test("venda paga depois da mensagem marca recuperado", () => {
  const sentAt = new Date("2026-10-20T12:00:00.000Z");
  const before = new Date("2026-10-01T12:00:00.000Z");
  const after = new Date("2026-10-28T12:00:00.000Z");
  assert.equal(recoverySaleAfterMessage(sentAt, [before]), false);
  assert.equal(recoverySaleAfterMessage(sentAt, [before, after]), true);
  assert.equal(recoverySaleAfterMessage(sentAt, [sentAt]), false);
  const index = new Map<string, Date[]>([
    ["5511986747851", [after]],
    ["551186747851", [after]],
  ]);
  assert.equal(paidTimesForRecoveryPhone(index, "11986747851").length, 1);
  assert.equal(recoverySaleAfterMessage(sentAt, paidTimesForRecoveryPhone(index, "11986747851")), true);
  assert.equal(recoveryRecoveredPercent(3, 225), 1.3);
  assert.equal(recoveryRecoveredPercent(0, 10), 0);
  const sent = new Date("2026-10-20T12:00:00.000Z");
  const sales = salesForRecoveryPhone(new Map([
    ["5511986747851", [
      { id: "antes", at: new Date("2026-10-01T12:00:00.000Z"), cents: 5000 },
      { id: "depois", at: new Date("2026-10-28T12:00:00.000Z"), cents: 133000 },
    ]],
    ["551186747851", [
      { id: "depois", at: new Date("2026-10-28T12:00:00.000Z"), cents: 133000 },
    ]],
  ]), "11986747851");
  assert.equal(sales.length, 2);
  assert.equal(recoveryAmountAfterMessage(sent, sales), 1330);
});

test("mensagem troca o primeiro nome", () => {
  const text = recoveryMessage("Oi, {nome}.", "Maria Silva");
  assert.equal(text, "Oi, Maria.");
});

test("recuperação separa a Ka das filiais e uma filial da outra", () => {
  assert.equal(recoveryTenantId(""), "tenant_loja1");
  assert.equal(recoveryTenantId(null), "tenant_loja1");
  assert.equal(recoveryTenantId(" tenant_filial_a "), "tenant_filial_a");
  assert.equal(recoveryBelongsToTenant(null, "tenant_loja1"), true);
  assert.equal(recoveryBelongsToTenant("", "tenant_loja1"), true);
  assert.equal(recoveryBelongsToTenant("tenant_loja1", "tenant_loja1"), true);
  assert.equal(recoveryBelongsToTenant("tenant_filial_a", "tenant_loja1"), false);
  assert.equal(recoveryBelongsToTenant("tenant_loja1", "tenant_filial_a"), false);
  assert.equal(recoveryBelongsToTenant(null, "tenant_filial_a"), false);
  assert.equal(recoveryBelongsToTenant("tenant_filial_b", "tenant_filial_a"), false);
  assert.equal(recoveryBelongsToTenant("tenant_filial_a", "tenant_filial_a"), true);
});

test("filial manda só com a automação dela, nunca com o WhatsApp da Ka", () => {
  assert.equal(recoveryDirectUnavailable("direto", "tenant_loja1"), false);
  assert.equal(recoveryDirectUnavailable("direto", ""), false);
  assert.equal(recoveryDirectUnavailable("direto", "tenant_filial_a"), true);
  assert.equal(recoveryDirectUnavailable("n8n", "tenant_filial_a"), false);
  assert.equal(recoveryCanSend({ channel: "direto", tenantId: "tenant_loja1", webhookUrl: "", zapiReady: true }), true);
  assert.equal(recoveryCanSend({ channel: "direto", tenantId: "tenant_loja1", webhookUrl: "", zapiReady: false }), false);
  assert.equal(recoveryCanSend({ channel: "direto", tenantId: "tenant_filial_a", webhookUrl: "https://n8n.filial/x", zapiReady: true }), false);
  assert.equal(recoveryCanSend({ channel: "n8n", tenantId: "tenant_filial_a", webhookUrl: "https://n8n.filial/x", zapiReady: true }), true);
  assert.equal(recoveryCanSend({ channel: "n8n", tenantId: "tenant_filial_a", webhookUrl: "", zapiReady: true }), false);
});

test("resposta da pesquisa vai para a loja certa", () => {
  const old = new Date("2026-12-20T12:00:00.000Z");
  const newer = new Date("2026-12-26T12:00:00.000Z");
  const tenantOf = (pick: ReturnType<typeof pickRecoveryReplyTenant>) => pick?.tenantId ?? null;
  // Webhook da filial: só envios da própria filial.
  assert.equal(tenantOf(pickRecoveryReplyTenant([{ tenantId: "tenant_filial_a", sentAt: old }], "tenant_filial_a")), "tenant_filial_a");
  assert.equal(pickRecoveryReplyTenant([{ tenantId: "tenant_loja1", sentAt: old }], "tenant_filial_a"), null);
  assert.equal(pickRecoveryReplyTenant([{ tenantId: "tenant_filial_b", sentAt: old, legacyKaNumber: true }], "tenant_filial_a"), null);
  // Webhook da Ka: envio da Ka primeiro, mesmo mais antigo.
  const ka = pickRecoveryReplyTenant([
    { tenantId: "tenant_filial_a", sentAt: newer, legacyKaNumber: true },
    { tenantId: "tenant_loja1", sentAt: old },
  ], "tenant_loja1");
  assert.deepEqual(ka, { tenantId: "tenant_loja1", legacyOnly: false, sentAt: old });
  assert.equal(tenantOf(pickRecoveryReplyTenant([{ tenantId: null, sentAt: old }], "")), "tenant_loja1");
  // Sem envio da Ka: só envio antigo de filial (saiu pelo WhatsApp da Ka).
  const legacy = pickRecoveryReplyTenant([
    { tenantId: "tenant_filial_a", sentAt: old, legacyKaNumber: true },
    { tenantId: "tenant_filial_b", sentAt: newer, legacyKaNumber: false },
  ], "tenant_loja1");
  assert.deepEqual(legacy, { tenantId: "tenant_filial_a", legacyOnly: true, sentAt: old });
  // Envio novo de filial (n8n dela) nunca entra pela Ka.
  assert.equal(pickRecoveryReplyTenant([{ tenantId: "tenant_filial_b", sentAt: newer, legacyKaNumber: false }], "tenant_loja1"), null);
  assert.equal(pickRecoveryReplyTenant([{ tenantId: "tenant_filial_b", sentAt: newer }], "tenant_loja1"), null);
  assert.equal(pickRecoveryReplyTenant([], "tenant_loja1"), null);
});
