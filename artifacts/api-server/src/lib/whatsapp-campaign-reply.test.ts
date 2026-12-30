import assert from "node:assert/strict";
import test from "node:test";
import {
  campaignAutoReplyCanReserve,
  campaignAutoReplyReserved,
  campaignAutoReplySaveFound,
  campaignAutoReplySupported,
  DEFAULT_CAMPAIGN_YES_KEYWORDS,
  nextCampaignAutoReplyWaitStatus,
  type CampaignAutoReplyStatus,
  type CampaignReplyCandidate,
} from "./whatsapp-campaign-reply-core";
import {
  handleCampaignInbound,
  processDueCampaignAutoReplies,
  requeueWaitingCampaignAutoReplies,
  type CampaignReplyRow,
  type CampaignReplyStore,
} from "./whatsapp-campaign-reply";

class MemoryReplyStore implements CampaignReplyStore {
  candidates: CampaignReplyCandidate[] = [];
  replies: CampaignReplyRow[] = [];
  payloads = new Map<string, { instanceKey: "ka_bot" | "main" | "poly"; phone: string; name: string | null; enabled: boolean; message: string }>();
  sends: Array<{ phone: string; message: string }> = [];
  raceInsertOther = false;

  async findSentCandidates(phoneVariants: string[], sinceMs: number, instanceKey?: string): Promise<CampaignReplyCandidate[]> {
    return this.candidates.filter((item) => (
      phoneVariants.includes(item.phone)
      && item.sentAt >= sinceMs
      && (!instanceKey || item.instanceKey === instanceKey)
    ));
  }
  async findReplyByMessageId(messageId: string): Promise<CampaignReplyRow | null> {
    return this.replies.find((item) => item.inboundMessageId === messageId) || null;
  }
  async findReplyByRecipient(campaignId: string, recipientId: string): Promise<CampaignReplyRow | null> {
    return this.replies.find((item) => item.campaignId === campaignId && item.recipientId === recipientId) || null;
  }
  async insertReply(row: CampaignReplyRow): Promise<"inserted" | "duplicate"> {
    if (this.raceInsertOther && this.replies.length === 0) {
      this.replies.push({
        ...row,
        id: "race-other",
        inboundMessageId: "msg-other-race",
        replyText: "depois",
        replyKind: "other",
        autoReplyStatus: "none",
        sendAfter: null,
      });
      this.raceInsertOther = false;
      return "duplicate";
    }
    if (this.replies.some((item) => item.campaignId === row.campaignId && item.recipientId === row.recipientId)) {
      return "duplicate";
    }
    if (row.inboundMessageId && this.replies.some((item) => item.inboundMessageId === row.inboundMessageId)) {
      return "duplicate";
    }
    this.replies.push({ ...row });
    return "inserted";
  }
  async updateReplyMeta(row: Pick<CampaignReplyRow, "id" | "inboundMessageId" | "replyText" | "replyKind" | "repliedAt">): Promise<void> {
    const current = this.replies.find((item) => item.id === row.id);
    if (!current) return;
    current.inboundMessageId = row.inboundMessageId || current.inboundMessageId;
    current.replyText = row.replyText;
    current.replyKind = row.replyKind;
    current.repliedAt = row.repliedAt;
  }
  async reserveAutoReply(id: string, status: CampaignAutoReplyStatus, sendAfter: number | null): Promise<boolean> {
    const row = this.replies.find((item) => item.id === id);
    if (!row || !campaignAutoReplyCanReserve(row.autoReplyStatus) || campaignAutoReplyReserved(row.autoReplyStatus)) {
      return false;
    }
    row.autoReplyStatus = status;
    row.sendAfter = sendAfter;
    row.autoReplyError = null;
    return true;
  }
  async releaseClaimToWait(id: string, status: "skipped_disabled" | "waiting_text"): Promise<void> {
    const row = this.replies.find((item) => item.id === id);
    if (!row || row.autoReplyStatus !== "sending") return;
    row.autoReplyStatus = status;
    row.sendAfter = null;
    row.autoReplyError = null;
  }
  async releaseClaimToPending(id: string, sendAfter: number): Promise<void> {
    const row = this.replies.find((item) => item.id === id);
    if (!row || row.autoReplyStatus !== "sending") return;
    row.autoReplyStatus = "pending";
    row.sendAfter = sendAfter;
    row.autoReplyError = null;
  }
  async listDueAutoReplies(now: number): Promise<CampaignReplyRow[]> {
    return this.replies.filter((item) => item.autoReplyStatus === "pending" && (item.sendAfter || 0) <= now);
  }
  async claimAutoReply(id: string): Promise<CampaignReplyRow | null> {
    const row = this.replies.find((item) => item.id === id);
    if (!row || row.autoReplyStatus !== "pending") return null;
    row.autoReplyStatus = "sending";
    return { ...row };
  }
  async markAutoReplySent(id: string, now: number): Promise<void> {
    const row = this.replies.find((item) => item.id === id);
    if (!row || row.autoReplyStatus !== "sending") return;
    row.autoReplyStatus = "sent";
    row.autoReplyAt = now;
    row.autoReplyError = null;
  }
  async markAutoReplyFailed(id: string, error: string, now: number): Promise<void> {
    const row = this.replies.find((item) => item.id === id);
    if (!row || row.autoReplyStatus !== "sending") return;
    row.autoReplyStatus = "failed";
    row.autoReplyError = error;
    row.autoReplyAt = now;
  }
  async failStaleAutoReplySending(): Promise<number> {
    return 0;
  }
  async listWaitingYesReplies(campaignId: string): Promise<CampaignReplyRow[]> {
    return this.replies.filter((item) => (
      item.campaignId === campaignId
      && item.replyKind === "yes"
      && campaignAutoReplyCanReserve(item.autoReplyStatus)
    ));
  }
  async loadAutoReplyPayload(campaignId: string, recipientId: string) {
    return this.payloads.get(`${campaignId}:${recipientId}`) || null;
  }
}

