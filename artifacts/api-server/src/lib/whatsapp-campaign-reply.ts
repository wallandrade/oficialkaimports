import crypto from "node:crypto";
import { maskWhatsappPhone } from "./whatsapp-outbound-policy";
import { renderCampaignMessage, type CampaignInstanceKey } from "./whatsapp-campaign-core";
import {
  CAMPAIGN_AUTO_REPLY_STALE_MS,
  CAMPAIGN_REPLY_WINDOW_MS,
  campaignAutoReplyCanReserve,
  campaignAutoReplyDelayMs,
  campaignAutoReplyInstanceId,
  campaignAutoReplyReserved,
  campaignAutoReplySupported,
  campaignPhoneVariants,
  campaignReplySnippet,
  classifyCampaignReply,
  nextCampaignAutoReplyWaitStatus,
  parseCampaignInbound,
  pickCampaignForReply,
  readCampaignInboundPhone,
  type CampaignAutoReplyStatus,
  type CampaignReplyCandidate,
  type CampaignReplyKind,
} from "./whatsapp-campaign-reply-core";
import {
  campaignConnectionRetryAt,
  checkCampaignInstanceConnection,
  type CampaignConnectionCheck,
} from "./whatsapp-campaign-channel";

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
  updateReplyMeta(row: Pick<CampaignReplyRow, "id" | "inboundMessageId" | "replyText" | "replyKind" | "repliedAt">): Promise<void>;
  reserveAutoReply(id: string, status: CampaignAutoReplyStatus, sendAfter: number | null): Promise<boolean>;
  releaseClaimToWait(id: string, status: "skipped_disabled" | "waiting_text"): Promise<void>;
  releaseClaimToPending(id: string, sendAfter: number): Promise<void>;
  listDueAutoReplies(now: number, limit: number): Promise<CampaignReplyRow[]>;
  claimAutoReply(id: string): Promise<CampaignReplyRow | null>;
  markAutoReplySent(id: string, now: number): Promise<void>;
  markAutoReplyFailed(id: string, error: string, now: number): Promise<void>;
  failStaleAutoReplySending(staleBefore: number): Promise<number>;
  listWaitingYesReplies(campaignId: string, sinceMs: number): Promise<CampaignReplyRow[]>;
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

export type CampaignInboundResult = {
  recorded: boolean;
  queued: boolean;
  ignore: string | null;
  yesAutoReply: boolean;
};

function inboundResult(
  recorded: boolean,
  queued: boolean,
  ignore: string | null,
  yesAutoReply = false,
): CampaignInboundResult {
  return { recorded, queued, ignore, yesAutoReply };
}

function yesShouldSuppressSupport(input: {
  kind: CampaignReplyKind;
  autoReplyEnabled: boolean;
  instanceKey: string;
}): boolean {
  return input.kind === "yes" && input.autoReplyEnabled && campaignAutoReplySupported(input.instanceKey);
}

