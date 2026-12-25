import crypto from "crypto";

/**
 * Pix recebidos lidos direto da conta Inter (PF) pelo Banco MCP (mcp.ai,
 * Open Finance via Pluggy). Só a parte sem banco de dados e sem rede.
 * Mesmo desenho da Yuri Imports (repo yuri-imports, PRs 103 a 110), mas na
 * Ka a leitura serve só para o Pix pela chave da loja: o Pix com o valor
 * exato (centavos ímpares, ver pix-chave.ts) grava "Depósito confirmado
 * 100%" no pedido. NUNCA marca pedido como pago.
 *
 * A loja só LÊ o que o Banco MCP já tem (não gasta a cota do Open Finance,
 * de umas 240 buscas por mês por CPF e banco). Ela nunca pede ao Inter uma
 * busca nova.
 *
 * Desligado sem BANCO_MCP_API_KEY (ou com BANCO_MCP_PIX=0).
 */

export const BANCO_MCP_API_BASE = "https://api.mcp.ai/api/openfinance";
/** FITID das linhas lidas pelo Banco MCP (cabe nos 64 caracteres da coluna). */
export const BANCO_MCP_FITID_PREFIX = "bmcp:";

// Leitura a cada 1 min (o Pix leva ~3 min pra aparecer no Banco MCP). Cada
// leitura faz 1–2 chamadas; o limite do Banco MCP é 2 chamadas/s.
const MIN_INTERVAL_MS = 60 * 1000;
const DEFAULT_INTERVAL_MS = 60 * 1000;

export type BancoMcpConfig = {
  apiKey: string;
  /** Conta (account_id) fixa; sem ela, a conta BANK do Inter é achada sozinha. */
  accountId: string | null;
  intervalMs: number;
  lookbackDays: number;
};

function intEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (raw === undefined || raw === "" || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function bancoMcpConfig(env: NodeJS.ProcessEnv = process.env): BancoMcpConfig | null {
  const off = String(env.BANCO_MCP_PIX ?? "1").trim().toLowerCase();
  if (off === "0" || off === "false" || off === "off") return null;
  const apiKey = String(env.BANCO_MCP_API_KEY || "").trim();
  if (!apiKey) return null;
  const accountId = String(env.BANCO_MCP_ACCOUNT_ID || "").trim();
  return {
    apiKey,
    accountId: /^[0-9a-f-]{16,64}$/i.test(accountId) ? accountId : null,
    intervalMs: intEnv(env.BANCO_MCP_SYNC_INTERVAL_MS, DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, 24 * 60 * 60 * 1000),
    lookbackDays: intEnv(env.BANCO_MCP_LOOKBACK_DAYS, 3, 1, 10),
  };
}

/**
 * Pausa depois de uma leitura recusada: limite de chamadas (429) espera o
 * Retry-After (no mínimo 2 min); plano sem crédito/acesso (402) espera 1 h.
 * Qualquer outro motivo não pausa (a próxima rodada tenta de novo).
 */
export function bancoMcpBackoffMs(reason: string | null | undefined, retryAfterSeconds?: number | null): number {
  if (reason === "api_429") {
    const retry = Number(retryAfterSeconds);
    return Math.max(2 * 60 * 1000, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) * 1000 : 0);
  }
  if (reason === "api_402") return 60 * 60 * 1000;
  return 0;
}

// ---------------------------------------------------------------------------
// Datas no fuso da loja (dia do banco)
// ---------------------------------------------------------------------------

const SP_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function saoPauloDay(at: Date | string | number): string | null {
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  return SP_DAY.format(date);
}

export function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Janela de leitura: dos últimos N dias até hoje (dia de São Paulo). */
export function bancoMcpReadWindow(now: Date, lookbackDays: number): { from: string; to: string } {
  const today = saoPauloDay(now)!;
  return { from: addDaysYmd(today, -Math.max(1, lookbackDays)), to: today };
}

// ---------------------------------------------------------------------------
// Respostas da API
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Corpo da resposta da API: { ok, tool, result: {...} } ou já o resultado. */
export function bancoMcpResult(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  const result = asRecord(root.result);
  return result ?? root;
}

export function bancoMcpResults(body: unknown): unknown[] {
  const result = bancoMcpResult(body);
  const list = result?.results;
  return Array.isArray(list) ? list : [];
}

export function bancoMcpTotalPages(body: unknown): number {
  const n = Number(bancoMcpResult(body)?.totalPages);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function cleanName(value: unknown): string | null {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 255) : null;
}