function seed(store: MemoryReplyStore, now: number, phone = "552180666452", enabled = true, message = "Oi {nome}, entra: https://chat.whatsapp.com/abc") {
  store.candidates.push({
    campaignId: "camp-1",
    recipientId: "rec-1",
    tenantId: "tenant_loja1",
    phone,
    name: "Ana",
    instanceKey: "ka_bot",
    sentAt: now - 60_000,
    autoReplyEnabled: enabled,
    autoReplyMessage: message,
    autoReplyKeywords: [...DEFAULT_CAMPAIGN_YES_KEYWORDS],
  });
  store.payloads.set("camp-1:rec-1", {
    instanceKey: "ka_bot",
    phone,
    name: "Ana",
    enabled,
    message,
  });
}

function inbound(phone: string, text: string, messageId: string) {
  return {
    type: "ReceivedCallback",
    fromMe: false,
    isGroup: false,
    phone,
    text: { message: text },
    messageId,
    instanceId: "ka-inst",
  };
}

test("sim grava a resposta e o webhook repetido não agenda outro envio", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  const first = await handleCampaignInbound({
    body: inbound("5521980666452", "Sim, quero", "msg-1"),
    store,
    now,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(first.recorded, true);
  assert.equal(first.queued, true);
  assert.equal(store.replies.length, 1);
  assert.equal(store.replies[0]?.replyKind, "yes");
  assert.equal(store.replies[0]?.autoReplyStatus, "pending");
  const again = await handleCampaignInbound({
    body: inbound("5521980666452", "Sim, quero", "msg-1"),
    store,
    now: now + 1000,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(again.ignore, "duplicate");
  assert.equal(store.replies.length, 1);
  const otherId = await handleCampaignInbound({
    body: inbound("5521980666452", "sim", "msg-2"),
    store,
    now: now + 2000,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(otherId.queued, false);
  assert.equal(store.replies[0]?.autoReplyStatus, "pending");
});

test("mensagem posterior não devolve status reservado ou enviado para pending", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  await handleCampaignInbound({
    body: inbound("5521980666452", "sim", "msg-sent"),
    store,
    now,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  await processDueCampaignAutoReplies({
    store,
    now: now + 5_000,
    send: async (input) => {
      store.sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(store.replies[0]?.autoReplyStatus, "sent");
  await handleCampaignInbound({
    body: inbound("5521980666452", "sim de novo", "msg-later"),
    store,
    now: now + 6_000,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(store.replies[0]?.autoReplyStatus, "sent");
  const again = await processDueCampaignAutoReplies({
    store,
    now: now + 30_000,
    send: async (input) => {
      store.sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(again, 0);
  assert.equal(store.sends.length, 1);
});

test("corrida de duas primeiras mensagens não perde o sim", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  store.raceInsertOther = true;
  const result = await handleCampaignInbound({
    body: inbound("5521980666452", "sim", "msg-yes-race"),
    store,
    now,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(result.recorded, true);
  assert.equal(result.queued, true);
  assert.equal(store.replies[0]?.replyKind, "yes");
  assert.equal(store.replies[0]?.autoReplyStatus, "pending");
});

test("desligar a resposta automática não marca falha e religar reenvia o sim", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now, "552180666452", false, "Oi {nome}");
  await handleCampaignInbound({
    body: inbound("552180666452", "sim", "msg-off"),
    store,
    now,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(store.replies[0]?.autoReplyStatus, "skipped_disabled");
  store.candidates[0]!.autoReplyEnabled = true;
  store.payloads.set("camp-1:rec-1", {
    instanceKey: "ka_bot",
    phone: "552180666452",
    name: "Ana",
    enabled: true,
    message: "Oi {nome}",
  });
  const queued = await requeueWaitingCampaignAutoReplies({
    campaignId: "camp-1",
    enabled: true,
    message: "Oi {nome}",
    store,
    now: now + 1_000,
    random: () => 0,
  });
  assert.equal(queued, 1);
  assert.equal(store.replies[0]?.autoReplyStatus, "pending");
  const sent = await processDueCampaignAutoReplies({
    store,
    now: now + 10_000,
    send: async (input) => {
      store.sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(sent, 1);
  assert.equal(store.replies[0]?.autoReplyStatus, "sent");
});

test("sim com texto vazio espera e sai quando o texto é salvo", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now, "552180666452", true, "");
  await handleCampaignInbound({
    body: inbound("552180666452", "quero", "msg-empty"),
    store,
    now,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(store.replies[0]?.autoReplyStatus, "waiting_text");
  store.candidates[0]!.autoReplyMessage = "Link do grupo";
  store.payloads.set("camp-1:rec-1", {
    instanceKey: "ka_bot",
    phone: "552180666452",
    name: "Ana",
    enabled: true,
    message: "Link do grupo",
  });
  await requeueWaitingCampaignAutoReplies({
    campaignId: "camp-1",
    enabled: true,
    message: "Link do grupo",
    store,
    now: now + 1_000,
    random: () => 0,
  });
  const sent = await processDueCampaignAutoReplies({
    store,
    now: now + 10_000,
    send: async (input) => {
      store.sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(sent, 1);
  assert.equal(store.sends[0]?.message, "Link do grupo");
});

test("outra resposta só grava e não envia", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  const result = await handleCampaignInbound({
    body: inbound("552180666452", "depois eu vejo", "msg-other"),
    store,
    now,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(result.recorded, true);
  assert.equal(result.queued, false);
  assert.equal(store.replies[0]?.replyKind, "other");
  assert.equal(store.replies[0]?.autoReplyStatus, "none");
});

test("número fora da campanha não grava", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  const result = await handleCampaignInbound({
    body: inbound("5511999998888", "sim", "msg-x"),
    store,
    now,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(result.ignore, "no_campaign");
  assert.equal(store.replies.length, 0);
});

test("envio da resposta automática sai uma vez, com {nome}", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  await handleCampaignInbound({
    body: inbound("5521980666452", "sim", "msg-send"),
    store,
    now,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  const sent = await processDueCampaignAutoReplies({
    store,
    now: now + 5_000,
    send: async (input) => {
      store.sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(sent, 1);
  assert.equal(store.sends.length, 1);
  assert.equal(store.sends[0]?.message.includes("Ana"), true);
  assert.equal(store.replies[0]?.autoReplyStatus, "sent");
  const again = await processDueCampaignAutoReplies({
    store,
    now: now + 30_000,
    send: async (input) => {
      store.sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(again, 0);
  assert.equal(store.sends.length, 1);
});

test("falha da Z-API marca a resposta automática como falha", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  await handleCampaignInbound({
    body: inbound("5521980666452", "quero", "msg-fail"),
    store,
    now,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  await processDueCampaignAutoReplies({
    store,
    now: now + 5_000,
    send: async () => ({ ok: false, error: "http_500" }),
  });
  assert.equal(store.replies[0]?.autoReplyStatus, "failed");
  assert.equal(store.replies[0]?.autoReplyError, "http_500");
});

test("sim gravado com texto vazio sobe se o texto já foi salvo no meio do webhook", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now, "552180666452", true, "");
  store.payloads.set("camp-1:rec-1", {
    instanceKey: "ka_bot",
    phone: "552180666452",
    name: "Ana",
    enabled: true,
    message: "Link novo",
  });
  const result = await handleCampaignInbound({
    body: inbound("552180666452", "sim", "msg-race-save"),
    store,
    now,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(result.queued, true);
  assert.equal(store.replies[0]?.autoReplyStatus, "pending");
});

test("sim no canal Principal grava e pede para o atendimento não responder", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  store.candidates.push({
    campaignId: "camp-main",
    recipientId: "rec-main",
    tenantId: "tenant_loja1",
    phone: "5535992119139",
    name: "Ana",
    instanceKey: "main",
    sentAt: now - 60_000,
    autoReplyEnabled: true,
    autoReplyMessage: "Link {nome}",
    autoReplyKeywords: [...DEFAULT_CAMPAIGN_YES_KEYWORDS],
  });
  store.payloads.set("camp-main:rec-main", {
    instanceKey: "main",
    phone: "5535992119139",
    name: "Ana",
    enabled: true,
    message: "Link {nome}",
  });
  const yes = await handleCampaignInbound({
    body: {
      type: "ReceivedCallback",
      fromMe: false,
      isGroup: false,
      phone: "553592119139",
      text: { message: "sim" },
      messageId: "msg-main-yes",
      instanceId: "main-inst",
    },
    store,
    now,
    random: () => 0,
    instanceKey: "main",
    expectedInstanceId: "main-inst",
  });
  assert.equal(yes.recorded, true);
  assert.equal(yes.queued, true);
  assert.equal(yes.yesAutoReply, true);
  const other = await handleCampaignInbound({
    body: {
      type: "ReceivedCallback",
      phone: "5511988887777",
      text: { message: "cadê meu pedido" },
      messageId: "msg-main-other",
      instanceId: "main-inst",
    },
    store,
    now,
    instanceKey: "main",
    expectedInstanceId: "main-inst",
  });
  assert.equal(other.ignore, "no_campaign");
  assert.equal(other.yesAutoReply, false);
});

test("grupo no inbound da campanha continua ignorado", async () => {
  const store = new MemoryReplyStore();
  const result = await handleCampaignInbound({
    body: {
      type: "ReceivedCallback",
      isGroup: true,
      phone: "5535992119139",
      text: { message: "sim" },
      messageId: "msg-group",
      instanceId: "main-inst",
    },
    store,
    instanceKey: "main",
    expectedInstanceId: "main-inst",
  });
  assert.equal(result.ignore, "group");
  assert.equal(result.yesAutoReply, false);
});

test("status desconectado devolve a resposta automática para pendente", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  await handleCampaignInbound({
    body: inbound("5521980666452", "sim", "msg-offline"),
    store,
    now,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  const sent = await processDueCampaignAutoReplies({
    store,
    send: async (input) => {
      store.sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
    now: now + 20_000,
    connectionCheck: async () => ({ state: "disconnected" }),
  });
  assert.equal(sent, 0);
  assert.equal(store.sends.length, 0);
  assert.equal(store.replies[0]?.autoReplyStatus, "pending");
});

test("salvar sem mudança continua achando a campanha e o canal Ka bot", () => {
  assert.equal(campaignAutoReplySaveFound({ id: "camp-1" }), true);
  assert.equal(campaignAutoReplySaveFound(undefined), false);
  assert.equal(campaignAutoReplySupported("ka_bot"), true);
  assert.equal(campaignAutoReplySupported("main"), true);
  assert.equal(campaignAutoReplySupported("poly"), false);
  assert.equal(nextCampaignAutoReplyWaitStatus({
    kind: "yes",
    autoReplyEnabled: false,
    autoReplyMessage: "",
    instanceKey: "ka_bot",
  }), "skipped_disabled");
  assert.equal(nextCampaignAutoReplyWaitStatus({
    kind: "yes",
    autoReplyEnabled: true,
    autoReplyMessage: "",
    instanceKey: "ka_bot",
  }), "waiting_text");
});
