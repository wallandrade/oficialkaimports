import { isReshipmentChildOrder } from "./product-sold-qty";

export const SAO_PAULO_TIME_ZONE = "America/Sao_Paulo";
export const FH_IMPORTS_TENANT_ID = "tenant_fh-imports";

export type WeeklyGoalTier = {
  min: number;
  max: number | null;
  rate: number;
};

export const DEFAULT_WEEKLY_GOAL_TIERS: WeeklyGoalTier[] = [
  { min: 0, max: 49999.99, rate: 3 },
  { min: 50000, max: 69999.99, rate: 4 },
  { min: 70000, max: null, rate: 5 },
];

export type WeeklyCommissionOrder = {
  id: string;
  total: number;
  status: string;
  sellerCode?: string | null;
  observation?: string | null;
  parentOrderId?: string | null;
  /** Pedido já está num lote de comissão pago. A taxa gravada não muda. */
  locked?: boolean;
  lockedRate?: number | null;
};

export type WeeklyCommissionLine = {
  id: string;
  total: number;
  rate: number;
  commission: number;
  locked: boolean;
};

export type WeeklyCommissionQuote = {
  paidTotal: number;
  rate: number;
  estimatedCommission: number;
  lines: WeeklyCommissionLine[];
  mutableIds: string[];
};

export type WeekBounds = {
  start: Date;
  end: Date;
  startKey: string;
  endKey: string;
};

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function roundMoney(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function toCents(value: number): number {
  return Math.round((Number(value) || 0) * 100);
}

export function weeklyTierAllowedForTenant(tenantId: string | null | undefined): boolean {
  return String(tenantId || "").trim() !== FH_IMPORTS_TENANT_ID;
}

export function shouldRecalculateWeeklySnapshots(commissionMode: string | null | undefined): boolean {
  return String(commissionMode || "").trim() === "weekly_tier";
}

export function commissionAmountFromRate(total: number, rate: number): number {
  if (!Number.isFinite(total) || !Number.isFinite(rate) || total <= 0 || rate <= 0) return 0;
  return Math.round(total * (rate / 100) * 100) / 100;
}

export function parseWeeklyGoalTiers(raw: unknown): WeeklyGoalTier[] | null {
  let value = raw;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(value) || value.length === 0) return null;
  const tiers: WeeklyGoalTier[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    const min = Number(row.min);
    const rate = Number(row.rate);
    const maxRaw = row.max;
    const max = maxRaw == null || maxRaw === "" ? null : Number(maxRaw);
    if (!Number.isFinite(min) || min < 0) return null;
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) return null;
    if (max != null && (!Number.isFinite(max) || max < min)) return null;
    tiers.push({
      min: roundMoney(min),
      max: max == null ? null : roundMoney(max),
      rate: roundMoney(rate),
    });
  }
  tiers.sort((a, b) => a.min - b.min || a.rate - b.rate);
  return tiers;
}

export function resolveWeeklyGoalTiers(raw: unknown): WeeklyGoalTier[] {
  return parseWeeklyGoalTiers(raw) || DEFAULT_WEEKLY_GOAL_TIERS.map((tier) => ({ ...tier }));
}

export function resolveWeeklyTierRate(paidTotal: number, tiers: WeeklyGoalTier[]): number {
  const sorted = [...tiers].sort((a, b) => a.min - b.min || a.rate - b.rate);
  if (sorted.length === 0) return 0;
  const cents = toCents(paidTotal);
  let matched = sorted[0]?.rate ?? 0;
  for (const tier of sorted) {
    const min = toCents(tier.min);
    const max = tier.max == null ? Number.POSITIVE_INFINITY : toCents(tier.max);
    if (cents >= min && cents <= max) matched = tier.rate;
  }
  return matched;
}

export function isWeeklyEligibleOrder(order: {
  status?: string | null;
  total?: number | string | null;
  sellerCode?: string | null;
  observation?: string | null;
  parentOrderId?: string | null;
}): boolean {
  const status = String(order.status || "").toLowerCase();
  if (status !== "paid" && status !== "completed") return false;
  if (!String(order.sellerCode || "").trim()) return false;
  if (isReshipmentChildOrder(order.observation, order.parentOrderId)) return false;
  const total = Number(order.total || 0);
  return Number.isFinite(total) && total > 0;
}

export function quoteWeeklyCommission(
  orders: WeeklyCommissionOrder[],
  tiers: WeeklyGoalTier[],
): WeeklyCommissionQuote {
  const eligible = orders.filter((order) => isWeeklyEligibleOrder(order));
  const paidTotal = roundMoney(eligible.reduce((sum, order) => sum + Number(order.total || 0), 0));
  const rate = resolveWeeklyTierRate(paidTotal, tiers);
  const lines = eligible.map((order) => {
    const locked = order.locked === true;
    const lineRate = locked ? Number(order.lockedRate || 0) : rate;
    return {
      id: order.id,
      total: roundMoney(Number(order.total || 0)),
      rate: lineRate,
      commission: commissionAmountFromRate(Number(order.total || 0), lineRate),
      locked,
    };
  });
  const estimatedCommission = roundMoney(lines.reduce((sum, line) => sum + line.commission, 0));
  return {
    paidTotal,
    rate,
    estimatedCommission,
    lines,
    mutableIds: lines.filter((line) => !line.locked).map((line) => line.id),
  };
}

