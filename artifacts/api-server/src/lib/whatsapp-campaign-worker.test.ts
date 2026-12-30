import assert from "node:assert/strict";
import test from "node:test";
import { parseSaoPauloDateTime } from "./whatsapp-campaign-core";
import {
  cancelCampaign,
  pauseCampaign,
  processCampaign,
  resumeCampaign,
  type CampaignRecord,
  type CampaignRecipient,
  type CampaignSendOutcome,
  type CampaignStore,
} from "./whatsapp-campaign-worker";

function at(local: string): number {
  const date = parseSaoPauloDateTime(local);
  if (!date) throw new Error(local);
  return date.getTime();
}

class MemoryCampaignStore implements CampaignStore {
  campaigns = new Map<string, CampaignRecord>();
  recipients: CampaignRecipient[] = [];
  private locks = new Set<string>();
  sends: string[] = [];

  async lockCampaign(id: string): Promise<boolean> {
    if (this.locks.has(id)) return false;
    this.locks.add(id);
    return true;
  }
  async unlockCampaign(id: string): Promise<void> {
    this.locks.delete(id);
  }
  async listRunnable(): Promise<CampaignRecord[]> {
    return [...this.campaigns.values()].filter((item) => item.status === "scheduled" || item.status === "sending");
  }
  async getCampaign(id: string): Promise<CampaignRecord | null> {
    const row = this.campaigns.get(id);
    return row ? { ...row } : null;
  }
  async saveCampaign(campaign: CampaignRecord): Promise<void> {
    this.campaigns.set(campaign.id, { ...campaign });
  }
  async failStaleSending(campaignId: string, _staleBefore: number): Promise<number> {
    let count = 0;
    for (const row of this.recipients) {
      if (row.campaignId === campaignId && row.status === "sending") {
        row.status = "failed";
        row.lastError = "envio_incerto_apos_reinicio";
        count += 1;
      }
    }
    return count;
  }
  async claimNextRecipient(campaignId: string): Promise<CampaignRecipient | null> {
    const row = this.recipients.find((item) => item.campaignId === campaignId && item.status === "pending");
    if (!row) return null;
    row.status = "sending";
    return { ...row };
  }
  async markRecipientSent(id: string, now: number): Promise<void> {
    const row = this.recipients.find((item) => item.id === id);
    if (!row || row.status !== "sending") return;
    row.status = "sent";
    row.sentAt = now;
    row.lastError = null;
  }
  async markRecipientFailed(id: string, error: string): Promise<void> {
    const row = this.recipients.find((item) => item.id === id);
    if (!row || row.status !== "sending") return;
    row.status = "failed";
    row.lastError = error;
  }
  async countOpenRecipients(campaignId: string): Promise<number> {
    return this.recipients.filter((item) => item.campaignId === campaignId && (item.status === "pending" || item.status === "sending")).length;
  }
  async cancelOpenRecipients(campaignId: string): Promise<void> {
    for (const row of this.recipients) {
      if (row.campaignId === campaignId && (row.status === "pending" || row.status === "sending")) row.status = "cancelled";
    }
  }
}

function seed(store: MemoryCampaignStore, extras: Partial<CampaignRecord> = {}): CampaignRecord {
  const campaign: CampaignRecord = {
    id: "c1",
    tenantId: "tenant_loja1",
    name: "Teste",
    message: "Oi {nome}",
    instanceKey: "ka_bot",
    status: "scheduled",
    scheduledAt: at("2026-12-30T09:00"),
    batchSize: 2,
    batchIntervalMinutes: 60,
    delayMinSeconds: 30,
    delayMaxSeconds: 30,
    windowStart: "08:00",
    windowEnd: "20:00",
    consecutiveFailureThreshold: 2,
    consecutiveFailures: 0,
    pauseReason: null,
    nextSendAt: at("2026-12-30T09:00"),
    batchStartedAt: null,
    batchSentCount: 0,
    ...extras,
  };
  store.campaigns.set(campaign.id, campaign);
  store.recipients.push(
    { id: "r1", campaignId: "c1", phone: "5521980666452", name: "Ka", status: "pending", lastError: null, sentAt: null },
    { id: "r2", campaignId: "c1", phone: "5511988887777", name: "Ana", status: "pending", lastError: null, sentAt: null },
    { id: "r3", campaignId: "c1", phone: "5511977776666", name: null, status: "pending", lastError: null, sentAt: null },
  );
  return campaign;
}

test("fora da janela não envia e marca o próximo horário", async () => {
  const store = new MemoryCampaignStore();
  seed(store, { scheduledAt: at("2026-12-30T21:00"), nextSendAt: at("2026-12-30T21:00") });
  const result = await processCampaign("c1", store, async () => ({ ok: true }), at("2026-12-30T21:05"), () => 0);
  assert.equal(result, "waiting");
  assert.equal(store.recipients.filter((row) => row.status === "sent").length, 0);
  const campaign = await store.getCampaign("c1");
  assert.equal(campaign?.nextSendAt, at("2026-12-31T08:00"));
});