export async function handleCampaignInbound(input: {
  body: unknown;
  store?: CampaignReplyStore;
  now?: number;
  random?: () => number;
  expectedInstanceId?: string | null;
  instanceKey?: CampaignInstanceKey;
}): Promise<CampaignInboundResult> {
  const instanceKey = input.instanceKey || "ka_bot";
  const store = input.store ?? await productionStore();
  const now = input.now ?? Date.now();
  const parsed = parseCampaignInbound(
    input.body,
    input.expectedInstanceId ?? campaignAutoReplyInstanceId(instanceKey),
  );
  if (parsed.ignore) return inboundResult(false, false, parsed.ignore);
  if (parsed.messageId) {
    const seen = await store.findReplyByMessageId(parsed.messageId);
    if (seen) {
      const payload = await store.loadAutoReplyPayload(seen.campaignId, seen.recipientId);
      return inboundResult(true, false, "duplicate", yesShouldSuppressSupport({
        kind: seen.replyKind,
        autoReplyEnabled: Boolean(payload?.enabled),
        instanceKey: payload?.instanceKey || instanceKey,
      }));
    }
  }
  const variants = campaignPhoneVariants(parsed.phone);
  const candidates = await store.findSentCandidates(variants, now - 7 * 24 * 60 * 60 * 1000, instanceKey);
  const picked = pickCampaignForReply(candidates, parsed.phone, now, instanceKey);
  if (!picked) return inboundResult(false, false, "no_campaign");

  const kind = classifyCampaignReply(parsed.text, picked.autoReplyKeywords);
  const snippet = campaignReplySnippet(parsed.text);
  let existing = await store.findReplyByRecipient(picked.campaignId, picked.recipientId);
  const waitStatus = nextCampaignAutoReplyWaitStatus({
    kind,
    autoReplyEnabled: picked.autoReplyEnabled,
    autoReplyMessage: picked.autoReplyMessage,
    instanceKey: picked.instanceKey,
  });
  const delay = waitStatus === "pending" ? campaignAutoReplyDelayMs(input.random) : 0;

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
      autoReplyStatus: waitStatus || "none",
      autoReplyError: null,
      sendAfter: waitStatus === "pending" ? now + delay : null,
      repliedAt: now,
      autoReplyAt: null,
    });
    if (inserted === "inserted") {
      const promoted = kind === "yes"
        ? await promoteWaitingYesIfReady(store, picked.campaignId, picked.recipientId, now, input.random)
        : false;
      return inboundResult(
        true,
        waitStatus === "pending" || promoted,
        null,
        yesShouldSuppressSupport({
          kind,
          autoReplyEnabled: picked.autoReplyEnabled,
          instanceKey: picked.instanceKey,
        }),
      );
    }
    existing = await store.findReplyByRecipient(picked.campaignId, picked.recipientId);
    if (!existing) return inboundResult(true, false, "duplicate");
  }

  const keepYes = existing.replyKind === "yes" || kind === "yes";
  await store.updateReplyMeta({
    id: existing.id,
    inboundMessageId: parsed.messageId || existing.inboundMessageId,
    replyText: existing.replyKind === "yes" && kind === "other" ? existing.replyText : snippet,
    replyKind: keepYes ? "yes" : kind,
    repliedAt: now,
  });
  let queued = false;
  if (keepYes && campaignAutoReplyCanReserve(existing.autoReplyStatus)) {
    const nextWait = nextCampaignAutoReplyWaitStatus({
      kind: "yes",
      autoReplyEnabled: picked.autoReplyEnabled,
      autoReplyMessage: picked.autoReplyMessage,
      instanceKey: picked.instanceKey,
    });
    if (nextWait) {
      queued = await store.reserveAutoReply(
        existing.id,
        nextWait,
        nextWait === "pending" ? now + delay : null,
      );
      queued = queued && nextWait === "pending";
    }
  }
  if (keepYes) {
    const promoted = await promoteWaitingYesIfReady(store, picked.campaignId, picked.recipientId, now, input.random);
    queued = queued || promoted;
  }
  return inboundResult(
    true,
    queued,
    null,
    yesShouldSuppressSupport({
      kind: keepYes ? "yes" : kind,
      autoReplyEnabled: picked.autoReplyEnabled,
      instanceKey: picked.instanceKey,
    }) && kind === "yes",
  );
}

async function promoteWaitingYesIfReady(
  store: CampaignReplyStore,
  campaignId: string,
  recipientId: string,
  now: number,
  random?: () => number,
): Promise<boolean> {
  const payload = await store.loadAutoReplyPayload(campaignId, recipientId);
  if (!payload || !payload.enabled || !payload.message.trim()) return false;
  const row = await store.findReplyByRecipient(campaignId, recipientId);
  if (!row || row.replyKind !== "yes" || !campaignAutoReplyCanReserve(row.autoReplyStatus)) return false;
  return store.reserveAutoReply(row.id, "pending", now + campaignAutoReplyDelayMs(random));
}

