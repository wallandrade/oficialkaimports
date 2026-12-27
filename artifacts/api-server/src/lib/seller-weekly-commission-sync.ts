import { and, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import { db, ordersTable, sellerCommissionPaymentsTable, sellersTable } from "@workspace/db";
import { isReshipmentChildOrder } from "./product-sold-qty";
import { orderSaleValue } from "./motoboy-pix-split";
import {
  commissionAmountFromRate,
  formatWeekLabel,
  isWeeklyEligibleOrder,
  previousClosedWeek,
  quoteWeeklyCommission,
  resolveWeeklyGoalTiers,
  roundMoney,
  shouldRecalculateWeeklySnapshots,
  validateWeeklyBatchWindow,
  weekBoundsForInstant,
  weeklyBatchCoversFullWeek,
  weeklyTierAllowedForTenant,
  type WeekBounds,
  type WeeklyCommissionOrder,
  type WeeklyGoalTier,
} from "./seller-weekly-goal";

const DEFAULT_TENANT_ID = "tenant_loja1";

type QueryClient = Pick<typeof db, "select" | "insert" | "update">;

type SellerCommissionSettings = {
  slug: string;
  tenantId: string;
  commissionMode: string;
  tiers: WeeklyGoalTier[];
};

type WeekOrderRow = {
  id: string;
  sellerCode: string | null;
  clientName: string;
  total: string;
  amountDueOnDelivery: string | null;
  status: string;
  paidAt: Date | null;
  observation: string | null;
  parentOrderId: string | null;
  sellerCommissionRateSnapshot: string | null;
  sellerCommissionBatchId: string | null;
  sellerCommissionPaidAt: Date | null;
};

function normalizeSellerCode(value: string | null | undefined): string {
  return String(value || "").trim().toLowerCase();
}

function sameTenant(rowTenant: string | null | undefined, tenantId: string): boolean {
  const row = String(rowTenant || "").trim() || DEFAULT_TENANT_ID;
  const session = String(tenantId || "").trim() || DEFAULT_TENANT_ID;
  return row === session;
}

function ordersTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(ordersTable.tenantId, tenantId), isNull(ordersTable.tenantId), eq(ordersTable.tenantId, ""));
  }
  return eq(ordersTable.tenantId, tenantId);
}

function batchesTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(
      eq(sellerCommissionPaymentsTable.tenantId, tenantId),
      isNull(sellerCommissionPaymentsTable.tenantId),
      eq(sellerCommissionPaymentsTable.tenantId, ""),
    );
  }
  return eq(sellerCommissionPaymentsTable.tenantId, tenantId);
}

function sellersTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(sellersTable.tenantId, tenantId), isNull(sellersTable.tenantId), eq(sellersTable.tenantId, ""));
  }
  return eq(sellersTable.tenantId, tenantId);
}

