import crypto from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { pool } from "@workspace/db";
import { sendZapiMessage } from "./zapi-send";
import { checkCampaignInstanceConnection } from "./whatsapp-campaign-channel";
import { maskWhatsappPhone } from "./whatsapp-outbound-policy";
import {
  campaignInstanceKey,
  previewCampaignContacts,
  type CampaignContactInput,
  type CampaignInstanceKey,
      type CampaignPacing,
  
  type CampaignPreview,
  type CampaignStatus,
} from "./whatsapp-campaign-core";
import {
  campaignAutoReplySaveFound,
  campaignAutoReplySupported,
  parseCampaignYesKeywords,
  serializeCampaignYesKeywords,
  type CampaignAutoReplyConfig,
} from "./whatsapp-campaign-reply-core";
import {
  runCampaignTick,
  type CampaignRecord,
  type CampaignRecipient,
  type CampaignSendOutcome,
  type CampaignStore,
} from "./whatsapp-campaign-worker";

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
}

function missingTable(err: unknown): boolean {
  return String((err as { code?: string } | null)?.code || "") === "ER_NO_SUCH_TABLE";
}

function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  if (!header || typeof header !== "object") return 0;
  return Number((header as { affectedRows?: unknown }).affectedRows || 0);
}

function stampMs(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return value.getTime();
  const time = new Date(String(value)).getTime();
  return Number.isNaN(time) ? null : time;
}

function newId(): string {
  return crypto.randomBytes(16).toString("hex");
}

function lockName(campaignId: string): string {
  return `ka_wa_camp_${campaignId}`.slice(0, 64);
}

const heldLocks = new Map<string, PoolConnection>();

function mapCampaign(row: Record<string, unknown>): CampaignRecord {
  return {
    id: String(row.id || ""),
    tenantId: String(row.tenant_id || ""),
    name: row.name == null ? null : String(row.name),
    message: String(row.message || ""),
    instanceKey: campaignInstanceKey(row.instance_key) || "ka_bot",
    status: String(row.status || "scheduled") as CampaignStatus,
    scheduledAt: stampMs(row.scheduled_at) || 0,
    batchSize: Number(row.batch_size || 20),
    batchIntervalMinutes: Number(row.batch_interval_minutes || 60),
    delayMinSeconds: Number(row.delay_min_seconds || 30),
    delayMaxSeconds: Number(row.delay_max_seconds || 90),
    windowStart: String(row.window_start || "08:00"),
    windowEnd: String(row.window_end || "20:00"),
    consecutiveFailureThreshold: Number(row.consecutive_failure_threshold || 5),
    consecutiveFailures: Number(row.consecutive_failures || 0),
    pauseReason: row.pause_reason == null ? null : String(row.pause_reason),
    nextSendAt: stampMs(row.next_send_at),
    batchStartedAt: stampMs(row.batch_started_at),
    batchSentCount: Number(row.batch_sent_count || 0),
  };
}

