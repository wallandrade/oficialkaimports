import { and, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { db, orderBankDepositsTable, ordersTable, pool } from "@workspace/db";
import { bancoMcpBackoffMs, bancoMcpConfig, saoPauloDay } from "./banco-mcp-pix";
import { readBancoMcpTransactions } from "./banco-mcp-sync";
import { isManualInterDepositOrder } from "./bank-deposit-manual";
import { mysqlRows } from "./mysql-rows";
import { moneyToCents } from "./order-bank-deposits-math";
import { isPixChaveTransactionId, orderPixUniqueCents, pixChaveAllowedTenants } from "./pix-chave";
import {
  buildPixReconciliation,
  documentTag,
  linesFromBancoMcpTransactions,
  type PixReconDeposit,
  type PixReconLine,
  type PixReconOrder,
  type PixReconResult,
} from "./pix-reconciliation";
import { DEFAULT_TENANT_ID } from "./tenant-context";

/**
 * Lado com banco e rede da aba Conciliação PIX. SÓ LEITURA: só SELECT no
 * banco da loja e só leitura no Banco MCP (o que ele já tem; nunca pede
 * busca nova ao Inter). Não grava depósito, não marca pago. O CPF do
 * pagador (Banco MCP) é comparado com o do pedido por uma chave HMAC (ver
 * documentTag) e vai pra tela; nenhum dos dois é gravado no banco nem
 * logado, e o CPF do pedido não sai na resposta. O cache de 1 min fica só
 * na memória do processo.
 *
 * A Ka não guarda as linhas do extrato (a leitura de 1 em 1 min só grava o
 * depósito quando acha o pedido), então a tela lê os Pix do Banco MCP na
 * hora, com um cache curto pra não gastar o limite de chamadas.
 */

/** Pedidos de até N dias antes do período também contam (Pix do período pode ser deles). */
const LOOKBACK_DAYS = 5;
const CACHE_MS = 60 * 1000;

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Início do dia em Brasília (UTC−3, sem horário de verão desde 2019). */
function spDayStart(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000-03:00`);
}

function spDayEnd(ymd: string): Date {
  return new Date(`${ymd}T23:59:59.999-03:00`);
}

function centsOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? moneyToCents(value) : null;
}

export type PixStatementState = {
  /** "ok": lido agora; "off": leitura do Banco MCP desligada no servidor; "error": a leitura falhou. */
  status: "ok" | "off" | "error";
  reason: string | null;
  /** Quando os Pix foram lidos do Banco MCP (ISO). */
  readAt: string | null;
  /** Depois de uma recusa por limite (429) ou plano (402): a tela só lê de novo a partir daqui (ISO). */
  retryAt: string | null;
};

export type PixReconciliationResponse = PixReconResult & {
  fromYmd: string;
  toYmd: string;
  statement: PixStatementState;
  /** Pix mais novo lido (dia e hora de Brasília). */
  coverage: { lastPixDate: string | null; lastPixTime: string | null };
  linesTruncated: boolean;
};

type CachedRead = { at: number; lines: PixReconLine[]; truncated: boolean };
const readCache = new Map<string, CachedRead>();
const inFlight = new Map<string, Promise<{ lines: PixReconLine[]; truncated: boolean; state: PixStatementState }>>();
/** Pausa depois de 429/402 (mesma regra da leitura de 1 em 1 min): sem chamada ao Banco MCP até lá. */
let pausedUntil = 0;
let pausedReason: string | null = null;

async function readLines(window: { from: string; to: string }): Promise<{ lines: PixReconLine[]; truncated: boolean; state: PixStatementState }> {
  const config = bancoMcpConfig();
  if (!config) return { lines: [], truncated: false, state: { status: "off", reason: null, readAt: null, retryAt: null } };
  const key = `${window.from}|${window.to}`;
  const cached = readCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return { lines: cached.lines, truncated: cached.truncated, state: { status: "ok", reason: null, readAt: new Date(cached.at).toISOString(), retryAt: null } };
  }
  if (Date.now() < pausedUntil) {
    return { lines: [], truncated: false, state: { status: "error", reason: pausedReason, readAt: null, retryAt: new Date(pausedUntil).toISOString() } };
  }
  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = (async () => {
    const result = await readBancoMcpTransactions(config, window);
    if (!result.ok) {
      const pause = bancoMcpBackoffMs(result.reason, result.retryAfterSeconds);
      if (pause > 0) {
        pausedUntil = Date.now() + pause;
        pausedReason = result.reason;
      }
      return {
        lines: [],
        truncated: false,
        state: { status: "error" as const, reason: result.reason, readAt: null, retryAt: pause > 0 ? new Date(pausedUntil).toISOString() : null },
      };
    }
    const lines = linesFromBancoMcpTransactions(result.transactions);
    const at = Date.now();
    for (const [k, v] of readCache) if (at - v.at >= CACHE_MS) readCache.delete(k);
    readCache.set(key, { at, lines, truncated: result.truncated });
    return { lines, truncated: result.truncated, state: { status: "ok" as const, reason: null, readAt: new Date(at).toISOString(), retryAt: null } };
  })();
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    inFlight.delete(key);
  }
}

/**
 * MD5 de cada comprovante antigo (proof_urls, lista JSON) dos pedidos. Só o
 * hash sai do banco. JSON inválido conta como lista vazia; se o MySQL não
 * aceitar, fica só o comprovante mais novo (proof_url).
 */
async function loadOlderProofHashes(orderIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < orderIds.length; i += 500) {
    const slice = orderIds.slice(i, i + 500);
    if (!slice.length) continue;
    try {
      const rows = mysqlRows(await pool.query(
        `SELECT o.id AS id, MD5(j.u) AS h
         FROM orders o
         JOIN JSON_TABLE(IF(JSON_VALID(o.proof_urls), o.proof_urls, '[]'), '$[*]' COLUMNS (u LONGTEXT PATH '$')) j
         WHERE o.id IN (?) AND o.proof_urls IS NOT NULL AND o.proof_urls <> '' AND j.u IS NOT NULL AND j.u <> ''`,
        [slice],
      ));
      for (const row of rows) {
        const id = String(row.id || "");
        const hash = String(row.h || "");
        if (!id || !hash) continue;
        const list = out.get(id) ?? [];
        list.push(hash);
        out.set(id, list);
      }
    } catch {
      console.warn("[pix-reconciliation] comprovantes antigos não lidos; só o mais novo conta pra duplicado");
      return out;
    }
  }
  return out;
}

function tenantWhere(allowed: Set<string>) {
  const ids = [...allowed];
  if (allowed.has(DEFAULT_TENANT_ID)) {
    return or(inArray(ordersTable.tenantId, ids), isNull(ordersTable.tenantId), eq(ordersTable.tenantId, ""));
  }
  return inArray(ordersTable.tenantId, ids);
}

async function loadAppliedDeposits(sinceYmd: string): Promise<PixReconDeposit[]> {
  const out: PixReconDeposit[] = [];
  const seen = new Set<string>();
  const fromTable = await db
    .select({
      orderId: orderBankDepositsTable.orderId,
      orderNumber: ordersTable.orderNumber,
      createdAt: ordersTable.createdAt,
      fitid: orderBankDepositsTable.fitid,
      amount: orderBankDepositsTable.amount,
      postedAt: orderBankDepositsTable.postedAt,
      payerName: orderBankDepositsTable.payerName,
    })
    .from(orderBankDepositsTable)
    .innerJoin(ordersTable, eq(orderBankDepositsTable.orderId, ordersTable.id))
    .where(and(
      or(eq(orderBankDepositsTable.matchStatus, "ok"), eq(orderBankDepositsTable.matchStatus, "confirmed_100")),
      gte(orderBankDepositsTable.postedAt, sinceYmd),
    ));
  const fromOrders = await db
    .select({
      orderId: ordersTable.id,
      orderNumber: ordersTable.orderNumber,
      createdAt: ordersTable.createdAt,
      fitid: ordersTable.bankDepositFitid,
      amount: ordersTable.bankDepositAmount,
      postedAt: ordersTable.bankDepositPostedAt,
      payerName: ordersTable.bankDepositPayerName,
    })
    .from(ordersTable)
    .where(and(
      isNotNull(ordersTable.bankDepositFitid),
      or(eq(ordersTable.bankDepositMatchStatus, "ok"), eq(ordersTable.bankDepositMatchStatus, "confirmed_100")),
      gte(ordersTable.bankDepositPostedAt, sinceYmd),
    ));
  for (const row of [...fromTable, ...fromOrders]) {
    const fitid = String(row.fitid || "").trim();
    if (!fitid || seen.has(fitid)) continue;
    seen.add(fitid);
    out.push({
      orderId: row.orderId,
      orderNumber: row.orderNumber ?? null,
      createdAt: row.createdAt?.toISOString?.() ?? null,
      fitid,
      amountCents: centsOrNull(row.amount),
      postedAt: row.postedAt == null ? null : String(row.postedAt).slice(0, 10),
      payerName: row.payerName ?? null,
    });
  }
  return out;
}

export async function loadPixReconciliation(fromYmd: string, toYmd: string, now: Date = new Date()): Promise<PixReconciliationResponse> {
  const ordersFromYmd = addDaysYmd(fromYmd, -LOOKBACK_DAYS);
  const allowed = pixChaveAllowedTenants(process.env.PIX_CHAVE_TENANTS, DEFAULT_TENANT_ID);

  const rows = await db
    .select({
      id: ordersTable.id,
      orderNumber: ordersTable.orderNumber,
      clientName: ordersTable.clientName,
      // Só vira chave de comparação (documentTag) aqui; não sai desta função.
      clientDocument: ordersTable.clientDocument,
      total: ordersTable.total,
      createdAt: ordersTable.createdAt,
      status: ordersTable.status,
      paymentMethod: ordersTable.paymentMethod,
      transactionId: ordersTable.transactionId,
      pixUniqueCents: ordersTable.pixUniqueCents,
      bankDepositMatchStatus: ordersTable.bankDepositMatchStatus,
      bankDepositFitid: ordersTable.bankDepositFitid,
      bankDepositAmount: ordersTable.bankDepositAmount,
      bankDepositPayerName: ordersTable.bankDepositPayerName,
      bankDepositPostedAt: ordersTable.bankDepositPostedAt,
      // Só um hash do comprovante mais novo (pra achar o mesmo arquivo em outro pedido); o arquivo não sai daqui.
      proofHash: sql<string | null>`CASE WHEN ${ordersTable.proofUrl} IS NULL OR ${ordersTable.proofUrl} = '' THEN NULL ELSE MD5(${ordersTable.proofUrl}) END`,
    })
    .from(ordersTable)
    .where(and(
      gte(ordersTable.createdAt, spDayStart(ordersFromYmd)),
      lte(ordersTable.createdAt, spDayEnd(toYmd)),
      ne(ordersTable.status, "cancelled"),
      tenantWhere(allowed),
    ));

  const manualRows = rows.filter((row) => isManualInterDepositOrder({ paymentMethod: row.paymentMethod, transactionId: row.transactionId }));
  const olderProofs = await loadOlderProofHashes(manualRows.map((row) => row.id));
  const orders: PixReconOrder[] = manualRows
    .map((row) => {
      const proofHashes = [...new Set([row.proofHash ? String(row.proofHash) : "", ...(olderProofs.get(row.id) ?? [])].filter(Boolean))];
      return {
        id: row.id,
        orderNumber: row.orderNumber ?? null,
        clientName: row.clientName || "",
        totalCents: moneyToCents(row.total),
        createdAt: row.createdAt?.toISOString?.() ?? new Date(0).toISOString(),
        paymentStatus: String(row.status || ""),
        bankDepositMatchStatus: row.bankDepositMatchStatus ?? null,
        bankDepositFitid: row.bankDepositFitid ? String(row.bankDepositFitid).trim() : null,
        bankDepositAmountCents: centsOrNull(row.bankDepositAmount),
        bankDepositPayerName: row.bankDepositPayerName ?? null,
        bankDepositPostedAt: row.bankDepositPostedAt ?? null,
        isPixChave: isPixChaveTransactionId(row.transactionId),
        hasUniqueCents: orderPixUniqueCents({ pixUniqueCents: row.pixUniqueCents }) !== 0,
        hasProof: proofHashes.length > 0,
        proofHashes,
        clientDocTag: documentTag(row.clientDocument),
      };
    });

  const today = saoPauloDay(now) ?? toYmd;
  const linesTo = addDaysYmd(toYmd, LOOKBACK_DAYS) < today ? addDaysYmd(toYmd, LOOKBACK_DAYS) : today;
  const read = await readLines({ from: ordersFromYmd, to: linesTo });
  const applied = await loadAppliedDeposits(addDaysYmd(ordersFromYmd, -1));

  const result = buildPixReconciliation({ fromYmd, toYmd, orders, lines: read.lines, applied });

  let lastPixDate: string | null = null;
  let lastPixTime: string | null = null;
  for (const line of read.lines) {
    const key = `${line.postedDate} ${line.postedTime ?? ""}`;
    if (!lastPixDate || key > `${lastPixDate} ${lastPixTime ?? ""}`) {
      lastPixDate = line.postedDate;
      lastPixTime = line.postedTime;
    }
  }

  return {
    ...result,
    fromYmd,
    toYmd,
    statement: read.state,
    coverage: { lastPixDate, lastPixTime },
    linesTruncated: read.truncated,
  };
}
