import {
  CAMPAIGN_STALE_SENDING_MS,
  canCancelCampaign,
  canPauseCampaign,
  canResumeCampaign,
  isInsideSendWindow,
  nextWindowOpen,
  randomDelayMs,
  renderCampaignMessage,
  type CampaignInstanceKey,
  type CampaignRecipientStatus,
  type CampaignStatus,
} from "./whatsapp-campaign-core";
import {
  campaignConnectionRetryAt,
  campaignDisconnectedPauseReason,
  type CampaignConnectionCheck,
} from "./whatsapp-campaign-channel";

export type CampaignRecord = {
  id: string;
  tenantId: string;
  name: string | null;
  message: string;
  instanceKey: CampaignInstanceKey;
  status: CampaignStatus;
  scheduledAt: number;
  batchSize: number;
  batchIntervalMinutes: number;
  delayMinSeconds: number;
  delayMaxSeconds: number;
  windowStart: string;
  windowEnd: string;
  consecutiveFailureThreshold: number;
  consecutiveFailures: number;
  pauseReason: string | null;
  nextSendAt: number | null;
  batchStartedAt: number | null;
  batchSentCount: number;
};

export type CampaignRecipient = {
  id: string;
  campaignId: string;
  phone: string;
  name: string | null;
  status: CampaignRecipientStatus;
  lastError: string | null;
  sentAt: number | null;
};

export type CampaignSendOutcome = { ok: true } | { ok: false; error: string };

export interface CampaignStore {
  lockCampaign(id: string): Promise<boolean>;
  unlockCampaign(id: string): Promise<void>;
  listRunnable(now: number): Promise<CampaignRecord[]>;
  getCampaign(id: string): Promise<CampaignRecord | null>;
  saveCampaign(campaign: CampaignRecord): Promise<void>;
  failStaleSending(campaignId: string, staleBefore: number): Promise<number>;
  claimNextRecipient(campaignId: string): Promise<CampaignRecipient | null>;
  markRecipientSent(id: string, now: number): Promise<void>;
  markRecipientFailed(id: string, error: string, now: number): Promise<void>;
  countOpenRecipients(campaignId: string): Promise<number>;
  cancelOpenRecipients(campaignId: string): Promise<void>;
}

export type CampaignTickResult =
  | "locked"
  | "idle"
  | "waiting"
  | "sent"
  | "failed"
  | "paused"
  | "completed"
  | "cancelled";

function clipError(error: string): string {
  return String(error || "falha").slice(0, 160);
}

export async function pauseCampaign(store: CampaignStore, id: string, reason: string | null): Promise<CampaignRecord | null> {
  const campaign = await store.getCampaign(id);
  if (!campaign || !canPauseCampaign(campaign.status)) return campaign;
  campaign.status = "paused";
  campaign.pauseReason = reason;
  await store.saveCampaign(campaign);
  return campaign;
}

export async function resumeCampaign(store: CampaignStore, id: string, now: number): Promise<CampaignRecord | null> {
  const campaign = await store.getCampaign(id);
  if (!campaign || !canResumeCampaign(campaign.status)) return campaign;
  campaign.status = campaign.scheduledAt > now ? "scheduled" : "sending";
  campaign.pauseReason = null;
  campaign.consecutiveFailures = 0;
  if (campaign.nextSendAt == null || campaign.nextSendAt < now) campaign.nextSendAt = now;
  await store.saveCampaign(campaign);
  return campaign;
}

export async function cancelCampaign(store: CampaignStore, id: string): Promise<CampaignRecord | null> {
  const campaign = await store.getCampaign(id);
  if (!campaign || !canCancelCampaign(campaign.status)) return campaign;
  campaign.status = "cancelled";
  campaign.pauseReason = null;
  campaign.nextSendAt = null;
  await store.saveCampaign(campaign);
  await store.cancelOpenRecipients(id);
  return campaign;
}

async function finishIfDone(store: CampaignStore, campaign: CampaignRecord): Promise<boolean> {
  const open = await store.countOpenRecipients(campaign.id);
  if (open > 0) return false;
  campaign.status = "completed";
  campaign.nextSendAt = null;
  campaign.pauseReason = null;
  await store.saveCampaign(campaign);
  return true;
}

