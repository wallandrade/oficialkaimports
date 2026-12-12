import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_WEEKLY_GOAL_TIERS,
  commissionAmountFromRate,
  formatWeekLabel,
  isWeekClosed,
  nextWeeklyTier,
  previousClosedWeek,
  quoteWeeklyCommission,
  resolveWeeklyTierRate,
  shouldRecalculateWeeklySnapshots,
  validateWeeklyBatchWindow,
  weekBoundsForInstant,
  weeklyBatchCoversFullWeek,
  weeklyProgressPercent,
  weeklyTierAllowedForTenant,
} from "./seller-weekly-goal";

const tiers = DEFAULT_WEEKLY_GOAL_TIERS;

test("faixas padrão: 3% até 49.999,99, 4% até 69.999,99 e 5% a partir de 70 mil", () => {
  assert.equal(resolveWeeklyTierRate(0, tiers), 3);
  assert.equal(resolveWeeklyTierRate(49999.99, tiers), 3);
  assert.equal(resolveWeeklyTierRate(50000, tiers), 4);
  assert.equal(resolveWeeklyTierRate(69999.99, tiers), 4);
  assert.equal(resolveWeeklyTierRate(70000, tiers), 5);
  assert.equal(resolveWeeklyTierRate(120000.5, tiers), 5);
});

test("semana de São Paulo vai de segunda 00:00 a domingo 23:59:59.999", () => {
  const saturday = weekBoundsForInstant(new Date("2026-12-12T15:00:00-03:00"));
  assert.equal(saturday.startKey, "2026-12-07");
  assert.equal(saturday.endKey, "2026-12-13");
  assert.equal(saturday.start.toISOString(), "2026-12-07T03:00:00.000Z");
  assert.equal(saturday.end.toISOString(), "2026-12-14T02:59:59.999Z");

  const lastSundayTick = weekBoundsForInstant(new Date("2026-12-14T02:59:59.999Z"));
  assert.equal(lastSundayTick.startKey, "2026-12-07");

  const mondayMidnight = weekBoundsForInstant(new Date("2026-12-14T03:00:00.000Z"));
  assert.equal(mondayMidnight.startKey, "2026-12-14");
  assert.equal(mondayMidnight.endKey, "2026-12-20");
  assert.equal(formatWeekLabel(mondayMidnight), "Seg 14/12 – Dom 20/12");
});

test("semana só fecha depois de domingo 23:59:59 no horário de Brasília", () => {
  const week = weekBoundsForInstant(new Date("2026-12-12T12:00:00-03:00"));
  const sundayNight = new Date("2026-12-14T02:59:59.999Z");
  const monday = new Date("2026-12-14T03:00:00.000Z");
  assert.equal(isWeekClosed(sundayNight, week.end), false);
  assert.equal(isWeekClosed(monday, week.end), true);

  const open = validateWeeklyBatchWindow({ dateFrom: "2026-12-07", dateTo: "2026-12-13", now: sundayNight });
  assert.equal(open.ok, false);
  if (!open.ok) assert.match(open.message, /ainda não terminou/);

  const closed = validateWeeklyBatchWindow({ dateFrom: "2026-12-07", dateTo: "2026-12-13", now: monday });
  assert.equal(closed.ok, true);

  const partial = validateWeeklyBatchWindow({ dateFrom: "2026-12-07", dateTo: "2026-12-10", now: monday });
  assert.equal(partial.ok, false);
  if (!partial.ok) assert.match(partial.message, /semana inteira/);

  const notMonday = validateWeeklyBatchWindow({ dateFrom: "2026-12-08", dateTo: "2026-12-14", now: monday });
  assert.equal(notMonday.ok, false);
});

test("semana anterior encerrada é a segunda–domingo de antes", () => {
  const previous = previousClosedWeek(new Date("2026-12-14T03:00:00.000Z"));
  assert.equal(previous.startKey, "2026-12-07");
  assert.equal(previous.endKey, "2026-12-13");
});

