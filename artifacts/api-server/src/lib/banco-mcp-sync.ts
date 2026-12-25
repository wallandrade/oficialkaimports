import { db, orderBankDepositsTable, ordersTable, pool } from "@workspace/db";
import { and, eq, gte, inArray, ne } from "drizzle-orm";

import { bancoMcpPoster, BancoMcpError, type BancoMcpPost } from "./banco-mcp-client";
import {
  addDaysYmd,
  bancoMcpAccounts,
  bancoMcpCreditsFromTransactions,
  bancoMcpReadWindow,
  bancoMcpResults,
  bancoMcpTotalPages,
  pickInterAccount,
  type BancoMcpConfig,
} from "./banco-mcp-pix";
import { isManualInterDepositOrder } from "./bank-deposit-manual";
import { mysqlRows } from "./mysql-rows";
import { addOrderEvent } from "./order-events";
import {
  findDepositByFitid,
  insertOrderDeposit,
  listDepositsForOrder,
  moneyToCents,
  syncOrderDepositSummary,
} from "./order-bank-deposits";
import { CHAVE_DEPOSIT_WINDOW_DAYS, pickChaveDepositMatches, type ChaveDepositOrder } from "./pix-chave-deposits";
import { isPixChaveTransactionId } from "./pix-chave";

/**
 * Lado com rede e banco de dados da leitura de Pix pelo Banco MCP (Ka).
 *
 * Cada rodada: lê os Pix recebidos dos últimos dias na conta Inter, confere
 * com os pedidos de Pix pela chave (só pelo valor exato, ver
 * pix-chave-deposits.ts) e grava "Depósito confirmado 100%" onde bater.
 * NUNCA marca pago e nunca pede ao Inter uma busca nova (só lê o que o Banco
 * MCP já tem).
 */

const MAX_PAGES = 10;
const PAGE_SIZE = 500;
const SYNC_LOCK = "ka_banco_mcp_pix_sync";

function syncLog(event: Record<string, unknown>): void {
  console.log("[Banco MCP][Pix]", JSON.stringify(event));
}

let cachedAccountId: string | null = null;

async function resolveAccount(post: BancoMcpPost, config: BancoMcpConfig): Promise<string | null> {
  if (cachedAccountId && (!config.accountId || cachedAccountId === config.accountId)) return cachedAccountId;
  const body = await post("/accounts/list", { type: "BANK" });
  const accounts = bancoMcpAccounts(body);
  const accountId = pickInterAccount(accounts, config.accountId);
  if (!accountId) {
    syncLog({ result: "account_not_chosen", accounts: accounts.length, fixed: Boolean(config.accountId) });
    return null;
  }
  cachedAccountId = accountId;
  return accountId;
}

async function readTransactions(post: BancoMcpPost, accountId: string, window: { from: string; to: string }): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await post("/transactions/list", {
      account_id: accountId,
      from: window.from,
      to: window.to,
      page,
      page_size: PAGE_SIZE,
      detail: "raw",
    });
    all.push(...bancoMcpResults(body));
    if (page >= bancoMcpTotalPages(body)) break;
  }
  return all;
}

function errorInfo(err: unknown): Record<string, unknown> {
  if (err instanceof BancoMcpError) {
    return { status: err.status, code: err.code, retryAfter: err.retryAfterSeconds, error: err.message };
  }
  return { error: err instanceof Error ? err.message.slice(0, 160) : "unknown" };
}

