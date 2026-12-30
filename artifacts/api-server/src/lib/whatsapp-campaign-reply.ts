import crypto from "node:crypto";
import { renderCampaignMessage, type CampaignInstanceKey } from "./whatsapp-campaign-core";
import {
  CAMPAIGN_AUTO_REPLY_STALE_MS,
  campaignAutoReplyAlreadyClaimed,
  campaignAutoReplyDelayMs,
  campaignPhoneVariants,
  campaignReplySnippet,
  classifyCampaignReply,
  parseCampaignInbound,
  pickCampaignForReply,
  shouldQueueCampaignAutoReply,
  type CampaignAutoReplyStatus,
  type CampaignReplyCandidate,
  type CampaignReplyKind,
} from "./whatsapp-campaign-reply-core";

export type CampaignReplyRow = {
  id: string;
  campaignId: string;
  recipientId: string;
  tenantId: string;
  phone: string;
  inboundMessageId: string | null;
  replyText: string;
  replyKind: CampaignReplyKind;
  autoReplyStatus: CampaignAutoReplyStatus;
  autoReplyError: string | null;
  sendAfter: number | null;
  repliedAt: number;
  autoReplyAt: number | null;
};

export type CampaignReplyStore = {
  findSentCandidates(phoneVariants: string[], sinceMs: number, instanceKey: CampaignInstanceKey): Promise<CampaignReplyCandidate[]>;
  findReplyByMessageId(messageId: string): Promise<CampaignReplyRow | null>;
  findReplyByRecipient(campaignId: string, recipientId: string): Promise<CampaignReplyRow | null>;
  insertReply(row: CampaignReplyRow): Promise<"inserted" | "duplicate">;
  updateReply(row: CampaignReplyRow): Promise<void>;
  listDueAutoReplies(now: number, limit: number): Promise<CampaignReplyRow[]>;
  claimAutoReply(id: string): Promise<CampaignReplyRow | null>;
  markAutoReplySent(id: string, now: number): Promise<void>;
  markAutoReplyFailed(id: string, error: string, now: number): Promise<void>;
  failStaleAutoReplySending(staleBefore: number): Promise<number>;
  loadAutoReplyPayload(campaignId: string, recipientId: string): Promise<{
    instanceKey: CampaignInstanceKey;
    phone: string;
    name: string | null;
    enabled: boolean;
    message: string;
  } | null>;
};

export type CampaignReplySend = (input: {
  instance: CampaignInstanceKey;
  phone: string;
  message: string;
}) => Promise<{ ok: true } | { ok: false; error: string }>;

function missingTable(err: unknown): boolean {
  return String((err as { code?: string } | null)?.code || "") === "ER_NO_SUCH_TABLE";
}

function newId(): string {
  return crypto.randomBytes(16).toString("hex");
}

async function productionStore(): Promise<CampaignReplyStore> {
  const mod = await import("./whatsapp-campaign-reply-mysql");
  return mod.mysqlCampaignReplyStore;
}

async function productionSend(): Promise<CampaignReplySend> {
  const mod = await import("./whatsapp-campaign-reply-mysql");
  return mod.sendCampaignAutoReply;
}

