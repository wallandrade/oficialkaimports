import { pool } from "@workspace/db";
import { maskWhatsappPhone } from "./whatsapp-outbound-policy";
import { sendZapiMessage } from "./zapi-send";
import type { CampaignInstanceKey } from "./whatsapp-campaign-core";
import {
  campaignInstanceFromUnknown,
  parseCampaignYesKeywords,
  type CampaignAutoReplyStatus,
  type CampaignReplyCandidate,
} from "./whatsapp-campaign-reply-core";
import type { CampaignReplyRow, CampaignReplyStore } from "./whatsapp-campaign-reply";

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
}

function duplicateKey(err: unknown): boolean {
  return String((err as { code?: string } | null)?.code || "") === "ER_DUP_ENTRY";
}

function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  if (!header || typeof header !== "object") return 0;
  return Number((header as { affectedRows?: unknown }).affectedRows || 0);
}

/** UNIX_TIMESTAMP devolve o instante UTC. Não ler TIMESTAMP como Date: o mysql2
 *  com timezone local e Node em America/Sao_Paulo empurra o valor 3 h à frente. */
export function campaignUnixSecondsToMs(value: unknown): number | null {
  if (value == null || value === "") return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round(seconds * 1000);
}

function asStatus(value: unknown): CampaignAutoReplyStatus {
  const status = String(value || "none");
  if (
    status === "pending"
    || status === "sending"
    || status === "sent"
    || status === "failed"
    || status === "skipped"
    || status === "skipped_disabled"
    || status === "waiting_text"
  ) {
    return status;
  }
  return "none";
}

function mapReply(row: Record<string, unknown>): CampaignReplyRow {
  return {
    id: String(row.id || ""),
    campaignId: String(row.campaign_id || ""),
    recipientId: String(row.recipient_id || ""),
    tenantId: String(row.tenant_id || ""),
    phone: String(row.phone || ""),
    inboundMessageId: row.inbound_message_id == null ? null : String(row.inbound_message_id),
    replyText: String(row.reply_text || ""),
    replyKind: String(row.reply_kind || "") === "yes" ? "yes" : "other",
    autoReplyStatus: asStatus(row.auto_reply_status),
    autoReplyError: row.auto_reply_error == null ? null : String(row.auto_reply_error),
    sendAfter: campaignUnixSecondsToMs(row.send_after_unix),
    repliedAt: campaignUnixSecondsToMs(row.replied_at_unix) || 0,
    autoReplyAt: campaignUnixSecondsToMs(row.auto_reply_at_unix),
  };
}

function mapCandidate(row: Record<string, unknown>): CampaignReplyCandidate {
  return {
    campaignId: String(row.campaign_id || ""),
    recipientId: String(row.recipient_id || ""),
    tenantId: String(row.tenant_id || ""),
    phone: String(row.phone || ""),
    name: row.name == null ? null : String(row.name),
    instanceKey: campaignInstanceFromUnknown(row.instance_key),
    sentAt: campaignUnixSecondsToMs(row.sent_at_unix) || 0,
    autoReplyEnabled: Number(row.auto_reply_enabled || 0) === 1,
    autoReplyMessage: String(row.auto_reply_message || ""),
    autoReplyKeywords: parseCampaignYesKeywords(row.auto_reply_keywords),
  };
}

