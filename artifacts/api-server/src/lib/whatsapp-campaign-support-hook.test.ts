import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CAMPAIGN_YES_KEYWORDS, type CampaignReplyCandidate } from "./whatsapp-campaign-reply-core";
import type { CampaignReplyRow, CampaignReplyStore } from "./whatsapp-campaign-reply";
import { campaignAutoReplyCanReserve, campaignAutoReplyReserved, type CampaignAutoReplyStatus } from "./whatsapp-campaign-reply-core";
import { handleMainCampaignSupportHook } from "./whatsapp-campaign-support-hook";

class MemoryReplyStore implements CampaignReplyStore {
  candidates: CampaignReplyCandidate[] = [];
  replies: CampaignReplyRow[] = [];
  payloads = new Map<string, { instanceKey: "ka_bot" | "main" | "poly"; phone: string; name: string | null; enabled: boolean; message: string }>();

  async findSentCandidates(phoneVariants: string[], sinceMs: number, instanceKey: string) {
    return this.candidates.filter((item) => (
      phoneVariants.includes(item.phone) && item.sentAt >= sinceMs && item.instanceKey === instanceKey
    ));
  }
  async findReplyByMessageId(messageId: string) {
    return this.replies.find((item) => item.inboundMessageId === messageId) || null;
  }
  async findReplyByRecipient(campaignId: string, recipientId: string) {
    return this.replies.find((item) => item.campaignId === campaignId && item.recipientId === recipientId) || null;
  }
  async insertReply(row: CampaignReplyRow) {
    this.replies.push({ ...row });
    return "inserted" as const;
  }
  async updateReplyMeta() {}
  async reserveAutoReply(id: string, status: CampaignAutoReplyStatus, sendAfter: number | null) {
    const row = this.replies.find((item) => item.id === id);
    if (!row || !campaignAutoReplyCanReserve(row.autoReplyStatus) || campaignAutoReplyReserved(row.autoReplyStatus)) return false;
    row.autoReplyStatus = status;
    row.sendAfter = sendAfter;
    return true;
  }
  async releaseClaimToWait() {}
  async releaseClaimToPending() {}
  async listDueAutoReplies() { return []; }
  async claimAutoReply() { return null; }
  async markAutoReplySent() {}
  async markAutoReplyFailed() {}
  async failStaleAutoReplySending() { return 0; }
  async listWaitingYesReplies() { return []; }
  async loadAutoReplyPayload(campaignId: string, recipientId: string) {
    return this.payloads.get(`${campaignId}:${recipientId}`) || null;
  }
}

function seed(store: MemoryReplyStore, now: number) {
  store.candidates.push({
    campaignId: "camp-main",
    recipientId: "rec-main",
    tenantId: "tenant_loja1",
    phone: "5535992119139",
    name: "Ana",
    instanceKey: "main",
    sentAt: now - 60_000,
    autoReplyEnabled: true,
    autoReplyMessage: "Link",
    autoReplyKeywords: [...DEFAULT_CAMPAIGN_YES_KEYWORDS],
  });
  store.payloads.set("camp-main:rec-main", {
    instanceKey: "main",
    phone: "5535992119139",
    name: "Ana",
    enabled: true,
    message: "Link",
  });
}

test("sim da campanha no Principal segura o atendimento", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  const hook = await handleMainCampaignSupportHook({
    body: {
      type: "ReceivedCallback",
      phone: "553592119139",
      text: { message: "sim" },
      messageId: "msg-1",
      instanceId: "main-inst",
    },
    tenantId: "tenant_loja1",
    store,
    now,
    random: () => 0,
    mainInstanceId: "main-inst",
  });
  assert.equal(hook.suppressSupport, true);
  assert.equal(store.replies[0]?.replyKind, "yes");
});

test("outra resposta segue o atendimento e a falha do gancho também", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  const other = await handleMainCampaignSupportHook({
    body: {
      type: "ReceivedCallback",
      phone: "5535992119139",
      text: { message: "cadê meu pedido" },
      messageId: "msg-2",
      instanceId: "main-inst",
    },
    tenantId: "tenant_loja1",
    store,
    now,
    mainInstanceId: "main-inst",
  });
  assert.equal(other.suppressSupport, false);
  assert.equal(store.replies[0]?.replyKind, "other");

  const broken = Object.assign(store, {
    findSentCandidates: async () => {
      throw new Error("banco");
    },
  });
  const failed = await handleMainCampaignSupportHook({
    body: {
      type: "ReceivedCallback",
      phone: "5535992119139",
      text: { message: "sim" },
      messageId: "msg-3",
      instanceId: "main-inst",
    },
    tenantId: "tenant_loja1",
    store: broken,
    now,
    mainInstanceId: "main-inst",
  });
  assert.equal(failed.suppressSupport, false);
});

test("sim com phone @lid usa o telefone real e segura o atendimento", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  const hook = await handleMainCampaignSupportHook({
    body: {
      type: "ReceivedCallback",
      phone: "81896604192873@lid",
      chatLid: "81896604192873@lid",
      senderPhone: "553592119139",
      text: { message: "sim" },
      messageId: "msg-lid",
      instanceId: "main-inst",
    },
    tenantId: "tenant_loja1",
    store,
    now,
    random: () => 0,
    mainInstanceId: "main-inst",
  });
  assert.equal(hook.suppressSupport, true);
  assert.equal(store.replies[0]?.replyKind, "yes");
});

test("grupo, poly e tenant_fh-imports não disparam o gancho", async () => {
  const store = new MemoryReplyStore();
  const now = Date.parse("2026-12-30T18:00:00.000Z");
  seed(store, now);
  const group = await handleMainCampaignSupportHook({
    body: { type: "ReceivedCallback", isGroup: true, phone: "5535992119139", text: { message: "sim" }, instanceId: "main-inst" },
    tenantId: "tenant_loja1",
    store,
    now,
    mainInstanceId: "main-inst",
  });
  assert.equal(group.suppressSupport, false);
  const poly = await handleMainCampaignSupportHook({
    body: { type: "ReceivedCallback", phone: "5535992119139", text: { message: "sim" }, instanceId: "poly-inst" },
    tenantId: "tenant_loja1",
    polyInstanceId: "poly-inst",
    store,
    now,
    mainInstanceId: "main-inst",
  });
  assert.equal(poly.suppressSupport, false);
  const fh = await handleMainCampaignSupportHook({
    body: { type: "ReceivedCallback", phone: "5535992119139", text: { message: "sim" }, instanceId: "main-inst" },
    tenantId: "tenant_fh-imports",
    store,
    now,
    mainInstanceId: "main-inst",
  });
  assert.equal(fh.suppressSupport, false);
  assert.equal(store.replies.length, 0);
});
