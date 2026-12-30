import assert from "node:assert/strict";
import test from "node:test";
import mysql from "mysql2/promise";
import { campaignReplyInsideWindow, pickCampaignForReply } from "./whatsapp-campaign-reply-core";

const DISPOSABLE_DB = "ka_campaign_tz";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

function disposableMysqlUrl(raw: string): string | null {
  const value = String(raw || "").trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    const database = decodeURIComponent(url.pathname.replace(/^\//, "")).split("/")[0] || "";
    if (database !== DISPOSABLE_DB) return null;
    if (!LOCAL_HOSTS.has(url.hostname)) return null;
    return value;
  } catch {
    return null;
  }
}

const mysqlUrl = disposableMysqlUrl(process.env.CAMPAIGN_REPLY_MYSQL_URL || "");
const requireMysql = String(process.env.CAMPAIGN_REPLY_MYSQL_REQUIRED || "") === "1";

async function canConnect(url: string): Promise<boolean> {
  try {
    const conn = await mysql.createConnection(url);
    await conn.query("SELECT 1");
    await conn.end();
    return true;
  } catch {
    return false;
  }
}

const mysqlReady = mysqlUrl ? await canConnect(mysqlUrl) : false;

test("MySQL UTC + Node America/Sao_Paulo: Sim casa sem o 9 e a automática sai uma vez", { skip: !mysqlUrl && !requireMysql }, async () => {
  if (!mysqlUrl || !mysqlReady) {
    assert.fail("MySQL descartável ka_campaign_tz indisponível para o teste de fuso");
  }
  assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, "America/Sao_Paulo");

  process.env.DATABASE_URL = mysqlUrl;
  const setup = await mysql.createConnection(mysqlUrl);
  await setup.query("SET time_zone = '+00:00'");
  const [dbRows] = await setup.query("SELECT DATABASE() AS db");
  assert.equal(String((dbRows as Array<{ db: string }>)[0]?.db || ""), DISPOSABLE_DB);
  await setup.query("DROP TABLE IF EXISTS whatsapp_campaign_replies");
  await setup.query("DROP TABLE IF EXISTS whatsapp_campaign_recipients");
  await setup.query("DROP TABLE IF EXISTS whatsapp_campaigns");
  await setup.query(`
    CREATE TABLE whatsapp_campaigns (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      tenant_id VARCHAR(255) NOT NULL,
      name VARCHAR(120) NULL,
      message TEXT NOT NULL,
      instance_key VARCHAR(32) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'scheduled',
      scheduled_at TIMESTAMP NOT NULL,
      auto_reply_enabled TINYINT NOT NULL DEFAULT 0,
      auto_reply_message TEXT NULL,
      auto_reply_keywords TEXT NULL
    )
  `);
  await setup.query(`
    CREATE TABLE whatsapp_campaign_recipients (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      campaign_id VARCHAR(64) NOT NULL,
      tenant_id VARCHAR(255) NOT NULL,
      phone VARCHAR(32) NOT NULL,
      name VARCHAR(120) NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      sent_at TIMESTAMP NULL
    )
  `);
  await setup.query(`
    CREATE TABLE whatsapp_campaign_replies (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      campaign_id VARCHAR(64) NOT NULL,
      recipient_id VARCHAR(64) NOT NULL,
      tenant_id VARCHAR(255) NOT NULL,
      phone VARCHAR(32) NOT NULL,
      inbound_message_id VARCHAR(160) NULL,
      reply_text VARCHAR(280) NOT NULL,
      reply_kind VARCHAR(16) NOT NULL,
      auto_reply_status VARCHAR(24) NOT NULL DEFAULT 'none',
      auto_reply_error VARCHAR(160) NULL,
      send_after TIMESTAMP NULL,
      replied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      auto_reply_at TIMESTAMP NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY whatsapp_campaign_replies_recipient (campaign_id, recipient_id),
      UNIQUE KEY whatsapp_campaign_replies_message (inbound_message_id)
    )
  `);

  const sentAt = Date.now() - 3 * 60 * 1000;
  const replyAt = Date.now();
  await setup.query(
    `INSERT INTO whatsapp_campaigns
      (id, tenant_id, message, instance_key, status, scheduled_at, auto_reply_enabled, auto_reply_message, auto_reply_keywords)
     VALUES ('camp-tz', 'tenant_loja1', 'Oi', 'ka_bot', 'completed', FROM_UNIXTIME(? / 1000), 1, 'Link {nome}', 'sim, s, quero')`,
    [sentAt],
  );
  await setup.query(
    `INSERT INTO whatsapp_campaign_recipients
      (id, campaign_id, tenant_id, phone, name, status, sent_at)
     VALUES ('rec-tz', 'camp-tz', 'tenant_loja1', '552180666452', 'Ana', 'sent', FROM_UNIXTIME(? / 1000))`,
    [sentAt],
  );

  const [rawRows] = await setup.query("SELECT sent_at FROM whatsapp_campaign_recipients WHERE id = 'rec-tz'");
  const rawSent = (rawRows as Array<{ sent_at: Date }>)[0]?.sent_at;
  assert.equal(rawSent instanceof Date, true);
  const skewedSentAt = rawSent.getTime();
  assert.equal(Math.round((skewedSentAt - sentAt) / 3_600_000), 3);
  assert.equal(campaignReplyInsideWindow(skewedSentAt, replyAt), false);
  assert.equal(pickCampaignForReply([{
    campaignId: "camp-tz",
    recipientId: "rec-tz",
    tenantId: "tenant_loja1",
    phone: "552180666452",
    name: "Ana",
    instanceKey: "ka_bot",
    sentAt: skewedSentAt,
    autoReplyEnabled: true,
    autoReplyMessage: "Link {nome}",
    autoReplyKeywords: ["sim"],
  }], "5521980666452", replyAt), null);

  const { mysqlCampaignReplyStore } = await import("./whatsapp-campaign-reply-mysql");
  const { handleCampaignInbound, processDueCampaignAutoReplies } = await import("./whatsapp-campaign-reply");
  const candidates = await mysqlCampaignReplyStore.findSentCandidates(
    ["5521980666452", "552180666452"],
    replyAt - 7 * 24 * 60 * 60 * 1000,
    "ka_bot",
  );
  assert.equal(candidates.length, 1);
  assert.ok(Math.abs((candidates[0]?.sentAt || 0) - sentAt) < 1500);
  assert.equal(campaignReplyInsideWindow(candidates[0]!.sentAt, replyAt), true);

  const inbound = await handleCampaignInbound({
    body: {
      type: "ReceivedCallback",
      fromMe: false,
      isGroup: false,
      phone: "5521980666452",
      chatLid: "81896604192873@lid",
      text: { message: "Sim" },
      messageId: "msg-tz-sim",
      instanceId: "ka-inst",
    },
    store: mysqlCampaignReplyStore,
    now: replyAt,
    random: () => 0,
    expectedInstanceId: "ka-inst",
  });
  assert.equal(inbound.recorded, true);
  assert.equal(inbound.queued, true);
  assert.equal(inbound.ignore, null);

  const queued = await mysqlCampaignReplyStore.findReplyByRecipient("camp-tz", "rec-tz");
  assert.equal(queued?.autoReplyStatus, "pending");
  assert.ok(queued?.sendAfter);
  assert.ok(Math.abs((queued?.sendAfter || 0) - (replyAt + 5_000)) < 1500);

  const sends: Array<{ phone: string; message: string }> = [];
  const tooEarly = await processDueCampaignAutoReplies({
    store: mysqlCampaignReplyStore,
    now: replyAt + 1_000,
    send: async (input) => {
      sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(tooEarly, 0);
  assert.equal(sends.length, 0);

  const sent = await processDueCampaignAutoReplies({
    store: mysqlCampaignReplyStore,
    now: replyAt + 6_000,
    send: async (input) => {
      sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(sent, 1);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.phone, "552180666452");
  assert.equal(sends[0]?.message, "Link Ana");

  const again = await processDueCampaignAutoReplies({
    store: mysqlCampaignReplyStore,
    now: replyAt + 30_000,
    send: async (input) => {
      sends.push({ phone: input.phone, message: input.message });
      return { ok: true };
    },
  });
  assert.equal(again, 0);
  assert.equal(sends.length, 1);

  await setup.query("DROP TABLE IF EXISTS whatsapp_campaign_replies");
  await setup.query("DROP TABLE IF EXISTS whatsapp_campaign_recipients");
  await setup.query("DROP TABLE IF EXISTS whatsapp_campaigns");
  await setup.end();
  const { pool } = await import("@workspace/db");
  await pool.end();
});