export const mysqlCampaignReplyStore: CampaignReplyStore = {
  async findSentCandidates(phoneVariants, sinceMs, instanceKey) {
    if (phoneVariants.length === 0) return [];
    const placeholders = phoneVariants.map(() => "?").join(", ");
    const [rows] = await pool.query(
      `SELECT r.id AS recipient_id, r.campaign_id, r.tenant_id, r.phone, r.name,
              UNIX_TIMESTAMP(r.sent_at) AS sent_at_unix,
              c.instance_key, c.auto_reply_enabled, c.auto_reply_message, c.auto_reply_keywords
       FROM whatsapp_campaign_recipients r
       INNER JOIN whatsapp_campaigns c ON c.id = r.campaign_id
       WHERE r.status = 'sent'
         AND r.sent_at IS NOT NULL
         AND r.sent_at >= FROM_UNIXTIME(? / 1000)
         AND r.phone IN (${placeholders})
         AND c.instance_key = ?
       ORDER BY r.sent_at DESC
       LIMIT 20`,
      [sinceMs, ...phoneVariants, instanceKey],
    );
    return asRows(rows).map(mapCandidate);
  },
  async findReplyByMessageId(messageId) {
    if (!messageId) return null;
    const [rows] = await pool.query(
      `SELECT *,
              UNIX_TIMESTAMP(send_after) AS send_after_unix,
              UNIX_TIMESTAMP(replied_at) AS replied_at_unix,
              UNIX_TIMESTAMP(auto_reply_at) AS auto_reply_at_unix
       FROM whatsapp_campaign_replies WHERE inbound_message_id = ? LIMIT 1`,
      [messageId],
    );
    const row = asRows(rows)[0];
    return row ? mapReply(row) : null;
  },
  async findReplyByRecipient(campaignId, recipientId) {
    const [rows] = await pool.query(
      `SELECT *,
              UNIX_TIMESTAMP(send_after) AS send_after_unix,
              UNIX_TIMESTAMP(replied_at) AS replied_at_unix,
              UNIX_TIMESTAMP(auto_reply_at) AS auto_reply_at_unix
       FROM whatsapp_campaign_replies WHERE campaign_id = ? AND recipient_id = ? LIMIT 1`,
      [campaignId, recipientId],
    );
    const row = asRows(rows)[0];
    return row ? mapReply(row) : null;
  },
  async insertReply(row) {
    try {
      await pool.query(
        `INSERT INTO whatsapp_campaign_replies
          (id, campaign_id, recipient_id, tenant_id, phone, inbound_message_id, reply_text, reply_kind,
           auto_reply_status, auto_reply_error, send_after, replied_at, auto_reply_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 IF(? IS NULL, NULL, FROM_UNIXTIME(? / 1000)),
                 FROM_UNIXTIME(? / 1000),
                 IF(? IS NULL, NULL, FROM_UNIXTIME(? / 1000)))`,
        [
          row.id,
          row.campaignId,
          row.recipientId,
          row.tenantId,
          row.phone,
          row.inboundMessageId,
          row.replyText,
          row.replyKind,
          row.autoReplyStatus,
          row.autoReplyError,
          row.sendAfter,
          row.sendAfter,
          row.repliedAt,
          row.autoReplyAt,
          row.autoReplyAt,
        ],
      );
      return "inserted";
    } catch (err) {
      if (duplicateKey(err)) return "duplicate";
      throw err;
    }
  },
  async updateReplyMeta(row) {
    await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET inbound_message_id = COALESCE(?, inbound_message_id),
           reply_text = ?, reply_kind = ?, replied_at = FROM_UNIXTIME(? / 1000),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [row.inboundMessageId, row.replyText, row.replyKind, row.repliedAt, row.id],
    );
  },
  async reserveAutoReply(id, status, sendAfter) {
    const [header] = await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET auto_reply_status = ?,
           send_after = IF(? IS NULL, NULL, FROM_UNIXTIME(? / 1000)),
           auto_reply_error = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?
         AND auto_reply_status IN ('none', 'skipped', 'skipped_disabled', 'waiting_text')`,
      [status, sendAfter, sendAfter, id],
    );
    return affectedRows(header) === 1;
  },
  async releaseClaimToWait(id, status) {
    await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET auto_reply_status = ?, send_after = NULL, auto_reply_error = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND auto_reply_status = 'sending'`,
      [status, id],
    );
  },
  async releaseClaimToPending(id, sendAfter) {
    await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET auto_reply_status = 'pending',
           send_after = FROM_UNIXTIME(? / 1000),
           auto_reply_error = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND auto_reply_status = 'sending'`,
      [sendAfter, id],
    );
  },
  async listWaitingYesReplies(campaignId, sinceMs) {
    const [rows] = await pool.query(
      `SELECT p.*,
              UNIX_TIMESTAMP(p.send_after) AS send_after_unix,
              UNIX_TIMESTAMP(p.replied_at) AS replied_at_unix,
              UNIX_TIMESTAMP(p.auto_reply_at) AS auto_reply_at_unix
       FROM whatsapp_campaign_replies p
       INNER JOIN whatsapp_campaign_recipients r ON r.id = p.recipient_id
       WHERE p.campaign_id = ?
         AND p.reply_kind = 'yes'
         AND p.auto_reply_status IN ('none', 'skipped', 'skipped_disabled', 'waiting_text')
         AND r.status = 'sent'
         AND r.sent_at IS NOT NULL
         AND r.sent_at >= FROM_UNIXTIME(? / 1000)`,
      [campaignId, sinceMs],
    );
    return asRows(rows).map(mapReply);
  },
  async listDueAutoReplies(now, limit) {
    const [rows] = await pool.query(
      `SELECT *,
              UNIX_TIMESTAMP(send_after) AS send_after_unix,
              UNIX_TIMESTAMP(replied_at) AS replied_at_unix,
              UNIX_TIMESTAMP(auto_reply_at) AS auto_reply_at_unix
       FROM whatsapp_campaign_replies
       WHERE auto_reply_status = 'pending'
         AND send_after IS NOT NULL
         AND send_after <= FROM_UNIXTIME(? / 1000)
       ORDER BY send_after ASC
       LIMIT ?`,
      [now, limit],
    );
    return asRows(rows).map(mapReply);
  },
  async claimAutoReply(id) {
    const [header] = await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET auto_reply_status = 'sending', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND auto_reply_status = 'pending'`,
      [id],
    );
    if (affectedRows(header) !== 1) return null;
    const [rows] = await pool.query(
      `SELECT *,
              UNIX_TIMESTAMP(send_after) AS send_after_unix,
              UNIX_TIMESTAMP(replied_at) AS replied_at_unix,
              UNIX_TIMESTAMP(auto_reply_at) AS auto_reply_at_unix
       FROM whatsapp_campaign_replies WHERE id = ? LIMIT 1`,
      [id],
    );
    const row = asRows(rows)[0];
    return row ? mapReply(row) : null;
  },
  async markAutoReplySent(id, now) {
    await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET auto_reply_status = 'sent', auto_reply_error = NULL,
           auto_reply_at = FROM_UNIXTIME(? / 1000), updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND auto_reply_status = 'sending'`,
      [now, id],
    );
  },
  async markAutoReplyFailed(id, error, now) {
    await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET auto_reply_status = 'failed', auto_reply_error = ?,
           auto_reply_at = FROM_UNIXTIME(? / 1000), updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND auto_reply_status = 'sending'`,
      [error.slice(0, 160), now, id],
    );
  },
  async failStaleAutoReplySending(staleBefore) {
    const [result] = await pool.query(
      `UPDATE whatsapp_campaign_replies
       SET auto_reply_status = 'failed', auto_reply_error = 'envio_incerto_apos_reinicio',
           updated_at = CURRENT_TIMESTAMP
       WHERE auto_reply_status = 'sending' AND updated_at <= FROM_UNIXTIME(? / 1000)`,
      [staleBefore],
    );
    return affectedRows(result);
  },
  async loadAutoReplyPayload(campaignId, recipientId) {
    const [rows] = await pool.query(
      `SELECT r.phone, r.name, c.instance_key, c.auto_reply_enabled, c.auto_reply_message
       FROM whatsapp_campaign_recipients r
       INNER JOIN whatsapp_campaigns c ON c.id = r.campaign_id
       WHERE r.id = ? AND r.campaign_id = ?
       LIMIT 1`,
      [recipientId, campaignId],
    );
    const row = asRows(rows)[0];
    if (!row) return null;
    return {
      instanceKey: campaignInstanceFromUnknown(row.instance_key),
      phone: String(row.phone || ""),
      name: row.name == null ? null : String(row.name),
      enabled: Number(row.auto_reply_enabled || 0) === 1,
      message: String(row.auto_reply_message || ""),
    };
  },
};

export async function sendCampaignAutoReply(input: {
  instance: CampaignInstanceKey;
  phone: string;
  message: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const sent = await sendZapiMessage({
    instance: input.instance,
    phone: input.phone,
    kind: "text",
    message: input.message,
    live: true,
  });
  if (sent.ok) return { ok: true };
  console.warn("[WhatsApp disparo] resposta automática falhou", {
    instance: input.instance,
    phoneMask: maskWhatsappPhone(input.phone),
    error: String(sent.error || "request_failed").slice(0, 80),
  });
  return { ok: false, error: sent.error || "request_failed" };
}
