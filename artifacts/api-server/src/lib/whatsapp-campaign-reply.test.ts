import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CAMPAIGN_YES_KEYWORDS, type CampaignReplyCandidate } from "./whatsapp-campaign-reply-core";
import {
  handleCampaignInbound,
  processDueCampaignAutoReplies,
  type CampaignReplyRow,
  type CampaignReplyStore,
} from "./whatsapp-campaign-reply";

class MemoryReplyStore implements CampaignReplyStore {
  candidates: CampaignReplyCandidate[] = [];
  replies: CampaignReplyRow[] = [];
  payloads = new Map<string, { instanceKey: "ka_bot"; phone: string; name: string | null; enabled: boolean; message: string }>();
  sends: Array<{ phone: string; message: string }> = [];

  async findSentCandidates(phoneVariants: string[], sinceMs: number): Promise<CampaignReplyCandidate[]> {
    return this.candidates.filter((item) => phoneVariants.includes(item.phone) && item.sentAt >= sinceMs);
  }
  async findReplyByMessageId(messageId: string): Promise<CampaignReplyRow | null> {
    return this.replies.find((item) => item.inboundMessageId === messageId) || null;
  }
  async findReplyByRecipient(campaignId: string, recipientId: string): Promise<CampaignReplyRow | null> {
    return this.replies.find((item) => item.campaignId === campaignId && item.recipientId === recipientId) || null;
  }
  async insertReply(row: CampaignReplyRow): Promise<"inserted" | "duplicate"> {
    if (this.replies.some((item) => item.campaignId === row.campaignId && item.recipientId === row.recipientId)) {
      return "duplicate";
    }
    if (row.inboundMessageId && this.replies.some((item) => item.inboundMessageId === row.inboundMessageId)) {
      return "duplicate";
    }
    this.replies.push({ ...row });
    return "inserted";
  }
  async updateReply(row: CampaignReplyRow): Promise<void> {
    const index = this.replies.findIndex((item) => item.id === row.id);
    if (index >= 0) this.replies[index] = { ...row };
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
  async loadAutoReplyPayload(campaignId: string, recipientId: string) {
    return this.payloads.get(`${campaignId}:${recipientId}`) || null;
  }
}

function seed(store: MemoryReplyStore, now: number, phone = "552180666452") {
  store.candidates.push({
    campaignId: "camp-1",
    recipientId: "rec-1",
    tenantId: "tenant_loja1",
    phone,
    name: "Ana",
    instanceKey: "ka_bot",
    sentAt: now - 60_000,
    autoReplyEnabled: true,
    autoReplyMessage: "Oi {nome}, entra: https://chat.whatsapp.com/abc",
    autoReplyKeywords: [...DEFAULT_CAMPAIGN_YES_KEYWORDS],
  });
  store.payloads.set("camp-1:rec-1", {
    instanceKey: "ka_bot",
    phone,
    name: "Ana",
    enabled: true,
    message: "Oi {nome}, entra: https://chat.whatsapp.com/abc",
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