export async function handleCampaignInbound(input: {
  body: unknown;
  store?: CampaignReplyStore;
  now?: number;
  random?: () => number;
  expectedInstanceId?: string | null;
}): Promise<{ recorded: boolean; queued: boolean; ignore: string | null }> {
  const store = input.store ?? await productionStore();
  const now = input.now ?? Date.now();
  const parsed = parseCampaignInbound(
    input.body,
    input.expectedInstanceId ?? process.env.ZAPI_KA_BOT_INSTANCE_ID,
  );
  if (parsed.ignore) return { recorded: false, queued: false, ignore: parsed.ignore };
  if (parsed.messageId) {
    const seen = await store.findReplyByMessageId(parsed.messageId);
    if (seen) return { recorded: true, queued: false, ignore: "duplicate" };
  }
  const variants = campaignPhoneVariants(parsed.phone);
  const candidates = await store.findSentCandidates(variants, now - 7 * 24 * 60 * 60 * 1000, "ka_bot");
  const picked = pickCampaignForReply(candidates, parsed.phone, now, "ka_bot");
  if (!picked) return { recorded: false, queued: false, ignore: "no_campaign" };

  const kind = classifyCampaignReply(parsed.text, picked.autoReplyKeywords);
  const snippet = campaignReplySnippet(parsed.text);
  const existing = await store.findReplyByRecipient(picked.campaignId, picked.recipientId);
  const alreadyClaimed = campaignAutoReplyAlreadyClaimed(existing?.autoReplyStatus);
  const queue = shouldQueueCampaignAutoReply({
    kind,
    autoReplyEnabled: picked.autoReplyEnabled,
    alreadyClaimed,
  });
  const delay = queue ? campaignAutoReplyDelayMs(input.random) : 0;

  if (!existing) {
    const inserted = await store.insertReply({
      id: newId(),
      campaignId: picked.campaignId,
      recipientId: picked.recipientId,
      tenantId: picked.tenantId,
      phone: picked.phone,
      inboundMessageId: parsed.messageId,
      replyText: snippet,
      replyKind: kind,
      autoReplyStatus: queue ? "pending" : "none",
      autoReplyError: null,
      sendAfter: queue ? now + delay : null,
      repliedAt: now,
      autoReplyAt: null,
    });
    if (inserted === "duplicate") return { recorded: true, queued: false, ignore: "duplicate" };
    return { recorded: true, queued: queue, ignore: null };
  }

  const next: CampaignReplyRow = {
    ...existing,
    inboundMessageId: parsed.messageId || existing.inboundMessageId,
    replyText: snippet,
    replyKind: existing.replyKind === "yes" ? "yes" : kind,
    autoReplyStatus: queue ? "pending" : existing.autoReplyStatus,
    sendAfter: queue ? now + delay : existing.sendAfter,
    repliedAt: now,
  };
  if (existing.replyKind === "yes" && kind === "other" && alreadyClaimed) {
    next.replyKind = "yes";
    next.replyText = existing.replyText;
  }
  await store.updateReply(next);
  return { recorded: true, queued: queue, ignore: null };
}

export async function processDueCampaignAutoReplies(input: {
  store?: CampaignReplyStore;
  send?: CampaignReplySend;
  now?: number;
} = {}): Promise<number> {
  const store = input.store ?? await productionStore();
  const send = input.send ?? await productionSend();
  const now = input.now ?? Date.now();
  await store.failStaleAutoReplySending(now - CAMPAIGN_AUTO_REPLY_STALE_MS);
  const due = await store.listDueAutoReplies(now, 20);
  let sentCount = 0;
  for (const row of due) {
    const claimed = await store.claimAutoReply(row.id);
    if (!claimed) continue;
    const payload = await store.loadAutoReplyPayload(claimed.campaignId, claimed.recipientId);
    if (!payload || !payload.enabled) {
      await store.markAutoReplyFailed(claimed.id, "auto_reply_desligada", now);
      continue;
    }
    if (!payload.message.trim()) {
      await store.updateReply({
        ...claimed,
        autoReplyStatus: "pending",
        sendAfter: now + 15_000,
      });
      continue;
    }
    const rendered = renderCampaignMessage(payload.message, payload.name);
    const outcome = await send({
      instance: payload.instanceKey,
      phone: payload.phone,
      message: rendered,
    });
    if (outcome.ok) {
      await store.markAutoReplySent(claimed.id, now);
      sentCount += 1;
    } else {
      await store.markAutoReplyFailed(claimed.id, outcome.error, now);
    }
  }
  return sentCount;
}

export async function runCampaignAutoReplyTick(now = Date.now()): Promise<void> {
  try {
    await processDueCampaignAutoReplies({ now });
  } catch (err) {
    if (missingTable(err)) return;
    throw err;
  }
}

export async function handleCampaignInboundSafe(body: unknown): Promise<void> {
  try {
    await handleCampaignInbound({ body });
  } catch (err) {
    if (missingTable(err)) return;
    console.warn("[WhatsApp disparo] inbound falhou");
  }
}