test("pausa, retoma e cancela sem enviar o restante", async () => {
  const store = new MemoryCampaignStore();
  seed(store);
  const send = async (input: { phone: string }): Promise<CampaignSendOutcome> => {
    store.sends.push(input.phone);
    return { ok: true };
  };
  assert.equal(await processCampaign("c1", store, send, at("2026-12-30T09:00"), () => 0), "sent");
  await pauseCampaign(store, "c1", "Pausado pelo admin.");
  assert.equal((await store.getCampaign("c1"))?.status, "paused");
  assert.equal(await processCampaign("c1", store, send, at("2026-12-30T09:01"), () => 0), "idle");
  await resumeCampaign(store, "c1", at("2026-12-30T09:01"));
  assert.equal((await store.getCampaign("c1"))?.status, "sending");
  await cancelCampaign(store, "c1");
  assert.equal((await store.getCampaign("c1"))?.status, "cancelled");
  assert.equal(store.recipients.filter((row) => row.status === "cancelled").length, 2);
  assert.equal(store.sends.length, 1);
});

test("falhas seguidas pausam a campanha com o motivo", async () => {
  const store = new MemoryCampaignStore();
  seed(store, { consecutiveFailureThreshold: 2, delayMinSeconds: 0, delayMaxSeconds: 0 });
  const send = async (): Promise<CampaignSendOutcome> => ({ ok: false, error: "http_500" });
  assert.equal(await processCampaign("c1", store, send, at("2026-12-30T09:00"), () => 0), "failed");
  const second = await processCampaign("c1", store, send, at("2026-12-30T09:01"), () => 0);
  assert.equal(second, "paused");
  const campaign = await store.getCampaign("c1");
  assert.equal(campaign?.status, "paused");
  assert.match(String(campaign?.pauseReason || ""), /falhas seguidas/);
});

test("reinício não reenvia número já marcado nem o que ficou em sending", async () => {
  const store = new MemoryCampaignStore();
  seed(store, { delayMinSeconds: 0, delayMaxSeconds: 0, batchSize: 20 });
  const send = async (input: { phone: string }): Promise<CampaignSendOutcome> => {
    store.sends.push(input.phone);
    return { ok: true };
  };
  assert.equal(await processCampaign("c1", store, send, at("2026-12-30T09:00"), () => 0), "sent");
  store.recipients[1].status = "sending";
  const again = new MemoryCampaignStore();
  again.campaigns = store.campaigns;
  again.recipients = store.recipients;
  again.sends = store.sends;
  const campaign = await again.getCampaign("c1");
  if (campaign) {
    campaign.nextSendAt = at("2026-12-30T09:00");
    await again.saveCampaign(campaign);
  }
  await processCampaign("c1", again, send, at("2026-12-30T09:02"), () => 0);
  assert.equal(store.sends.filter((phone) => phone === "5521980666452").length, 1);
  assert.equal(store.recipients[1].status, "failed");
  assert.equal(store.recipients[1].lastError, "envio_incerto_apos_reinicio");
  assert.equal(store.sends.includes("5511988887777"), false);
});

test("instância desconectada pausa e deixa o destinatário pendente", async () => {
  const store = new MemoryCampaignStore();
  seed(store, { delayMinSeconds: 0, delayMaxSeconds: 0 });
  const send = async (input: { phone: string }): Promise<CampaignSendOutcome> => {
    store.sends.push(input.phone);
    return { ok: true };
  };
  const result = await processCampaign(
    "c1",
    store,
    send,
    at("2026-12-30T09:00"),
    () => 0,
    async () => ({ state: "disconnected" }),
  );
  assert.equal(result, "paused");
  assert.equal(store.sends.length, 0);
  assert.equal(store.recipients.every((row) => row.status === "pending"), true);
  const campaign = await store.getCampaign("c1");
  assert.equal(campaign?.status, "paused");
  assert.match(String(campaign?.pauseReason || ""), /desconectado/);
});

test("falha transitória do status não pausa nem marca enviado", async () => {
  const store = new MemoryCampaignStore();
  seed(store, { delayMinSeconds: 0, delayMaxSeconds: 0 });
  const send = async (input: { phone: string }): Promise<CampaignSendOutcome> => {
    store.sends.push(input.phone);
    return { ok: true };
  };
  const now = at("2026-12-30T09:00");
  const result = await processCampaign(
    "c1",
    store,
    send,
    now,
    () => 0,
    async () => ({ state: "unknown", error: "timeout" }),
  );
  assert.equal(result, "waiting");
  assert.equal(store.sends.length, 0);
  assert.equal(store.recipients.every((row) => row.status === "pending"), true);
  const campaign = await store.getCampaign("c1");
  assert.equal(campaign?.status, "sending");
  assert.equal(campaign?.pauseReason, null);
  assert.equal(campaign?.nextSendAt, now + 15_000);
});

test("lote espera o intervalo antes da próxima leva", async () => {
  const store = new MemoryCampaignStore();
  seed(store, { batchSize: 1, batchIntervalMinutes: 60, delayMinSeconds: 0, delayMaxSeconds: 0 });
  const send = async (input: { phone: string }): Promise<CampaignSendOutcome> => {
    store.sends.push(input.phone);
    return { ok: true };
  };
  assert.equal(await processCampaign("c1", store, send, at("2026-12-30T09:00"), () => 0), "sent");
  const waiting = await processCampaign("c1", store, send, at("2026-12-30T09:10"), () => 0);
  assert.equal(waiting, "waiting");
  assert.equal(store.sends.length, 1);
  const later = await processCampaign("c1", store, send, at("2026-12-30T10:00"), () => 0);
  assert.equal(later, "sent");
  assert.equal(store.sends.length, 2);
});