async function loadCandidateOrders(sinceYmd: string): Promise<ChaveDepositOrder[]> {
  const since = new Date(`${sinceYmd}T00:00:00.000-03:00`);
  const rows = await db
    .select({
      id: ordersTable.id,
      tenantId: ordersTable.tenantId,
      orderNumber: ordersTable.orderNumber,
      total: ordersTable.total,
      createdAt: ordersTable.createdAt,
      status: ordersTable.status,
      paymentMethod: ordersTable.paymentMethod,
      transactionId: ordersTable.transactionId,
      pixUniqueCents: ordersTable.pixUniqueCents,
      bankDepositMatchStatus: ordersTable.bankDepositMatchStatus,
      bankDepositFitid: ordersTable.bankDepositFitid,
    })
    .from(ordersTable)
    .where(and(gte(ordersTable.createdAt, since), ne(ordersTable.status, "cancelled")));
  return rows
    .filter((row) => isManualInterDepositOrder({ paymentMethod: row.paymentMethod, transactionId: row.transactionId }))
    .map((row) => ({
      id: row.id,
      tenantId: row.tenantId ?? null,
      orderNumber: row.orderNumber ?? null,
      totalCents: moneyToCents(row.total),
      createdAt: row.createdAt?.toISOString?.() ?? new Date().toISOString(),
      status: String(row.status || ""),
      transactionId: row.transactionId ?? null,
      pixUniqueCents: row.pixUniqueCents ?? null,
      bankDepositMatchStatus: row.bankDepositMatchStatus ?? null,
      bankDepositFitid: row.bankDepositFitid ?? null,
    }));
}

async function loadUsedFitids(fitids: string[]): Promise<Set<string>> {
  const used = new Set<string>();
  for (let i = 0; i < fitids.length; i += 500) {
    const slice = fitids.slice(i, i + 500);
    if (!slice.length) continue;
    const fromTable = await db
      .select({ fitid: orderBankDepositsTable.fitid })
      .from(orderBankDepositsTable)
      .where(inArray(orderBankDepositsTable.fitid, slice));
    for (const row of fromTable) used.add(String(row.fitid));
    const fromOrders = await db
      .select({ fitid: ordersTable.bankDepositFitid })
      .from(ordersTable)
      .where(inArray(ordersTable.bankDepositFitid, slice));
    for (const row of fromOrders) if (row.fitid) used.add(String(row.fitid));
  }
  return used;
}

export type BancoMcpSyncResult = {
  ok: boolean;
  reason?: string;
  /** Retry-After do Banco MCP numa recusa (segundos). */
  retryAfterSeconds?: number | null;
  transactions?: number;
  credits?: number;
  matched?: number;
  applied?: number;
};

export async function runBancoMcpSync(
  config: BancoMcpConfig,
  options: { post?: BancoMcpPost; now?: Date } = {},
): Promise<BancoMcpSyncResult> {
  const post = options.post ?? bancoMcpPoster(config);
  const now = options.now ?? new Date();
  const conn = await pool.getConnection();
  let locked = false;
  try {
    locked = Number(mysqlRows(await conn.query(`SELECT GET_LOCK(?, 0) AS got`, [SYNC_LOCK]))[0]?.got) === 1;
    if (!locked) return { ok: false, reason: "lock_busy" };

    const accountId = await resolveAccount(post, config);
    if (!accountId) return { ok: false, reason: "account_not_chosen" };

    const window = bancoMcpReadWindow(now, config.lookbackDays);
    const rawList = await readTransactions(post, accountId, window);
    const { credits } = bancoMcpCreditsFromTransactions(rawList);
    if (credits.length === 0) return { ok: true, transactions: rawList.length, credits: 0, matched: 0, applied: 0 };

    const orders = await loadCandidateOrders(addDaysYmd(window.from, -(CHAVE_DEPOSIT_WINDOW_DAYS + 1)));
    if (!orders.some((order) => isPixChaveTransactionId(order.transactionId))) {
      return { ok: true, transactions: rawList.length, credits: credits.length, matched: 0, applied: 0 };
    }
    const usedFitids = await loadUsedFitids(credits.map((credit) => credit.fitid));
    const matches = pickChaveDepositMatches({ credits, orders, usedFitids });

    let applied = 0;
    for (const match of matches) {
      if (await applyMatch(match)) applied += 1;
    }
    const result: BancoMcpSyncResult = {
      ok: true,
      transactions: rawList.length,
      credits: credits.length,
      matched: matches.length,
      applied,
    };
    if (matches.length > 0) syncLog({ result: "sync_done", ...result });
    return result;
  } catch (err) {
    if (err instanceof BancoMcpError && (err.status === 401 || err.status === 403)) cachedAccountId = null;
    syncLog({ result: "sync_failed", ...errorInfo(err) });
    return {
      ok: false,
      reason: err instanceof BancoMcpError ? `api_${err.status || err.code}` : "error",
      retryAfterSeconds: err instanceof BancoMcpError ? err.retryAfterSeconds : null,
    };
  } finally {
    if (locked) await conn.query(`SELECT RELEASE_LOCK(?)`, [SYNC_LOCK]).catch(() => undefined);
    conn.release();
  }
}