export const mysqlCampaignStore: CampaignStore = {
  async lockCampaign(id) {
    if (heldLocks.has(id)) return false;
    const conn = await pool.getConnection();
    try {
      const [rows] = await conn.query("SELECT GET_LOCK(?, 0) AS locked", [lockName(id)]);
      const got = asRows(rows)[0];
      if (Number(got?.locked) !== 1) {
        conn.release();
        return false;
      }
      heldLocks.set(id, conn);
      return true;
    } catch (err) {
      conn.release();
      throw err;
    }
  },
  async unlockCampaign(id) {
    const conn = heldLocks.get(id);
    if (!conn) return;
    heldLocks.delete(id);
    try {
      await conn.query("SELECT RELEASE_LOCK(?)", [lockName(id)]);
    } finally {
      conn.release();
    }
  },
  async listRunnable(now) {
    const [rows] = await pool.query(
      `SELECT * FROM whatsapp_campaigns
       WHERE status IN ('scheduled', 'sending')
         AND (next_send_at IS NULL OR next_send_at <= FROM_UNIXTIME(? / 1000) OR scheduled_at <= FROM_UNIXTIME(? / 1000))
       ORDER BY COALESCE(next_send_at, scheduled_at) ASC
       LIMIT 20`,
      [now, now],
    );
    return asRows(rows).map(mapCampaign);
  },
  async getCampaign(id) {
    const [rows] = await pool.query("SELECT * FROM whatsapp_campaigns WHERE id = ? LIMIT 1", [id]);
    const row = asRows(rows)[0];
    return row ? mapCampaign(row) : null;
  },
  async saveCampaign(campaign) {
    await pool.query(
      `UPDATE whatsapp_campaigns
       SET status = ?, consecutive_failures = ?, pause_reason = ?,
           next_send_at = ?, batch_started_at = ?, batch_sent_count = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        campaign.status,
        campaign.consecutiveFailures,
        campaign.pauseReason,
        campaign.nextSendAt == null ? null : new Date(campaign.nextSendAt),
        campaign.batchStartedAt == null ? null : new Date(campaign.batchStartedAt),
        campaign.batchSentCount,
        campaign.id,
      ],
    );
  },
  async failStaleSending(campaignId, staleBefore) {
    const [result] = await pool.query(
      `UPDATE whatsapp_campaign_recipients
       SET status = 'failed', last_error = 'envio_incerto_apos_reinicio', updated_at = CURRENT_TIMESTAMP
       WHERE campaign_id = ? AND status = 'sending' AND updated_at <= FROM_UNIXTIME(? / 1000)`,
      [campaignId, staleBefore],
    );
    return affectedRows(result);
  },
  async claimNextRecipient(campaignId) {
    const [found] = await pool.query(
      `SELECT id FROM whatsapp_campaign_recipients
       WHERE campaign_id = ? AND status = 'pending'
       ORDER BY created_at ASC
       LIMIT 1`,
      [campaignId],
    );
    const id = String(asRows(found)[0]?.id || "");
    if (!id) return null;
    const [header] = await pool.query(
      `UPDATE whatsapp_campaign_recipients
       SET status = 'sending', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'pending'`,
      [id],
    );
    if (affectedRows(header) !== 1) return null;
    const [rows] = await pool.query(
      `SELECT id, campaign_id, phone, name, status, last_error, sent_at
       FROM whatsapp_campaign_recipients WHERE id = ? LIMIT 1`,
      [id],
    );
    const row = asRows(rows)[0];
    if (!row) return null;
    return {
      id: String(row.id || ""),
      campaignId: String(row.campaign_id || ""),
      phone: String(row.phone || ""),
      name: row.name == null ? null : String(row.name),
      status: "sending",
      lastError: row.last_error == null ? null : String(row.last_error),
      sentAt: stampMs(row.sent_at),
    } satisfies CampaignRecipient;
  },
  async markRecipientSent(id, now) {
    await pool.query(
      `UPDATE whatsapp_campaign_recipients
       SET status = 'sent', last_error = NULL, sent_at = FROM_UNIXTIME(? / 1000), updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'sending'`,
      [now, id],
    );
  },
  async markRecipientFailed(id, error, _now) {
    await pool.query(
      `UPDATE whatsapp_campaign_recipients
       SET status = 'failed', last_error = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'sending'`,
      [error.slice(0, 160), id],
    );
  },
  async countOpenRecipients(campaignId) {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS total FROM whatsapp_campaign_recipients
       WHERE campaign_id = ? AND status IN ('pending', 'sending')`,
      [campaignId],
    );
    return Number(asRows(rows)[0]?.total || 0);
  },
  async cancelOpenRecipients(campaignId) {
    await pool.query(
      `UPDATE whatsapp_campaign_recipients
       SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
       WHERE campaign_id = ? AND status IN ('pending', 'sending')`,
      [campaignId],
    );
  },
};

async function sendCampaignMessage(input: {
  instance: CampaignInstanceKey;
  phone: string;
  message: string;
}): Promise<CampaignSendOutcome> {
  const sent = await sendZapiMessage({
    instance: input.instance,
    phone: input.phone,
    kind: "text",
    message: input.message,
    live: true,
  });
  if (sent.ok) return { ok: true };
  console.warn("[WhatsApp disparo] envio falhou", {
    instance: input.instance,
    phoneMask: maskWhatsappPhone(input.phone),
    error: String(sent.error || "request_failed").slice(0, 80),
  });
  return { ok: false, error: sent.error || "request_failed" };
}

