import { mysqlTable, varchar, timestamp, boolean, decimal, json } from "drizzle-orm/mysql-core";

export const sellersTable = mysqlTable("sellers", {
  slug: varchar("slug", { length: 255 }).primaryKey(),
  tenantId: varchar("tenant_id", { length: 255 }),
  whatsapp: varchar("whatsapp", { length: 255 }).notNull().default(""),
  hasCommission: boolean("has_commission").notNull().default(true),
  commissionRate: decimal("commission_rate", { precision: 5, scale: 2 }).notNull().default("5.00"),
  /** flat = taxa fixa atual. weekly_tier = meta semanal opt-in. */
  commissionMode: varchar("commission_mode", { length: 16 }).notNull().default("flat"),
  weeklyGoalTiers: json("weekly_goal_tiers"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type Seller = typeof sellersTable.$inferSelect;
