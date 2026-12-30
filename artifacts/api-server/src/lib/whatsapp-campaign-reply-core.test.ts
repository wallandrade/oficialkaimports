import assert from "node:assert/strict";
import test from "node:test";
import {
  authorizeCampaignWebhook,
  campaignPhoneVariants,
  campaignPhonesMatch,
  campaignReplyInsideWindow,
  classifyCampaignReply,
  DEFAULT_CAMPAIGN_YES_KEYWORDS,
  messageMatchesYesKeyword,
  parseCampaignInbound,
  parseCampaignYesKeywords,
  pickCampaignForReply,
  type CampaignReplyCandidate,
} from "./whatsapp-campaign-reply-core";

const KEYWORDS = [...DEFAULT_CAMPAIGN_YES_KEYWORDS];

test("palavra de sim aceita frase curta e ignora acento, caixa e pontuação", () => {
  for (const text of ["sim", "Sim", "SIM!", "  sim  ", "s", "ss", "quero", "pode", "manda", "claro", "ok", "👍", "👍!", "Sim, quero", "quero sim", "pode mandar", "Pode mandar o link", "claro, manda"]) {
    assert.equal(messageMatchesYesKeyword(text, KEYWORDS), true, text);
  }
});

test("não e palavra que só contém sim não disparam a resposta", () => {
  for (const text of ["não", "nao", "Não, obrigado", "n", "assim", "simples", "simplesmente", "possível", "mandato", "claroque", "okk", "eu quero", "me manda"]) {
    assert.equal(messageMatchesYesKeyword(text, KEYWORDS), false, text);
  }
});

test("classifica sim e outra resposta", () => {
  assert.equal(classifyCampaignReply("Sim, quero", KEYWORDS), "yes");
  assert.equal(classifyCampaignReply("depois eu vejo", KEYWORDS), "other");
  assert.equal(classifyCampaignReply("não", KEYWORDS), "other");
});

test("lista de palavras vazia volta ao padrão", () => {
  assert.deepEqual(parseCampaignYesKeywords(""), [...DEFAULT_CAMPAIGN_YES_KEYWORDS]);
  assert.deepEqual(parseCampaignYesKeywords("Sim, QUERO"), ["Sim", "QUERO"]);
});

test("telefone casa com e sem o 9 e ignora LID", () => {
  assert.equal(campaignPhonesMatch("5521980666452", "552180666452"), true);
  assert.equal(campaignPhonesMatch("21980666452", "552180666452"), true);
  assert.equal(campaignPhonesMatch("5521980666452", "5511980666452"), false);
  assert.deepEqual(campaignPhoneVariants("81896604192873@lid"), []);
  assert.equal(campaignPhonesMatch("5521980666452", "81896604192873@lid"), false);
  assert.equal(campaignPhoneVariants("5521980666452@c.us")[0], "5521980666452");
});

function candidate(partial: Partial<CampaignReplyCandidate> & Pick<CampaignReplyCandidate, "campaignId" | "sentAt" | "phone">): CampaignReplyCandidate {
  return {
    recipientId: partial.recipientId || `${partial.campaignId}-r`,
    tenantId: "tenant_loja1",
    name: "Ana",
    instanceKey: "ka_bot",
    autoReplyEnabled: true,
    autoReplyMessage: "Link",
    autoReplyKeywords: KEYWORDS,
    ...partial,
  };
}

test("janela aceita atraso curto do TIMESTAMP e recusa sentAt 3 h no futuro", () => {
  const sentAt = Date.parse("2026-12-30T03:38:00.000Z");
  const replyAt = Date.parse("2026-12-30T03:41:00.000Z");
  assert.equal(campaignReplyInsideWindow(sentAt, replyAt), true);
  assert.equal(campaignReplyInsideWindow(sentAt + 1_000, sentAt), true);
  assert.equal(campaignReplyInsideWindow(sentAt + 3 * 60 * 60 * 1000, replyAt), false);
  const picked = pickCampaignForReply([
    candidate({ campaignId: "skew", phone: "552180666452", sentAt: sentAt + 3 * 60 * 60 * 1000 }),
  ], "5521980666452", replyAt);
  assert.equal(picked, null);
});