export async function runWhatsappCampaignTick(now = Date.now()): Promise<void> {
  try {
    await runCampaignTick(
      mysqlCampaignStore,
      sendCampaignMessage,
      now,
      Math.random,
      (instance) => checkCampaignInstanceConnection(instance),
    );
  } catch (err) {
    if (missingTable(err)) return;
    throw err;
  }
}

export async function sendCampaignTest(input: {
  instance: CampaignInstanceKey;
  phone: string;
  message: string;
}): Promise<CampaignSendOutcome> {
  const connection = await checkCampaignInstanceConnection(input.instance);
  if (connection.state === "disconnected") {
    return { ok: false, error: "whatsapp_desconectado" };
  }
  if (connection.state !== "connected") {
    return { ok: false, error: "status_indisponivel" };
  }
  return sendCampaignMessage(input);
}

export function previewFromInputs(inputs: CampaignContactInput[]): CampaignPreview {
  return previewCampaignContacts(inputs);
}

export async function insertCampaign(input: {
  tenantId: string;
  name: string | null;
  message: string;
  instanceKey: CampaignInstanceKey;
  scheduledAt: Date;
  pacing: {
    batchSize: number;
    batchIntervalMinutes: number;
    delayMinSeconds: number;
    delayMaxSeconds: number;
    windowStart: string;
    windowEnd: string;
    consecutiveFailureThreshold: number;
  };
  createdBy: string | null;
  contacts: Array<{ phone: string; name: string | null }>;
  autoReply?: CampaignAutoReplyConfig;
}): Promise<string> {
  const id = newId();
  const requested = input.autoReply ?? { enabled: false, message: "", keywords: parseCampaignYesKeywords("") };
  const autoReply = campaignAutoReplySupported(input.instanceKey)
    ? requested
    : { ...requested, enabled: false };
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `INSERT INTO whatsapp_campaigns
        (id, tenant_id, name, message, instance_key, status, scheduled_at,
         batch_size, batch_interval_minutes, delay_min_seconds, delay_max_seconds,
         window_start, window_end, consecutive_failure_threshold, consecutive_failures,
         next_send_at, batch_sent_count, created_by,
         auto_reply_enabled, auto_reply_message, auto_reply_keywords)
       VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?)`,
      [
        id,
        input.tenantId,
        input.name,
        input.message,
        input.instanceKey,
        input.scheduledAt,
        input.pacing.batchSize,
        input.pacing.batchIntervalMinutes,
        input.pacing.delayMinSeconds,
        input.pacing.delayMaxSeconds,
        input.pacing.windowStart,
        input.pacing.windowEnd,
        input.pacing.consecutiveFailureThreshold,
        input.scheduledAt,
        input.createdBy,
        autoReply.enabled ? 1 : 0,
        autoReply.message || null,
        serializeCampaignYesKeywords(autoReply.keywords),
      ],
    );
    for (const contact of input.contacts) {
      await conn.query(
        `INSERT INTO whatsapp_campaign_recipients
          (id, campaign_id, tenant_id, phone, name, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`,
        [newId(), id, input.tenantId, contact.phone, contact.name],
      );
    }
    await conn.commit();
    return id;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export type CampaignListItem = {
  id: string;
  name: string | null;
  status: string;
  instanceKey: string;
  scheduledAt: string | null;
  nextSendAt: string | null;
  pauseReason: string | null;
  sent: number;
  failed: number;
  pending: number;
  total: number;
};