export async function processCampaign(
  campaignId: string,
  store: CampaignStore,
  send: (input: { instance: CampaignInstanceKey; phone: string; message: string }) => Promise<CampaignSendOutcome>,
  now: number,
  random: () => number = Math.random,
  connectionCheck?: CampaignConnectionCheck,
): Promise<CampaignTickResult> {
  const locked = await store.lockCampaign(campaignId);
  if (!locked) return "locked";
  try {
    const campaign = await store.getCampaign(campaignId);
    if (!campaign) return "idle";
    if (campaign.status === "cancelled") return "cancelled";
    if (campaign.status === "paused" || campaign.status === "completed") return "idle";

    await store.failStaleSending(campaign.id, now - CAMPAIGN_STALE_SENDING_MS);

    if (campaign.status === "scheduled") {
      if (campaign.scheduledAt > now) {
        campaign.nextSendAt = campaign.scheduledAt;
        await store.saveCampaign(campaign);
        return "waiting";
      }
      campaign.status = "sending";
    }

    if (await finishIfDone(store, campaign)) return "completed";

    if (!isInsideSendWindow(new Date(now), campaign.windowStart, campaign.windowEnd)) {
      campaign.nextSendAt = nextWindowOpen(new Date(now), campaign.windowStart, campaign.windowEnd).getTime();
      await store.saveCampaign(campaign);
      return "waiting";
    }

    const intervalMs = campaign.batchIntervalMinutes * 60 * 1000;
    if (campaign.batchStartedAt != null && campaign.batchSentCount >= campaign.batchSize) {
      const batchReadyAt = campaign.batchStartedAt + intervalMs;
      if (now < batchReadyAt) {
        campaign.nextSendAt = Math.max(batchReadyAt, nextWindowOpen(new Date(batchReadyAt), campaign.windowStart, campaign.windowEnd).getTime());
        if (!isInsideSendWindow(new Date(campaign.nextSendAt), campaign.windowStart, campaign.windowEnd)) {
          campaign.nextSendAt = nextWindowOpen(new Date(campaign.nextSendAt), campaign.windowStart, campaign.windowEnd).getTime();
        }
        await store.saveCampaign(campaign);
        return "waiting";
      }
      campaign.batchStartedAt = now;
      campaign.batchSentCount = 0;
    }

    if (campaign.nextSendAt != null && campaign.nextSendAt > now) {
      await store.saveCampaign(campaign);
      return "waiting";
    }

    if (campaign.batchStartedAt == null || now >= campaign.batchStartedAt + intervalMs) {
      campaign.batchStartedAt = now;
      campaign.batchSentCount = 0;
    }

    if (connectionCheck) {
      const connection = await connectionCheck(campaign.instanceKey);
      if (connection.state === "disconnected") {
        campaign.status = "paused";
        campaign.pauseReason = campaignDisconnectedPauseReason();
        await store.saveCampaign(campaign);
        return "paused";
      }
      if (connection.state !== "connected") {
        campaign.nextSendAt = campaignConnectionRetryAt(now);
        await store.saveCampaign(campaign);
        return "waiting";
      }
    }

    const recipient = await store.claimNextRecipient(campaign.id);
    if (!recipient) {
      if (await finishIfDone(store, campaign)) return "completed";
      await store.saveCampaign(campaign);
      return "idle";
    }

    const message = renderCampaignMessage(campaign.message, recipient.name);
    let outcome: CampaignSendOutcome;
    try {
      outcome = await send({ instance: campaign.instanceKey, phone: recipient.phone, message });
    } catch {
      outcome = { ok: false, error: "request_failed" };
    }

    if (outcome.ok) {
      await store.markRecipientSent(recipient.id, now);
      campaign.consecutiveFailures = 0;
      campaign.batchSentCount += 1;
      const delay = randomDelayMs(campaign.delayMinSeconds, campaign.delayMaxSeconds, random);
      campaign.nextSendAt = now + delay;
      if (campaign.batchSentCount >= campaign.batchSize && campaign.batchStartedAt != null) {
        campaign.nextSendAt = Math.max(campaign.nextSendAt, campaign.batchStartedAt + intervalMs);
      }
      if (!isInsideSendWindow(new Date(campaign.nextSendAt), campaign.windowStart, campaign.windowEnd)) {
        campaign.nextSendAt = nextWindowOpen(new Date(campaign.nextSendAt), campaign.windowStart, campaign.windowEnd).getTime();
      }
      if (await finishIfDone(store, campaign)) return "sent";
      await store.saveCampaign(campaign);
      return "sent";
    }

    await store.markRecipientFailed(recipient.id, clipError(outcome.error), now);
    campaign.consecutiveFailures += 1;
    campaign.nextSendAt = now + randomDelayMs(campaign.delayMinSeconds, campaign.delayMaxSeconds, random);
    if (campaign.consecutiveFailures >= campaign.consecutiveFailureThreshold) {
      campaign.status = "paused";
      campaign.pauseReason = `Pausado automaticamente após ${campaign.consecutiveFailures} falhas seguidas. Último erro: ${clipError(outcome.error)}`;
      await store.saveCampaign(campaign);
      return "paused";
    }
    if (await finishIfDone(store, campaign)) return "failed";
    await store.saveCampaign(campaign);
    return "failed";
  } finally {
    await store.unlockCampaign(campaignId);
  }
}

export async function runCampaignTick(
  store: CampaignStore,
  send: (input: { instance: CampaignInstanceKey; phone: string; message: string }) => Promise<CampaignSendOutcome>,
  now: number,
  random: () => number = Math.random,
  connectionCheck?: CampaignConnectionCheck,
): Promise<void> {
  const campaigns = await store.listRunnable(now);
  const busyInstances = new Set<string>();
  for (const campaign of campaigns) {
    if (busyInstances.has(campaign.instanceKey)) continue;
    const result = await processCampaign(campaign.id, store, send, now, random, connectionCheck);
    if (result === "sent" || result === "failed" || result === "paused") {
      busyInstances.add(campaign.instanceKey);
    }
  }
}
