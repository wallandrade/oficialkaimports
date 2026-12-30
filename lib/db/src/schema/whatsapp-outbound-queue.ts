import { index, int, mysqlTable, text, timestamp, uniqueIndex, varchar } from "drizzle-orm/mysql-core";

/** Fila de WhatsApp do cliente. Não guarda token, URL com segredo nem Client-Token. */
export const whatsappOutboundQueueTable = mysqlTable("whatsapp_outbound_queue", {
  id: varchar("id", { length: 64 }).primaryKey(),
  instanceKey: varchar("instance_key", { length: 32 }).notNull(),
  tenantId: varchar("tenant_id", { length: 255 }),
  phone: varchar("phone", { length: 32 }).notNull(),
  origin: varchar("origin", { length: 40 }).notNull(),
  kind: varchar("kind", { length: 16 }).notNull(),
  message: text("message"),
  caption: text("caption"),
  image: varchar("image", { length: 1000 }),
  optionList: text("option_list"),
  status: varchar("status", { length: 16 }).notNull().default("pending"),
  attempts: int("attempts").notNull().default(0),
  lastError: varchar("last_error", { length: 120 }),
  nextAttemptAt: timestamp("next_attempt_at"),
  sentAt: timestamp("sent_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  pick: index("whatsapp_outbound_queue_pick").on(table.instanceKey, table.status, table.nextAttemptAt, table.createdAt),
  sent: index("whatsapp_outbound_queue_sent").on(table.instanceKey, table.sentAt),
}));

export type WhatsappOutboundQueueRow = typeof whatsappOutboundQueueTable.$inferSelect;

/** Disparo agendado de WhatsApp. Não guarda token nem URL da Z-API. */
export const whatsappCampaignsTable = mysqlTable("whatsapp_campaigns", {
  id: varchar("id", { length: 64 }).primaryKey(),
  tenantId: varchar("tenant_id", { length: 255 }).notNull(),
  name: varchar("name", { length: 120 }),
  message: text("message").notNull(),
  instanceKey: varchar("instance_key", { length: 32 }).notNull(),
  status: varchar("status", { length: 16 }).notNull().default("scheduled"),
  scheduledAt: timestamp("scheduled_at").notNull(),
  batchSize: int("batch_size").notNull().default(20),
  batchIntervalMinutes: int("batch_interval_minutes").notNull().default(60),
  delayMinSeconds: int("delay_min_seconds").notNull().default(30),
  delayMaxSeconds: int("delay_max_seconds").notNull().default(90),
  windowStart: varchar("window_start", { length: 5 }).notNull().default("08:00"),
  windowEnd: varchar("window_end", { length: 5 }).notNull().default("20:00"),
  consecutiveFailureThreshold: int("consecutive_failure_threshold").notNull().default(5),
  consecutiveFailures: int("consecutive_failures").notNull().default(0),
  pauseReason: varchar("pause_reason", { length: 240 }),
  nextSendAt: timestamp("next_send_at"),
  batchStartedAt: timestamp("batch_started_at"),
  batchSentCount: int("batch_sent_count").notNull().default(0),
  createdBy: varchar("created_by", { length: 120 }),
  autoReplyEnabled: int("auto_reply_enabled").notNull().default(0),
  autoReplyMessage: text("auto_reply_message"),
  autoReplyKeywords: text("auto_reply_keywords"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  tenantStatus: index("whatsapp_campaigns_tenant_status").on(table.tenantId, table.status, table.nextSendAt),
}));

export const whatsappCampaignRecipientsTable = mysqlTable("whatsapp_campaign_recipients", {
  id: varchar("id", { length: 64 }).primaryKey(),
  campaignId: varchar("campaign_id", { length: 64 }).notNull(),
  tenantId: varchar("tenant_id", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 32 }).notNull(),
  name: varchar("name", { length: 120 }),
  status: varchar("status", { length: 16 }).notNull().default("pending"),
  lastError: varchar("last_error", { length: 160 }),
  sentAt: timestamp("sent_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  campaignPhone: uniqueIndex("whatsapp_campaign_recipients_phone").on(table.campaignId, table.phone),
  pick: index("whatsapp_campaign_recipients_pick").on(table.campaignId, table.status, table.createdAt),
}));

/** Uma resposta por contato em cada disparo. Não guarda token. */
export const whatsappCampaignRepliesTable = mysqlTable("whatsapp_campaign_replies", {
  id: varchar("id", { length: 64 }).primaryKey(),
  campaignId: varchar("campaign_id", { length: 64 }).notNull(),
  recipientId: varchar("recipient_id", { length: 64 }).notNull(),
  tenantId: varchar("tenant_id", { length: 255 }).notNull(),
  phone: varchar("phone", { length: 32 }).notNull(),
  inboundMessageId: varchar("inbound_message_id", { length: 160 }),
  replyText: varchar("reply_text", { length: 280 }).notNull(),
  replyKind: varchar("reply_kind", { length: 16 }).notNull(),
  autoReplyStatus: varchar("auto_reply_status", { length: 16 }).notNull().default("none"),
  autoReplyError: varchar("auto_reply_error", { length: 160 }),
  sendAfter: timestamp("send_after"),
  repliedAt: timestamp("replied_at").notNull().defaultNow(),
  autoReplyAt: timestamp("auto_reply_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  campaignRecipient: uniqueIndex("whatsapp_campaign_replies_recipient").on(table.campaignId, table.recipientId),
  inboundMessage: uniqueIndex("whatsapp_campaign_replies_message").on(table.inboundMessageId),
  due: index("whatsapp_campaign_replies_due").on(table.autoReplyStatus, table.sendAfter),
  campaignKind: index("whatsapp_campaign_replies_kind").on(table.campaignId, table.replyKind, table.autoReplyStatus),
}));

export type WhatsappCampaignRow = typeof whatsappCampaignsTable.$inferSelect;
export type WhatsappCampaignRecipientRow = typeof whatsappCampaignRecipientsTable.$inferSelect;
export type WhatsappCampaignReplyRow = typeof whatsappCampaignRepliesTable.$inferSelect;