function parseOrderIds(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((value) => String(value || "").trim()).filter(Boolean);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((value) => String(value || "").trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function createBatchId(): string {
  return `scb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export async function readSellerCommissionSettings(
  tenantId: string,
  sellerCode: string,
  executor: QueryClient = db,
): Promise<SellerCommissionSettings | null> {
  const slug = normalizeSellerCode(sellerCode);
  if (!slug) return null;
  const rows = await executor
    .select({
      slug: sellersTable.slug,
      tenantId: sellersTable.tenantId,
      commissionMode: sellersTable.commissionMode,
      weeklyGoalTiers: sellersTable.weeklyGoalTiers,
    })
    .from(sellersTable)
    .where(and(eq(sellersTable.slug, slug), sellersTenantWhere(tenantId)))
    .limit(1);
  const seller = rows[0];
  if (!seller || !sameTenant(seller.tenantId, tenantId)) return null;
  const tenant = String(seller.tenantId || "").trim() || DEFAULT_TENANT_ID;
  const mode = weeklyTierAllowedForTenant(tenant) && shouldRecalculateWeeklySnapshots(seller.commissionMode)
    ? "weekly_tier"
    : "flat";
  return {
    slug: normalizeSellerCode(seller.slug),
    tenantId: tenant,
    commissionMode: mode,
    tiers: resolveWeeklyGoalTiers(seller.weeklyGoalTiers),
  };
}

async function loadWeekOrders(
  executor: QueryClient,
  tenantId: string,
  sellerCode: string,
  week: WeekBounds,
): Promise<WeekOrderRow[]> {
  return executor
    .select({
      id: ordersTable.id,
      sellerCode: ordersTable.sellerCode,
      clientName: ordersTable.clientName,
      total: ordersTable.total,
      amountDueOnDelivery: ordersTable.amountDueOnDelivery,
      status: ordersTable.status,
      paidAt: ordersTable.paidAt,
      observation: ordersTable.observation,
      parentOrderId: ordersTable.parentOrderId,
      sellerCommissionRateSnapshot: ordersTable.sellerCommissionRateSnapshot,
      sellerCommissionBatchId: ordersTable.sellerCommissionBatchId,
      sellerCommissionPaidAt: ordersTable.sellerCommissionPaidAt,
    })
    .from(ordersTable)
    .where(and(
      ordersTenantWhere(tenantId),
      eq(ordersTable.sellerCode, sellerCode),
      gte(ordersTable.paidAt, week.start),
      lte(ordersTable.paidAt, week.end),
    ));
}

async function loadSellerBatches(executor: QueryClient, tenantId: string, sellerCode: string) {
  return executor
    .select()
    .from(sellerCommissionPaymentsTable)
    .where(and(batchesTenantWhere(tenantId), eq(sellerCommissionPaymentsTable.sellerCode, sellerCode)));
}

function toQuoteOrders(rows: WeekOrderRow[], paidBatchIds: Set<string>): WeeklyCommissionOrder[] {
  return rows.map((row) => {
    const locked = Boolean(row.sellerCommissionPaidAt) || paidBatchIds.has(String(row.sellerCommissionBatchId || ""));
    return {
      id: row.id,
      // Motoboy com Pix só da entrega: comissão sobre o pedido inteiro.
      total: orderSaleValue(row),
      status: row.status,
      sellerCode: row.sellerCode,
      observation: row.observation,
      parentOrderId: row.parentOrderId,
      locked,
      lockedRate: Number(row.sellerCommissionRateSnapshot || 0),
    };
  });
}

export async function recalculateSellerWeek(
  executor: QueryClient,
  input: { tenantId: string; sellerCode: string; anchor: Date },
): Promise<{ rate: number; paidTotal: number; mutableIds: string[] } | null> {
  const tenantId = String(input.tenantId || "").trim() || DEFAULT_TENANT_ID;
  const sellerCode = normalizeSellerCode(input.sellerCode);
  if (!sellerCode || !weeklyTierAllowedForTenant(tenantId)) return null;
  const seller = await readSellerCommissionSettings(tenantId, sellerCode, executor);
  if (!seller || !shouldRecalculateWeeklySnapshots(seller.commissionMode)) return null;

  const week = weekBoundsForInstant(input.anchor);
  const rows = await loadWeekOrders(executor, tenantId, sellerCode, week);
  const batches = await loadSellerBatches(executor, tenantId, sellerCode);
  const paidBatchIds = new Set(batches.filter((batch) => batch.status === "paid").map((batch) => batch.id));
  const quote = quoteWeeklyCommission(toQuoteOrders(rows, paidBatchIds), seller.tiers);
  const rateText = quote.rate.toFixed(2);
  const now = new Date();
  const mutable = new Set(quote.mutableIds);

  for (const row of rows) {
    if (!mutable.has(row.id)) continue;
    if (!isWeeklyEligibleOrder(row)) continue;
    if (String(row.sellerCommissionRateSnapshot ?? "") === rateText) continue;
    await executor
      .update(ordersTable)
      .set({ sellerCommissionRateSnapshot: rateText, updatedAt: now })
      .where(and(
        eq(ordersTable.id, row.id),
        ordersTenantWhere(tenantId),
        isNull(ordersTable.sellerCommissionPaidAt),
      ));
  }

  const openBatch = batches
    .filter((batch) => batch.status === "open" && batch.periodStartDate === week.startKey && batch.periodEndDate === week.endKey)
    .sort((a, b) => {
      const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return bTime - aTime;
    })[0];

  if (openBatch) {
    const mutableRows = rows.filter((row) => mutable.has(row.id));
    const totalAmount = roundMoney(mutableRows.reduce(
      (sum, row) => sum + commissionAmountFromRate(orderSaleValue(row), quote.rate),
      0,
    ));
    const nextIds = mutableRows.map((row) => row.id);
    await executor
      .update(sellerCommissionPaymentsTable)
      .set({
        orderIds: nextIds,
        totalAmount: totalAmount.toFixed(2),
        appliedRate: rateText,
        orderCount: nextIds.length,
        updatedAt: now,
      })
      .where(and(eq(sellerCommissionPaymentsTable.id, openBatch.id), batchesTenantWhere(tenantId)));

    const previousIds = parseOrderIds(openBatch.orderIds);
    const nextIdSet = new Set(nextIds);
    const removed = previousIds.filter((id) => !nextIdSet.has(id));
    if (removed.length > 0) {
      await executor
        .update(ordersTable)
        .set({ sellerCommissionBatchId: null, updatedAt: now })
        .where(and(
          ordersTenantWhere(tenantId),
          inArray(ordersTable.id, removed),
          eq(ordersTable.sellerCommissionBatchId, openBatch.id),
          isNull(ordersTable.sellerCommissionPaidAt),
        ));
    }
    if (nextIds.length > 0) {
      await executor
        .update(ordersTable)
        .set({ sellerCommissionBatchId: openBatch.id, sellerCommissionRateSnapshot: rateText, updatedAt: now })
        .where(and(
          ordersTenantWhere(tenantId),
          inArray(ordersTable.id, nextIds),
          isNull(ordersTable.sellerCommissionPaidAt),
        ));
    }
  }

  return { rate: quote.rate, paidTotal: quote.paidTotal, mutableIds: quote.mutableIds };
}

export async function syncSellerWeeklyCommission(orderId: string): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  try {
    const rows = await db
      .select({
        id: ordersTable.id,
        tenantId: ordersTable.tenantId,
        sellerCode: ordersTable.sellerCode,
        status: ordersTable.status,
        paidAt: ordersTable.paidAt,
        observation: ordersTable.observation,
        parentOrderId: ordersTable.parentOrderId,
      })
      .from(ordersTable)
      .where(eq(ordersTable.id, id))
      .limit(1);
    const order = rows[0];
    if (!order) return;

    const status = String(order.status || "").toLowerCase();
    const isPaid = status === "paid" || status === "completed";
    let paidAt = order.paidAt;
    if (isPaid && !paidAt && !isReshipmentChildOrder(order.observation, order.parentOrderId)) {
      paidAt = new Date();
      await db
        .update(ordersTable)
        .set({ paidAt, updatedAt: new Date() })
        .where(and(eq(ordersTable.id, id), isNull(ordersTable.paidAt)));
    }

    const sellerCode = normalizeSellerCode(order.sellerCode);
    const anchor = paidAt || order.paidAt;
    if (!sellerCode || !anchor) return;
    await recalculateSellerWeek(db, {
      tenantId: String(order.tenantId || "").trim() || DEFAULT_TENANT_ID,
      sellerCode,
      anchor,
    });
  } catch (err) {
    console.error("[SellerWeeklyGoal] sync failed", id, err);
  }
}

export type WeeklyBatchResult =
  | {
      ok: true;
      batch: {
        id: string;
        sellerCode: string;
        orderIds: string[];
        periodStartDate: string;
        periodEndDate: string;
        periodStart: string;
        periodEnd: string;
        totalAmount: number;
        appliedRate: number;
        orderCount: number;
        status: "open";
        orders: Array<{
          id: string;
          clientName: string;
          total: number;
          sellerCommissionRateSnapshot: number;
          commissionAmount: number;
        }>;
      };
    }
  | { ok: false; status: number; error: string; message: string };

export async function createWeeklyTierCommissionBatch(input: {
  tenantId: string;
  sellerCode: string;
  dateFrom?: string;
  dateTo?: string;
  orderIds?: string[];
  now?: Date;
}): Promise<WeeklyBatchResult> {
  const now = input.now || new Date();
  const tenantId = String(input.tenantId || "").trim() || DEFAULT_TENANT_ID;
  const sellerCode = normalizeSellerCode(input.sellerCode);
  if (!weeklyTierAllowedForTenant(tenantId)) {
    return { ok: false, status: 400, error: "WEEKLY_TIER_DISABLED", message: "Esta loja não usa meta semanal." };
  }
  const seller = await readSellerCommissionSettings(tenantId, sellerCode);
  if (!seller || !shouldRecalculateWeeklySnapshots(seller.commissionMode)) {
    return { ok: false, status: 400, error: "NOT_WEEKLY_TIER", message: "Este vendedor não está na meta semanal." };
  }
  const window = validateWeeklyBatchWindow({ dateFrom: input.dateFrom, dateTo: input.dateTo, now });
  if (!window.ok) return { ok: false, status: 400, error: "WEEK_NOT_CLOSABLE", message: window.message };

  const existingOpen = (await loadSellerBatches(db, tenantId, sellerCode))
    .find((batch) => batch.status === "open" && batch.periodStartDate === window.week.startKey && batch.periodEndDate === window.week.endKey);
  if (existingOpen) {
    await recalculateSellerWeek(db, { tenantId, sellerCode, anchor: window.week.start });
    return {
      ok: false,
      status: 409,
      error: "WEEK_ALREADY_OPEN",
      message: "Já existe um lote aberto desta semana. O valor foi recalculado. Marque esse lote como pago para travar a comissão.",
    };
  }

  try {
    return await db.transaction(async (tx) => {
      await recalculateSellerWeek(tx, { tenantId, sellerCode, anchor: window.week.start });
      const batches = await loadSellerBatches(tx, tenantId, sellerCode);
      if (batches.some((batch) => batch.status === "open" && batch.periodStartDate === window.week.startKey && batch.periodEndDate === window.week.endKey)) {
        return {
          ok: false,
          status: 409,
          error: "WEEK_ALREADY_OPEN",
          message: "Já existe um lote aberto desta semana.",
        };
      }
      const rows = await loadWeekOrders(tx, tenantId, sellerCode, window.week);
      const paidBatchIds = new Set(batches.filter((batch) => batch.status === "paid").map((batch) => batch.id));
      const quote = quoteWeeklyCommission(toQuoteOrders(rows, paidBatchIds), seller.tiers);
      const mutableIds = quote.mutableIds;
      const requested = Array.isArray(input.orderIds)
        ? Array.from(new Set(input.orderIds.map((value) => String(value || "").trim()).filter(Boolean)))
        : [];
      if (!weeklyBatchCoversFullWeek(requested, mutableIds)) {
        return {
          ok: false,
          status: 400,
          error: "PARTIAL_WEEK",
          message: "O lote da meta semanal inclui todos os pedidos pagos da semana. Não dá para fechar só uma parte.",
        };
      }
      if (mutableIds.length === 0) {
        return { ok: false, status: 400, error: "NO_ELIGIBLE_ORDERS", message: "Nenhum pedido elegível nesta semana." };
      }

      const lineById = new Map(quote.lines.map((line) => [line.id, line]));
      const chosen = rows.filter((row) => mutableIds.includes(row.id));
      const rateText = quote.rate.toFixed(2);
      const totalAmount = roundMoney(chosen.reduce((sum, row) => sum + (lineById.get(row.id)?.commission || 0), 0));
      const batchId = createBatchId();
      const orderIds = chosen.map((row) => row.id);

      await tx.insert(sellerCommissionPaymentsTable).values({
        id: batchId,
        tenantId,
        sellerCode,
        orderIds,
        periodStartDate: window.week.startKey,
        periodEndDate: window.week.endKey,
        periodStart: window.week.start,
        periodEnd: window.week.end,
        totalAmount: totalAmount.toFixed(2),
        appliedRate: rateText,
        orderCount: orderIds.length,
        status: "open",
        notes: null,
        createdAt: now,
        updatedAt: now,
      });
      await tx
        .update(ordersTable)
        .set({
          sellerCommissionBatchId: batchId,
          sellerCommissionRateSnapshot: rateText,
          updatedAt: now,
        })
        .where(and(
          ordersTenantWhere(tenantId),
          inArray(ordersTable.id, orderIds),
          isNull(ordersTable.sellerCommissionPaidAt),
        ));

      return {
        ok: true as const,
        batch: {
          id: batchId,
          sellerCode,
          orderIds,
          periodStartDate: window.week.startKey,
          periodEndDate: window.week.endKey,
          periodStart: window.week.start.toISOString(),
          periodEnd: window.week.end.toISOString(),
          totalAmount,
          appliedRate: quote.rate,
          orderCount: orderIds.length,
          status: "open" as const,
          orders: chosen.map((row) => {
            const line = lineById.get(row.id);
            return {
              id: row.id,
              clientName: row.clientName,
              total: roundMoney(orderSaleValue(row)),
              sellerCommissionRateSnapshot: quote.rate,
              commissionAmount: line?.commission || 0,
            };
          }),
        },
      };
    });
  } catch (err) {
    console.error("[SellerWeeklyGoal] batch failed", err);
    return { ok: false, status: 500, error: "INTERNAL_ERROR", message: "Erro ao fechar a semana." };
  }
}

export function weeklyTierSummary(now = new Date()) {
  const current = weekBoundsForInstant(now);
  const previous = previousClosedWeek(now);
  return {
    currentWeek: { start: current.startKey, end: current.endKey, label: formatWeekLabel(current) },
    lastClosedWeek: { start: previous.startKey, end: previous.endKey, label: formatWeekLabel(previous) },
  };
}