export async function processDueCampaignAutoReplies(input: {
  store?: CampaignReplyStore;
  send?: CampaignReplySend;
  now?: number;
  connectionCheck?: CampaignConnectionCheck;
} = {}): Promise<number> {
  const store = input.store ?? await productionStore();
  const send = input.send ?? await productionSend();
  const now = input.now ?? Date.now();
  const connectionCheck = input.connectionCheck
    ?? (input.send
      ? async () => ({ state: "connected" as const })
      : (instance: CampaignInstanceKey) => checkCampaignInstanceConnection(instance));
  await store.failStaleAutoReplySending(now - CAMPAIGN_AUTO_REPLY_STALE_MS);
  const due = await store.listDueAutoReplies(now, 20);
  let sentCount = 0;
  for (const row of due) {
    const claimed = await store.claimAutoReply(row.id);
    if (!claimed) continue;
    const payload = await store.loadAutoReplyPayload(claimed.campaignId, claimed.recipientId);
    if (!payload || !payload.enabled) {
      await store.releaseClaimToWait(claimed.id, "skipped_disabled");
      continue;
    }
    if (!payload.message.trim()) {
      await store.releaseClaimToWait(claimed.id, "waiting_text");
      continue;
    }
    const connection = await connectionCheck(payload.instanceKey);
    if (connection.state !== "connected") {
      await store.releaseClaimToPending(claimed.id, campaignConnectionRetryAt(now));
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
      console.info("[WhatsApp disparo] inbound", {
        outcome: "auto_reply_sent",
        phoneMask: maskWhatsappPhone(payload.phone),
      });
    } else {
      await store.markAutoReplyFailed(claimed.id, outcome.error, now);
    }
  }
  return sentCount;
}

export async function requeueWaitingCampaignAutoReplies(input: {
  campaignId: string;
  enabled: boolean;
  message: string;
  store?: CampaignReplyStore;
  now?: number;
  random?: () => number;
}): Promise<number> {
  if (!input.enabled || !String(input.message || "").trim()) return 0;
  const store = input.store ?? await productionStore();
  const now = input.now ?? Date.now();
  const waiting = await store.listWaitingYesReplies(input.campaignId, now - CAMPAIGN_REPLY_WINDOW_MS);
  let queued = 0;
  for (const row of waiting) {
    if (!campaignAutoReplyCanReserve(row.autoReplyStatus) || campaignAutoReplyReserved(row.autoReplyStatus)) continue;
    const reserved = await store.reserveAutoReply(row.id, "pending", now + campaignAutoReplyDelayMs(input.random));
    if (reserved) queued += 1;
  }
  return queued;
}

export async function runCampaignAutoReplyTick(now = Date.now()): Promise<void> {
  try {
    await processDueCampaignAutoReplies({ now });
  } catch (err) {
    if (missingTable(err)) return;
    throw err;
  }
}

function inboundPhoneMask(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const phone = readCampaignInboundPhone(body as Record<string, unknown>);
  return phone ? maskWhatsappPhone(phone) : undefined;
}

export function logCampaignInboundOutcome(input: {
  ignore: string | null;
  recorded: boolean;
  queued: boolean;
  phoneMask?: string;
}): void {
  console.info("[WhatsApp disparo] inbound", {
    outcome: input.ignore || (input.queued ? "queued" : input.recorded ? "recorded" : "ignored"),
    ignore: input.ignore,
    recorded: input.recorded,
    queued: input.queued,
    phoneMask: input.phoneMask,
  });
}

export async function handleCampaignInboundSafe(body: unknown): Promise<void> {
  try {
    const result = await handleCampaignInbound({ body });
    logCampaignInboundOutcome({
      ...result,
      phoneMask: inboundPhoneMask(body),
    });
  } catch (err) {
    if (missingTable(err)) {
      console.warn("[WhatsApp disparo] inbound", { outcome: "missing_table" });
      return;
    }
    console.warn("[WhatsApp disparo] inbound falhou");
  }
}
