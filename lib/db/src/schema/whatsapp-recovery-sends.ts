import { mysqlTable, varchar, timestamp, primaryKey, index, boolean } from "drizzle-orm/mysql-core";

/** Um envio por loja e telefone: a Ka e cada filial têm a própria lista. */
export const whatsappRecoverySendsTable = mysqlTable("whatsapp_recovery_sends", {
  phone: varchar("phone", { length: 32 }).notNull(),
  tenantId: varchar("tenant_id", { length: 255 }).notNull().default("tenant_loja1"),
  customerName: varchar("customer_name", { length: 255 }),
  lastOrderAt: timestamp("last_order_at"),
  sentAt: timestamp("sent_at").notNull().defaultNow(),
  answer: varchar("answer", { length: 32 }),
  /** Envio de filial feito antes da separação por loja, que saiu pelo WhatsApp da Ka. */
  legacyKaNumber: boolean("legacy_ka_number").notNull().default(false),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.phone] }),
  index("idx_whatsapp_recovery_phone").on(table.phone),
]);

export type WhatsappRecoverySend = typeof whatsappRecoverySendsTable.$inferSelect;