test("cruzar a faixa no meio da semana aplica a taxa nova em todos os pedidos ainda abertos", () => {
  const early = quoteWeeklyCommission([
    { id: "a", total: 20000, status: "paid", sellerCode: "beatriz" },
    { id: "b", total: 20000, status: "paid", sellerCode: "beatriz" },
  ], tiers);
  assert.equal(early.paidTotal, 40000);
  assert.equal(early.rate, 3);
  assert.equal(early.lines.every((line) => line.rate === 3), true);
  assert.equal(early.estimatedCommission, commissionAmountFromRate(20000, 3) * 2);

  const crossed = quoteWeeklyCommission([
    { id: "a", total: 20000, status: "paid", sellerCode: "beatriz" },
    { id: "b", total: 20000, status: "paid", sellerCode: "beatriz" },
    { id: "c", total: 15000, status: "paid", sellerCode: "beatriz" },
  ], tiers);
  assert.equal(crossed.paidTotal, 55000);
  assert.equal(crossed.rate, 4);
  assert.deepEqual(crossed.mutableIds, ["a", "b", "c"]);
  assert.equal(crossed.lines.every((line) => line.rate === 4 && !line.locked), true);
  assert.equal(crossed.estimatedCommission, 800 + 800 + 600);

  const top = quoteWeeklyCommission([
    { id: "a", total: 40000, status: "paid", sellerCode: "beatriz" },
    { id: "b", total: 30000, status: "completed", sellerCode: "beatriz" },
  ], tiers);
  assert.equal(top.rate, 5);
  assert.equal(top.estimatedCommission, 2000 + 1500);
  assert.equal(nextWeeklyTier(top.paidTotal, tiers), null);
  assert.equal(weeklyProgressPercent(top.paidTotal, tiers), 100);
});

test("lote pago não muda a taxa; pedido cancelado e filho de reenvio ficam de fora da soma", () => {
  const quote = quoteWeeklyCommission([
    { id: "locked", total: 60000, status: "paid", sellerCode: "beatriz", locked: true, lockedRate: 3 },
    { id: "open", total: 20000, status: "paid", sellerCode: "beatriz" },
    { id: "cancelled", total: 30000, status: "cancelled", sellerCode: "beatriz" },
    { id: "child", total: 90000, status: "paid", sellerCode: "beatriz", parentOrderId: "parent" },
    { id: "pending", total: 80000, status: "pending", sellerCode: "beatriz" },
  ], tiers);
  assert.equal(quote.paidTotal, 80000);
  assert.equal(quote.rate, 5);
  assert.deepEqual(quote.mutableIds, ["open"]);
  const locked = quote.lines.find((line) => line.id === "locked");
  const open = quote.lines.find((line) => line.id === "open");
  assert.equal(locked?.rate, 3);
  assert.equal(locked?.commission, 1800);
  assert.equal(open?.rate, 5);
  assert.equal(open?.commission, 1000);
  assert.equal(quote.estimatedCommission, 2800);
});

test("fechamento semanal exige a semana inteira e vendedor flat não entra na regra", () => {
  assert.equal(weeklyBatchCoversFullWeek([], ["a", "b"]), true);
  assert.equal(weeklyBatchCoversFullWeek(["b", "a"], ["a", "b"]), true);
  assert.equal(weeklyBatchCoversFullWeek(["a"], ["a", "b"]), false);
  assert.equal(shouldRecalculateWeeklySnapshots("flat"), false);
  assert.equal(shouldRecalculateWeeklySnapshots("weekly_tier"), true);
  assert.equal(shouldRecalculateWeeklySnapshots(null), false);
  assert.equal(weeklyTierAllowedForTenant("tenant_fh-imports"), false);
  assert.equal(weeklyTierAllowedForTenant("tenant_loja1"), true);
});

test("comissão por pedido usa o mesmo arredondamento de centavos do lote", () => {
  assert.equal(commissionAmountFromRate(100.33, 3), 3.01);
  assert.equal(commissionAmountFromRate(0, 5), 0);
  assert.equal(commissionAmountFromRate(10, 0), 0);
  const quote = quoteWeeklyCommission([
    { id: "a", total: 100.33, status: "paid", sellerCode: "beatriz" },
    { id: "b", total: 50.1, status: "paid", sellerCode: "beatriz" },
  ], tiers);
  assert.equal(quote.estimatedCommission, commissionAmountFromRate(100.33, 3) + commissionAmountFromRate(50.1, 3));
});