export async function listCampaigns(tenantId: string): Promise<CampaignListItem[]> {
  try {
    const [rows] = await pool.query(
      `SELECT c.id, c.name, c.status, c.instance_key, c.scheduled_at, c.next_send_at, c.pause_reason,
              SUM(r.status = 'sent') AS sent,
              SUM(r.status = 'failed') AS failed,
              SUM(r.status IN ('pending', 'sending')) AS pending,
              COUNT(r.id) AS total
       FROM whatsapp_campaigns c
       LEFT JOIN whatsapp_campaign_recipients r ON r.campaign_id = c.id
       WHERE c.tenant_id = ?
       GROUP BY c.id
       ORDER BY c.created_at DESC
       LIMIT 80`,
      [tenantId],
    );
    return asRows(rows).map((row) => ({
      id: String(row.id || ""),
      name: row.name == null ? null : String(row.name),
      status: String(row.status || ""),
      instanceKey: String(row.instance_key || ""),
      scheduledAt: stampMs(row.scheduled_at) == null ? null : new Date(stampMs(row.scheduled_at)!).toISOString(),
      nextSendAt: stampMs(row.next_send_at) == null ? null : new Date(stampMs(row.next_send_at)!).toISOString(),
      pauseReason: row.pause_reason == null ? null : String(row.pause_reason),
      sent: Number(row.sent || 0),
      failed: Number(row.failed || 0),
      pending: Number(row.pending || 0),
      total: Number(row.total || 0),
    }));
  } catch (err) {
    if (missingTable(err)) return [];
    throw err;
  }
}

export async function getCampaignDetail(tenantId: string, id: string): Promise<{
  campaign: CampaignListItem & {
    message: string;
    batchSize: number;
    batchIntervalMinutes: number;
    delayMinSeconds: number;
    delayMaxSeconds: number;
    windowStart: string;
    windowEnd: string;
    consecutiveFailureThreshold: number;
    autoReplyEnabled: boolean;
    autoReplyMessage: string;
    autoReplyKeywords: string;
    repliesYes: number;
    repliesOther: number;
    autoReplySent: number;
    autoReplyFailed: number;
  };
  recipients: Array<{
    id: string;
    phone: string;
    name: string | null;
    status: string;
    lastError: string | null;
    sentAt: string | null;
    replyText: string | null;
    replyKind: string | null;
    autoReplyStatus: string | null;
    autoReplyError: string | null;
  }>;
} | null> {
  try {
    const [rows] = await pool.query(
      "SELECT * FROM whatsapp_campaigns WHERE id = ? AND tenant_id = ? LIMIT 1",
      [id, tenantId],
    );
    const row = asRows(rows)[0];
    if (!row) return null;
    let recipientRows: unknown;
    try {
      const [joined] = await pool.query(
        `SELECT r.id, r.phone, r.name, r.status, r.last_error, r.sent_at,
                p.reply_text, p.reply_kind, p.auto_reply_status, p.auto_reply_error
         FROM whatsapp_campaign_recipients r
         LEFT JOIN whatsapp_campaign_replies p ON p.recipient_id = r.id AND p.campaign_id = r.campaign_id
         WHERE r.campaign_id = ? AND r.tenant_id = ?
         ORDER BY r.created_at ASC
         LIMIT 5000`,
        [id, tenantId],
      );
      recipientRows = joined;
    } catch (err) {
      if (!missingTable(err)) throw err;
      const [plain] = await pool.query(
        `SELECT id, phone, name, status, last_error, sent_at
         FROM whatsapp_campaign_recipients
         WHERE campaign_id = ? AND tenant_id = ?
         ORDER BY created_at ASC
         LIMIT 5000`,
        [id, tenantId],
      );
      recipientRows = plain;
    }
    const recipients = asRows(recipientRows).map((item) => ({
      id: String(item.id || ""),
      phone: String(item.phone || ""),
      name: item.name == null ? null : String(item.name),
      status: String(item.status || ""),
      lastError: item.last_error == null ? null : String(item.last_error),
      sentAt: stampMs(item.sent_at) == null ? null : new Date(stampMs(item.sent_at)!).toISOString(),
      replyText: item.reply_text == null ? null : String(item.reply_text),
      replyKind: item.reply_kind == null ? null : String(item.reply_kind),
      autoReplyStatus: item.auto_reply_status == null ? null : String(item.auto_reply_status),
      autoReplyError: item.auto_reply_error == null ? null : String(item.auto_reply_error),
    }));
    const sent = recipients.filter((item) => item.status === "sent").length;
    const failed = recipients.filter((item) => item.status === "failed").length;
    const pending = recipients.filter((item) => item.status === "pending" || item.status === "sending").length;
    const repliesYes = recipients.filter((item) => item.replyKind === "yes").length;
    const repliesOther = recipients.filter((item) => item.replyKind === "other").length;
    const autoReplySent = recipients.filter((item) => item.autoReplyStatus === "sent").length;
    const autoReplyFailed = recipients.filter((item) => item.autoReplyStatus === "failed").length;
    return {
      campaign: {
        id: String(row.id || ""),
        name: row.name == null ? null : String(row.name),
        status: String(row.status || ""),
        instanceKey: String(row.instance_key || ""),
        scheduledAt: stampMs(row.scheduled_at) == null ? null : new Date(stampMs(row.scheduled_at)!).toISOString(),
        nextSendAt: stampMs(row.next_send_at) == null ? null : new Date(stampMs(row.next_send_at)!).toISOString(),
        pauseReason: row.pause_reason == null ? null : String(row.pause_reason),
        sent,
        failed,
        pending,
        total: recipients.length,
        message: String(row.message || ""),
        batchSize: Number(row.batch_size || 20),
        batchIntervalMinutes: Number(row.batch_interval_minutes || 60),
        delayMinSeconds: Number(row.delay_min_seconds || 30),
        delayMaxSeconds: Number(row.delay_max_seconds || 90),
        windowStart: String(row.window_start || "08:00"),
        windowEnd: String(row.window_end || "20:00"),
        consecutiveFailureThreshold: Number(row.consecutive_failure_threshold || 5),
        autoReplyEnabled: Number(row.auto_reply_enabled || 0) === 1,
        autoReplyMessage: String(row.auto_reply_message || ""),
        autoReplyKeywords: serializeCampaignYesKeywords(parseCampaignYesKeywords(row.auto_reply_keywords)),
        repliesYes,
        repliesOther,
        autoReplySent,
        autoReplyFailed,
      },
      recipients,
    };
  } catch (err) {
    if (missingTable(err)) return null;
    throw err;
  }
}