export function nextWeeklyTier(
  paidTotal: number,
  tiers: WeeklyGoalTier[],
): { threshold: number; rate: number; remaining: number } | null {
  const cents = toCents(paidTotal);
  const upcoming = [...tiers]
    .filter((tier) => toCents(tier.min) > cents)
    .sort((a, b) => a.min - b.min);
  const next = upcoming[0];
  if (!next) return null;
  return {
    threshold: next.min,
    rate: next.rate,
    remaining: roundMoney(next.min - paidTotal),
  };
}

export function weeklyProgressPercent(paidTotal: number, tiers: WeeklyGoalTier[]): number {
  const cap = Math.max(0, ...tiers.map((tier) => Number(tier.min) || 0));
  if (cap <= 0) return paidTotal > 0 ? 100 : 0;
  return Math.max(0, Math.min(100, (paidTotal / cap) * 100));
}

export function weeklyTierMarkers(tiers: WeeklyGoalTier[]): Array<{ amount: number; rate: number; positionPercent: number }> {
  const cap = Math.max(0, ...tiers.map((tier) => Number(tier.min) || 0));
  return [...tiers]
    .filter((tier) => tier.min > 0)
    .sort((a, b) => a.min - b.min)
    .map((tier) => ({
      amount: tier.min,
      rate: tier.rate,
      positionPercent: cap > 0 ? Math.max(0, Math.min(100, (tier.min / cap) * 100)) : 0,
    }));
}

export function saoPauloDateParts(date: Date): { year: number; month: number; day: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: SAO_PAULO_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(date);
  const read = (type: string) => parts.find((part) => part.type === type)?.value || "";
  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    weekday: WEEKDAY_INDEX[read("weekday")] ?? 0,
  };
}

export function saoPauloDateKey(date: Date): string {
  const parts = saoPauloDateParts(date);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function shiftDateKey(key: string, days: number): string {
  const match = String(key || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return key;
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  const year = utc.getUTCFullYear();
  const month = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const day = String(utc.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function weekdayIndexForDateKey(key: string): number {
  const match = String(key || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return -1;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
}

export function weekBoundsForDateKey(mondayKey: string): WeekBounds | null {
  if (weekdayIndexForDateKey(mondayKey) !== 1) return null;
  const endKey = shiftDateKey(mondayKey, 6);
  const start = new Date(`${mondayKey}T00:00:00.000-03:00`);
  const end = new Date(`${endKey}T23:59:59.999-03:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return { start, end, startKey: mondayKey, endKey };
}

export function weekBoundsForInstant(date: Date): WeekBounds {
  const key = saoPauloDateKey(date);
  const weekday = saoPauloDateParts(date).weekday;
  const daysFromMonday = weekday === 0 ? 6 : weekday - 1;
  const mondayKey = shiftDateKey(key, -daysFromMonday);
  const bounds = weekBoundsForDateKey(mondayKey);
  if (!bounds) {
    const start = new Date(`${key}T00:00:00.000-03:00`);
    const end = new Date(`${key}T23:59:59.999-03:00`);
    return { start, end, startKey: key, endKey: key };
  }
  return bounds;
}

export function previousClosedWeek(now: Date): WeekBounds {
  const current = weekBoundsForInstant(now);
  const previousMonday = shiftDateKey(current.startKey, -7);
  return weekBoundsForDateKey(previousMonday) || current;
}

export function isWeekClosed(now: Date, weekEnd: Date): boolean {
  return now.getTime() > weekEnd.getTime();
}

export function normalizeDateKey(value: string | undefined): string | null {
  const raw = String(value || "").trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? match[0] : null;
}

export function validateWeeklyBatchWindow(input: {
  dateFrom?: string;
  dateTo?: string;
  now: Date;
}): { ok: true; week: WeekBounds } | { ok: false; message: string } {
  const startKey = normalizeDateKey(input.dateFrom);
  const endKey = normalizeDateKey(input.dateTo);
  if (!startKey || !endKey) {
    return { ok: false, message: "Informe a segunda e o domingo da semana que será fechada." };
  }
  const week = weekBoundsForDateKey(startKey);
  if (!week || week.endKey !== endKey) {
    return { ok: false, message: "A meta semanal fecha a semana inteira, de segunda a domingo. Não dá para fechar só alguns dias." };
  }
  if (!isWeekClosed(input.now, week.end)) {
    return { ok: false, message: "Esta semana ainda não terminou. O fechamento só libera depois de domingo, 23:59, no horário de Brasília." };
  }
  return { ok: true, week };
}

export function weeklyBatchCoversFullWeek(requestedIds: string[], eligibleIds: string[]): boolean {
  if (requestedIds.length === 0) return true;
  const requested = new Set(requestedIds);
  if (requested.size !== eligibleIds.length) return false;
  return eligibleIds.every((id) => requested.has(id));
}

export function formatWeekLabel(week: { startKey: string; endKey: string }): string {
  const start = week.startKey.slice(8, 10) + "/" + week.startKey.slice(5, 7);
  const end = week.endKey.slice(8, 10) + "/" + week.endKey.slice(5, 7);
  return `Seg ${start} – Dom ${end}`;
}
