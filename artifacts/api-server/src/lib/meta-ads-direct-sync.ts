/**
 * Grava o spend diário da Meta em marketing_expenses.
 * Erro de rede, 401 ou JSON inválido não apaga e não zera o que já existe.
 * Não altera lançamento manual nem linha de outro tenant.
 */

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db, marketingExpensesTable } from "@workspace/db";
import { DEFAULT_TENANT_ID } from "./tenant-context";
import {
  META_ADS_CHANNEL,
  buildMetaAdsSyncPlan,
  directMetaAdsExpenseId,
  eachCalendarDay,
  legacyYuryMetaAdsExpenseId,
  maskMetaAdAccountId,
  pullMetaAdsSpend,
  readMetaAdsSettings,
  saoPauloCalendarDay,
  type MetaAdsExistingExpense,
  type MetaAdsPull,
  type MetaFetch,
} from "./meta-ads";

export type MetaAdsSyncResult = {
  ok: boolean;
  code?: "NOT_CONFIGURED" | "BUSY" | "META_ERROR";
  message: string | null;
  written: number;
  removed: number;
  unchanged: number;
  accountIdMasked: string | null;
};

export type MetaAdsLastSync = {
  at: string;
  ok: boolean;
  message: string | null;
  written: number;
  removed: number;
  unchanged: number;
};

let lastSync: MetaAdsLastSync | null = null;
let running = false;

export function getMetaAdsPublicStatus() {
  const settings = readMetaAdsSettings(process.env);
  return {
    configured: settings.configured,
    autoSync: settings.autoSync,
    accountIdMasked: settings.accountId ? maskMetaAdAccountId(settings.accountId) : null,
    lookbackDays: settings.lookbackDays,
    intervalMinutes: Math.round(settings.intervalMs / 60_000),
    lastSync,
  };
}

function storeTenantWhere() {
  return or(
    eq(marketingExpensesTable.tenantId, DEFAULT_TENANT_ID),
    isNull(marketingExpensesTable.tenantId),
    eq(marketingExpensesTable.tenantId, ""),
  ) ?? sql`1 = 1`;
}

function windowIds(since: string, until: string, accountId: string): string[] {
  return eachCalendarDay(since, until).flatMap((day) => [
    directMetaAdsExpenseId(accountId, day),
    legacyYuryMetaAdsExpenseId(day),
  ]);
}

async function applyPull(pulled: Extract<MetaAdsPull, { ok: true }>): Promise<{ written: number; removed: number; unchanged: number }> {
  const wanted = windowIds(pulled.since, pulled.until, pulled.accountId);
  return db.transaction(async (tx) => {
    const rows = wanted.length === 0
      ? []
      : await tx.select().from(marketingExpensesTable).where(inArray(marketingExpensesTable.id, wanted));
    const existing: MetaAdsExistingExpense[] = rows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      sellerCode: row.sellerCode,
      amount: row.amount,
      channel: row.channel,
      note: row.note,
      expenseStartDate: row.expenseStartDate,
      expenseEndDate: row.expenseEndDate,
    }));
    const plan = buildMetaAdsSyncPlan({
      accountId: pulled.accountId,
      tenantId: DEFAULT_TENANT_ID,
      since: pulled.since,
      until: pulled.until,
      note: pulled.note,
      spends: pulled.spends,
      existing,
    });

    let written = 0;
    for (const write of plan.writes) {
      if (write.tenantId !== DEFAULT_TENANT_ID) continue;
      const values = {
        tenantId: DEFAULT_TENANT_ID,
        sellerCode: null,
        expenseDate: write.expenseDate,
        expenseStartDate: write.expenseStartDate,
        expenseEndDate: write.expenseEndDate,
        channel: write.channel || META_ADS_CHANNEL,
        amount: write.amount,
        note: write.note,
      };
      if (write.op === "insert") {
        await tx.insert(marketingExpensesTable).values({ id: write.id, ...values });
      } else {
        await tx.update(marketingExpensesTable).set(values).where(and(
          eq(marketingExpensesTable.id, write.id),
          storeTenantWhere(),
        ));
      }
      written += 1;
    }

    let removed = 0;
    for (const id of plan.deleteIds) {
      await tx.delete(marketingExpensesTable).where(and(
        eq(marketingExpensesTable.id, id),
        storeTenantWhere(),
      ));
      removed += 1;
    }
    return { written, removed, unchanged: plan.unchanged };
  });
}

export async function runMetaAdsSync(fetchImpl?: MetaFetch): Promise<MetaAdsSyncResult> {
  const settings = readMetaAdsSettings(process.env);
  const accountIdMasked = settings.accountId ? maskMetaAdAccountId(settings.accountId) : null;
  if (!settings.configured || !settings.accountId) {
    return {
      ok: false,
      code: "NOT_CONFIGURED",
      message: "Conta de anúncio não configurada no servidor.",
      written: 0,
      removed: 0,
      unchanged: 0,
      accountIdMasked,
    };
  }
  if (running) {
    return {
      ok: false,
      code: "BUSY",
      message: "A sincronização já está em andamento.",
      written: 0,
      removed: 0,
      unchanged: 0,
      accountIdMasked,
    };
  }

  running = true;
  try {
    const pulled = await pullMetaAdsSpend({
      settings,
      todayYmd: saoPauloCalendarDay(new Date()),
      fetchImpl,
    });
    if (!pulled.ok) {
      const result: MetaAdsSyncResult = {
        ok: false,
        code: "META_ERROR",
        message: pulled.message,
        written: 0,
        removed: 0,
        unchanged: 0,
        accountIdMasked: pulled.accountIdMasked,
      };
      lastSync = {
        at: new Date().toISOString(),
        ok: false,
        message: pulled.message,
        written: 0,
        removed: 0,
        unchanged: 0,
      };
      return result;
    }

    const applied = await applyPull(pulled);
    const result: MetaAdsSyncResult = {
      ok: true,
      message: null,
      ...applied,
      accountIdMasked: pulled.accountIdMasked,
    };
    lastSync = { at: new Date().toISOString(), ok: true, message: null, ...applied };
    if (applied.written > 0 || applied.removed > 0) {
      console.log(`[Meta Ads] ${pulled.accountIdMasked}: ${applied.written} dia(s) gravado(s), ${applied.removed} linha(s) automática(s) removida(s), ${applied.unchanged} igual(is).`);
    }
    return result;
  } catch {
    console.error("[Meta Ads] sem gravar");
    const result: MetaAdsSyncResult = {
      ok: false,
      code: "META_ERROR",
      message: "Não foi possível gravar o gasto.",
      written: 0,
      removed: 0,
      unchanged: 0,
      accountIdMasked,
    };
    lastSync = {
      at: new Date().toISOString(),
      ok: false,
      message: result.message,
      written: 0,
      removed: 0,
      unchanged: 0,
    };
    return result;
  } finally {
    running = false;
  }
}