/** "Pix recebido de FULANO" / "PIX RECEBIDO - FULANO" → "FULANO". */
export function payerFromDescription(description: string | null): string | null {
  const match = String(description || "").match(/^pix\s+recebido\s*(?:de|-|:)?\s*(.+)$/i);
  return match ? cleanName(match[1]) : null;
}

/** Pix recebido lido no Inter, pronto pra conferir com os pedidos. */
export type BancoMcpCredit = {
  fitid: string;
  amountCents: number;
  amount: number;
  /** Dia do Pix em São Paulo (YYYY-MM-DD). */
  postedDate: string;
  payerName: string | null;
};

export type BancoMcpSkipReason = "not_credit" | "not_pix" | "not_posted" | "no_amount" | "no_date" | "no_id";

/**
 * Uma transação crua da Pluggy (detail "raw") vira crédito quando é Pix
 * RECEBIDO e já lançado: type CREDIT, operationType/paymentMethod PIX (ou
 * descrição "Pix recebido"), status POSTED e valor > 0. FITID "bmcp:" +
 * hash do id do banco (providerId), que não muda numa reconexão; sem ele,
 * o id da Pluggy.
 */
export function bancoMcpTransactionToCredit(raw: unknown): BancoMcpCredit | { skip: BancoMcpSkipReason } {
  const tx = asRecord(raw);
  if (!tx) return { skip: "no_id" };
  if (String(tx.type || "").toUpperCase() !== "CREDIT") return { skip: "not_credit" };
  const payment = asRecord(tx.paymentData);
  const description = cleanName(tx.description) ?? cleanName(tx.descriptionRaw);
  const isPix = String(tx.operationType || "").toUpperCase() === "PIX"
    || String(payment?.paymentMethod || "").toUpperCase() === "PIX"
    || /^pix recebido/i.test(description || "");
  if (!isPix) return { skip: "not_pix" };
  const status = String(tx.status || "POSTED").toUpperCase();
  if (status !== "POSTED") return { skip: "not_posted" };
  const amount = Number(tx.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { skip: "no_amount" };
  const amountCents = Math.round(amount * 100);
  const at = Date.parse(String(tx.date || ""));
  if (!Number.isFinite(at)) return { skip: "no_date" };
  const postedDate = saoPauloDay(at)!;
  const bankId = String(tx.providerId || "").trim() || String(tx.id || "").trim();
  if (!bankId) return { skip: "no_id" };

  const payer = asRecord(payment?.payer);
  return {
    fitid: `${BANCO_MCP_FITID_PREFIX}${crypto.createHash("sha256").update(bankId).digest("hex").slice(0, 48)}`,
    amountCents,
    amount: amountCents / 100,
    postedDate,
    payerName: cleanName(payer?.name) ?? payerFromDescription(description),
  };
}

export function bancoMcpCreditsFromTransactions(rawList: unknown[]): { credits: BancoMcpCredit[]; skipped: number } {
  const credits: BancoMcpCredit[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const raw of rawList) {
    const credit = bancoMcpTransactionToCredit(raw);
    if ("skip" in credit) {
      skipped += 1;
      continue;
    }
    if (seen.has(credit.fitid)) continue;
    seen.add(credit.fitid);
    credits.push(credit);
  }
  return { credits, skipped };
}

// ---------------------------------------------------------------------------
// Escolha da conta
// ---------------------------------------------------------------------------

export type BancoMcpAccount = { accountId: string; bank: string | null; type: string | null };

export function bancoMcpAccounts(body: unknown): BancoMcpAccount[] {
  return bancoMcpResults(body)
    .map((raw) => asRecord(raw))
    .filter((row): row is Record<string, unknown> => Boolean(row))
    .map((row) => ({
      accountId: String(row.account_id || row.id || "").trim(),
      bank: row.bank == null ? (bancoMcpResult(body)?.bank == null ? null : String(bancoMcpResult(body)?.bank)) : String(row.bank),
      type: row.type == null ? null : String(row.type).toUpperCase(),
    }))
    .filter((account) => account.accountId);
}

/** A conta BANK do Inter. Mais de uma candidata sem BANCO_MCP_ACCOUNT_ID: não escolhe (null). */
export function pickInterAccount(accounts: BancoMcpAccount[], fixedId: string | null): string | null {
  if (fixedId) return accounts.some((account) => account.accountId === fixedId) ? fixedId : null;
  const bankAccounts = accounts.filter((account) => !account.type || account.type === "BANK");
  const inter = bankAccounts.filter((account) => /inter/i.test(account.bank || ""));
  if (inter.length === 1) return inter[0]!.accountId;
  if (inter.length === 0 && bankAccounts.length === 1) return bankAccounts[0]!.accountId;
  return null;
}