test("escolhe a campanha mais recente enviada dentro de 7 dias", () => {
  const now = Date.parse("2026-12-30T15:00:00.000Z");
  const picked = pickCampaignForReply([
    candidate({ campaignId: "old", phone: "552180666452", sentAt: now - 2 * 24 * 60 * 60 * 1000 }),
    candidate({ campaignId: "new", phone: "5521980666452", sentAt: now - 60 * 60 * 1000 }),
    candidate({ campaignId: "late", phone: "5521980666452", sentAt: now - 8 * 24 * 60 * 60 * 1000 }),
    candidate({ campaignId: "poly", phone: "5521980666452", sentAt: now - 10 * 60 * 1000, instanceKey: "poly" }),
  ], "5521980666452", now);
  assert.equal(picked?.campaignId, "new");
});

test("webhook ignora fromMe, grupo, status e texto vazio", () => {
  assert.equal(parseCampaignInbound({ fromMe: true, phone: "5521980666452", text: { message: "sim" }, type: "ReceivedCallback" }).ignore, "from_me");
  assert.equal(parseCampaignInbound({ isGroup: true, phone: "5521980666452", text: { message: "sim" }, type: "ReceivedCallback" }).ignore, "group");
  assert.equal(parseCampaignInbound({ type: "DeliveryCallback", phone: "5521980666452", text: { message: "sim" } }).ignore, "not_received");
  assert.equal(parseCampaignInbound({ type: "ReceivedCallback", phone: "5521980666452", image: { caption: "" } }).ignore, "non_text");
  const ok = parseCampaignInbound({
    type: "ReceivedCallback",
    fromMe: false,
    isGroup: false,
    phone: "552180666452",
    chatLid: "81896604192873@lid",
    senderLid: "81896604192873@lid",
    connectedPhone: "5521980666452",
    text: { message: "Sim, quero" },
    messageId: "msg-1",
    instanceId: "ka-inst",
  }, "ka-inst");
  assert.equal(ok.ignore, null);
  if (ok.ignore) return;
  assert.equal(ok.phone, "552180666452");
  assert.equal(ok.text, "Sim, quero");
});

test("ReceivedCallback usa o telefone real mesmo com chatLid", () => {
  const fromSender = parseCampaignInbound({
    type: "ReceivedCallback",
    phone: "81896604192873@lid",
    chatLid: "81896604192873@lid",
    senderPhone: "5521980666452",
    connectedPhone: "5521999999999",
    text: { message: "Sim" },
  });
  assert.equal(fromSender.ignore, null);
  if (!fromSender.ignore) assert.equal(fromSender.phone, "5521980666452");

  const fromChatId = parseCampaignInbound({
    type: "ReceivedCallback",
    phone: "81896604192873@lid",
    chatLid: "81896604192873@lid",
    chatId: "552180666452@c.us",
    connectedPhone: "5521999999999",
    text: { message: "Sim" },
  });
  assert.equal(fromChatId.ignore, null);
  if (!fromChatId.ignore) assert.equal(fromChatId.phone, "552180666452");

  const lidOnly = parseCampaignInbound({
    type: "ReceivedCallback",
    phone: "81896604192873@lid",
    chatLid: "81896604192873@lid",
    connectedPhone: "5521980666452",
    text: { message: "Sim" },
  });
  assert.equal(lidOnly.ignore, "no_phone");
});

test("segredo do webhook recusa vazio, errado e aceita path ou header", () => {
  const env = { ZAPI_CAMPAIGN_WEBHOOK_SECRET: "segredo-campanha" };
  assert.equal(authorizeCampaignWebhook({ env: {}, pathSecret: "segredo-campanha" }).ok, false);
  assert.equal(authorizeCampaignWebhook({ env, pathSecret: "errado-errado" }).ok, false);
  assert.equal(authorizeCampaignWebhook({ env, pathSecret: "segredo-campanha" }).ok, true);
  assert.equal(authorizeCampaignWebhook({ env, headerSecret: "segredo-campanha" }).ok, true);
  const missing = authorizeCampaignWebhook({ env: {}, pathSecret: "x" });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 503);
  const denied = authorizeCampaignWebhook({ env, pathSecret: "nao-e-o-segredo" });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.status, 401);
});