async function applyMatch(match: ReturnType<typeof pickChaveDepositMatches>[number]): Promise<boolean> {
  const { credit } = match;
  if (await findDepositByFitid(credit.fitid)) return false;
  const existing = await listDepositsForOrder(match.orderId);
  if (existing.length > 0) return false;
  try {
    await insertOrderDeposit({
      tenantId: match.tenantId,
      orderId: match.orderId,
      fitid: credit.fitid,
      amount: credit.amount,
      payerName: credit.payerName,
      postedAt: credit.postedDate,
      matchStatus: "confirmed_100",
      note: "Pix pela chave: achado pelo valor exato (Banco MCP).",
    });
  } catch (err) {
    // FITID único: outra leitura gravou primeiro.
    syncLog({ result: "deposit_insert_skipped", orderId: match.orderId, ...errorInfo(err) });
    return false;
  }
  const [order] = await db
    .select({ total: ordersTable.total })
    .from(ordersTable)
    .where(eq(ordersTable.id, match.orderId))
    .limit(1);
  await syncOrderDepositSummary({ orderId: match.orderId, tenantWhere: undefined, orderTotal: order?.total ?? credit.amount });
  await addOrderEvent({
    orderId: match.orderId,
    tenantId: match.tenantId,
    action: "bank_deposit_confirmed",
    actorType: "webhook",
    actorUsername: "Banco MCP",
    payload: {
      source: "banco_mcp_pix_chave",
      amount: credit.amount,
      postedAt: credit.postedDate,
      payerName: credit.payerName,
      note: "Depósito confirmado 100% pelo valor com centavos. Não altera o status de pagamento.",
    },
  });
  return true;
}

export type BancoMcpReadResult =
  | { ok: true; transactions: unknown[]; truncated: boolean }
  | { ok: false; reason: string; retryAfterSeconds: number | null };

/**
 * Só LÊ os Pix que o Banco MCP já tem na conta Inter, de `window.from` a
 * `window.to` (dias de São Paulo). Não grava nada e não pede busca nova ao
 * Inter. Usado pela aba Conciliação PIX (pix-reconciliation-store.ts).
 */
export async function readBancoMcpTransactions(
  config: BancoMcpConfig,
  window: { from: string; to: string },
  options: { post?: BancoMcpPost } = {},
): Promise<BancoMcpReadResult> {
  const post = options.post ?? bancoMcpPoster(config);
  try {
    const accountId = await resolveAccount(post, config);
    if (!accountId) return { ok: false, reason: "account_not_chosen", retryAfterSeconds: null };
    const all: unknown[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await post("/transactions/list", {
        account_id: accountId,
        from: window.from,
        to: window.to,
        page,
        page_size: PAGE_SIZE,
        detail: "raw",
      });
      all.push(...bancoMcpResults(body));
      const total = bancoMcpTotalPages(body);
      if (page >= total) break;
      if (page === MAX_PAGES) truncated = true;
    }
    return { ok: true, transactions: all, truncated };
  } catch (err) {
    if (err instanceof BancoMcpError && (err.status === 401 || err.status === 403)) cachedAccountId = null;
    syncLog({ result: "read_failed", from: "conciliacao", ...errorInfo(err) });
    return {
      ok: false,
      reason: err instanceof BancoMcpError ? `api_${err.status || err.code}` : "error",
      retryAfterSeconds: err instanceof BancoMcpError ? err.retryAfterSeconds : null,
    };
  }
}

/** Só pra testes. */
export function resetBancoMcpAccountCache(): void {
  cachedAccountId = null;
}