export async function loadCampaignForTenant(tenantId: string, id: string): Promise<CampaignRecord | null> {
  const campaign = await mysqlCampaignStore.getCampaign(id);
  if (!campaign || campaign.tenantId !== tenantId) return null;
  return campaign;
}

export async function updateCampaignAutoReply(
  tenantId: string,
  id: string,
  autoReply: CampaignAutoReplyConfig,
): Promise<boolean> {
  await pool.query(
    `UPDATE whatsapp_campaigns
     SET auto_reply_enabled = ?, auto_reply_message = ?, auto_reply_keywords = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND tenant_id = ?`,
    [
      autoReply.enabled ? 1 : 0,
      autoReply.message || null,
      serializeCampaignYesKeywords(autoReply.keywords),
      id,
      tenantId,
    ],
  );
  const [rows] = await pool.query(
    "SELECT id FROM whatsapp_campaigns WHERE id = ? AND tenant_id = ? LIMIT 1",
    [id, tenantId],
  );
  return campaignAutoReplySaveFound(asRows(rows)[0]);
}

export async function updateCampaignDetails(
  tenantId: string,
  id: string,
  input: { name: string | null; message: string; pacing: CampaignPacing },
): Promise<boolean> {
  const [header] = await pool.query(
    `UPDATE whatsapp_campaigns
     SET name = ?, message = ?,
         batch_size = ?, batch_interval_minutes = ?, delay_min_seconds = ?, delay_max_seconds = ?,
         window_start = ?, window_end = ?, consecutive_failure_threshold = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND tenant_id = ? AND status IN ('scheduled', 'sending', 'paused')`,
    [
      input.name,
      input.message,
      input.pacing.batchSize,
      input.pacing.batchIntervalMinutes,
      input.pacing.delayMinSeconds,
      input.pacing.delayMaxSeconds,
      input.pacing.windowStart,
      input.pacing.windowEnd,
      input.pacing.consecutiveFailureThreshold,
      id,
      tenantId,
    ],
  );
  return affectedRows(header) > 0;
}


























