/**
 * Gasto diário da conta de anúncio C2 direto na Graph API da Meta.
 * A loja grava em marketing_expenses (tenant_loja1, canal Facebook).
 * O token não entra em log. A conta, quando aparece, vai mascarada.
 */

import { isOwnedMetaAdsExpenseId, metaAdsExpenseId as yuryMetaAdsExpenseId } from "./meta-ads-spend";

export const META_GRAPH_VERSION = "v21.0";
export const META_ADS_CHANNEL = "Facebook";
export const META_ADS_ID_PREFIX = "meta-ads-";
export const META_ADS_STORE_TENANT_ID = "tenant_loja1";

const MIN_TOKEN_LENGTH = 20;
const DEFAULT_LOOKBACK_DAYS = 7;
const MAX_LOOKBACK_DAYS = 31;
const MAX_INSIGHT_PAGES = 8;
export const META_ADS_MIN_INTERVAL_MS = 15 * 60 * 1000;
export const META_ADS_DEFAULT_INTERVAL_MS = 60 * 60 * 1000;

export class MetaAdsRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaAdsRequestError";
  }
}

export type MetaAdsSettings = {
  configured: boolean;
  autoSync: boolean;
  hinted: boolean;
  token: string;
  accountId: string | null;
  lookbackDays: number;
  intervalMs: number;
};

export type MetaFetch = (url: string, init?: RequestInit) => Promise<Response>;

export function directMetaAdsExpenseId(accountId: string, day: string): string {
  return `${META_ADS_ID_PREFIX}${accountId}-${day}`;
}

export function legacyYuryMetaAdsExpenseId(day: string): string {
  return yuryMetaAdsExpenseId(day);
}

export function isDirectMetaAdsExpenseId(id: string): boolean {
  const match = /^meta-ads-(\d{5,20})-(\d{4}-\d{2}-\d{2})$/.exec(id);
  if (!match) return false;
  return isIsoDate(match[2]) && id === directMetaAdsExpenseId(match[1], match[2]);
}

/** Linha automática, no id novo ou no prefixo antigo da Yury. PATCH e DELETE respondem 409. */
export function isLockedMetaAdsExpenseId(id: string): boolean {
  return isDirectMetaAdsExpenseId(id) || isOwnedMetaAdsExpenseId(id);
}

export function metaAdsManualEditConflict(id: string): {
  status: 409;
  error: "META_ADS_LOCKED";
  message: string;
} | null {
  if (!isLockedMetaAdsExpenseId(id)) return null;
  return {
    status: 409,
    error: "META_ADS_LOCKED",
    message: "Esse gasto vem da conta de anúncio do Facebook e é atualizado sozinho.",
  };
}

export function normalizeMetaAdAccountId(value: unknown): string | null {
  const raw = String(value ?? "").trim().replace(/^act_/i, "");
  return /^\d{5,20}$/.test(raw) ? raw : null;
}

export function maskMetaAdAccountId(accountId: string): string {
  const digits = normalizeMetaAdAccountId(accountId) ?? String(accountId ?? "").replace(/\D/g, "");
  const tail = digits.slice(-4);
  return `act_••••${tail}`;
}

export function addCalendarDays(ymd: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match || !isIsoDate(ymd)) return ymd;
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  const year = utc.getUTCFullYear();
  const month = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const day = String(utc.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function eachCalendarDay(since: string, until: string): string[] {
  if (!isIsoDate(since) || !isIsoDate(until) || since > until) return [];
  const days: string[] = [];
  let cursor = since;
  while (cursor <= until && days.length < MAX_LOOKBACK_DAYS) {
    days.push(cursor);
    if (cursor === until) break;
    cursor = addCalendarDays(cursor, 1);
  }
  return days;
}

export function metaAdsSyncWindow(todayYmd: string, lookbackDays: number): { since: string; until: string } {
  const days = clampLookback(lookbackDays);
  return { since: addCalendarDays(todayYmd, -(days - 1)), until: todayYmd };
}

export function saoPauloCalendarDay(date: Date): string {
  const shifted = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function clampLookback(value: number): number {
  if (!Number.isFinite(value) || value < 1) return DEFAULT_LOOKBACK_DAYS;
  return Math.min(MAX_LOOKBACK_DAYS, Math.floor(value));
}

function flagOff(value: unknown): boolean {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off";
}

export function readMetaAdsSettings(env: NodeJS.ProcessEnv): MetaAdsSettings {
  const token = String(env.META_ADS_ACCESS_TOKEN ?? "").trim();
  const accountId = normalizeMetaAdAccountId(env.META_ADS_ACCOUNT_ID);
  const lookbackParsed = Number(env.META_ADS_LOOKBACK_DAYS);
  const intervalParsed = Number(env.META_ADS_SYNC_INTERVAL_MS);
  const hinted = Boolean(token) || Boolean(String(env.META_ADS_ACCOUNT_ID ?? "").trim());
  const configured = token.length >= MIN_TOKEN_LENGTH && Boolean(accountId);
  const intervalMs = Number.isFinite(intervalParsed) && intervalParsed >= META_ADS_MIN_INTERVAL_MS
    ? Math.floor(intervalParsed)
    : META_ADS_DEFAULT_INTERVAL_MS;
  return {
    configured,
    autoSync: configured && !flagOff(env.META_ADS_AUTO_SYNC),
    hinted,
    token: configured ? token : "",
    accountId: configured ? accountId : null,
    lookbackDays: clampLookback(lookbackParsed),
    intervalMs,
  };
}

/** Com a conta direta configurada, o pull antigo da Yury não roda. */
export function yuryMetaAdsPullEnabled(env: NodeJS.ProcessEnv): boolean {
  if (readMetaAdsSettings(env).configured) return false;
  return Boolean(String(env.YURY_META_ADS_SYNC_TOKEN ?? "").trim());
}

export function marketingSpendJob(env: NodeJS.ProcessEnv): "meta" | "yury" {
  return readMetaAdsSettings(env).configured ? "meta" : "yury";
}

export function metaAdAccountUrl(accountId: string): string {
  const params = new URLSearchParams({ fields: "name,currency,timezone_name" });
  return `https://graph.facebook.com/${META_GRAPH_VERSION}/act_${accountId}?${params.toString()}`;
}

export function metaInsightsUrl(accountId: string, since: string, until: string): string {
  const params = new URLSearchParams({
    fields: "spend,date_start,date_stop",
    level: "account",
    time_increment: "1",
    limit: "100",
    time_range: JSON.stringify({ since, until }),
  });
  return `https://graph.facebook.com/${META_GRAPH_VERSION}/act_${accountId}/insights?${params.toString()}`;
}

export function safeMetaNextUrl(next: unknown): string | null {
  const raw = String(next ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== "graph.facebook.com") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function redactMetaSecret(value: string): string {
  return value
    .replace(/access_token=[^&\s]+/gi, "access_token=***")
    .replace(/Bearer\s+\S+/gi, "Bearer ***");
}

export function metaGraphErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const message = String((body as { error?: { message?: unknown } }).error?.message ?? "").trim();
  if (!message) return null;
  return redactMetaSecret(message).slice(0, 300);
}

export function parseMetaAdAccount(body: unknown): { name: string | null; currency: string | null; timezoneName: string | null } {
  if (!body || typeof body !== "object") return { name: null, currency: null, timezoneName: null };
  const record = body as Record<string, unknown>;
  const name = String(record.name ?? "").trim();
  const currency = String(record.currency ?? "").trim().toUpperCase();
  const timezoneName = String(record.timezone_name ?? "").trim();
  return {
    name: name || null,
    currency: currency || null,
    timezoneName: timezoneName || null,
  };
}

export function parseMetaInsightsPage(body: unknown): { rows: unknown[]; nextUrl: string | null } | "invalid" | "unsafe_next" {
  if (!body || typeof body !== "object") return "invalid";
  const record = body as { data?: unknown; paging?: { next?: unknown }; error?: unknown };
  if (record.error) return "invalid";
  if (!Array.isArray(record.data)) return "invalid";
  const nextRaw = record.paging?.next;
  if (nextRaw == null || String(nextRaw).trim() === "") return { rows: record.data, nextUrl: null };
  const nextUrl = safeMetaNextUrl(nextRaw);
  if (!nextUrl) return "unsafe_next";
  return { rows: record.data, nextUrl };
}

export function parseSpendAmount(raw: unknown): number | null {
  const text = String(raw ?? "").trim().replace(",", ".");
  if (!text) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100) / 100;
}

/** A Graph pode repetir o dia. Fica um valor só: o último. */
export function parseMetaInsightRows(rows: unknown[]): Array<{ day: string; amount: number }> {
  const byDay = new Map<string, number>();
  const order: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const day = String(record.date_start ?? "").trim();
    const stop = String(record.date_stop ?? "").trim();
    if (!isIsoDate(day) || day !== stop) continue;
    const amount = parseSpendAmount(record.spend);
    if (amount === null) continue;
    if (!byDay.has(day)) order.push(day);
    byDay.set(day, amount);
  }
  return order.map((day) => ({ day, amount: byDay.get(day)! }));
}

export function metaAdsNote(accountId: string, accountName: string | null): string {
  const name = String(accountName ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const label = name ? `${name} (act_${accountId})` : `act_${accountId}`;
  return `Facebook Ads · ${label}`;
}

export function expensePeriodForDay(day: string): { expenseDate: Date; expenseStartDate: Date; expenseEndDate: Date } | null {
  if (!isIsoDate(day)) return null;
  const expenseStartDate = new Date(`${day}T00:00:00.000-03:00`);
  const expenseEndDate = new Date(`${day}T23:59:59.000-03:00`);
  if (Number.isNaN(expenseStartDate.getTime()) || Number.isNaN(expenseEndDate.getTime())) return null;
  return { expenseDate: expenseStartDate, expenseStartDate, expenseEndDate };
}

export type MetaAdsExistingExpense = {
  id: string;
  tenantId: string | null;
  sellerCode?: string | null;
  amount: string | number;
  channel: string;
  note: string | null;
  expenseStartDate: Date | null;
  expenseEndDate: Date | null;
};

export type MetaAdsWrite = {
  op: "insert" | "update";
  id: string;
  day: string;
  amount: string;
  expenseDate: Date;
  expenseStartDate: Date;
  expenseEndDate: Date;
  channel: string;
  note: string;
  tenantId: string;
};

export type MetaAdsSyncPlan = {
  writes: MetaAdsWrite[];
  deleteIds: string[];
  unchanged: number;
};

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

function moneyText(amount: number): string | null {
  const cents = Math.round(amount * 100);
  if (!Number.isFinite(cents) || cents < 0) return null;
  return (cents / 100).toFixed(2);
}

function rowBelongsToStore(row: MetaAdsExistingExpense, tenantId: string): boolean {
  const value = String(row.tenantId ?? "").trim();
  return value === "" || value === tenantId;
}

function sameAutomaticRow(
  existing: MetaAdsExistingExpense,
  next: { day: string; amount: string; channel: string; note: string; tenantId: string },
): boolean {
  const tenant = String(existing.tenantId ?? "").trim();
  const seller = String(existing.sellerCode ?? "").trim();
  const startDay = existing.expenseStartDate ? saoPauloCalendarDay(existing.expenseStartDate) : "";
  const endDay = existing.expenseEndDate ? saoPauloCalendarDay(existing.expenseEndDate) : "";
  const stored = moneyText(Number(existing.amount));
  return stored === next.amount
    && existing.channel === next.channel
    && (existing.note ?? "") === next.note
    && seller === ""
    && tenant === next.tenantId
    && startDay === next.day
    && endDay === next.day;
}

/**
 * Um dia da janela vira no máximo uma linha nova.
 * `yury-meta-ads:AAAA-MM-DD` do mesmo dia sai e fica o id `meta-ads-{conta}-AAAA-MM-DD`.
 * Zero apaga só essas linhas automáticas. Outro tenant e lançamento manual ficam.
 */
export function buildMetaAdsSyncPlan(input: {
  accountId: string;
  tenantId?: string;
  since: string;
  until: string;
  note: string;
  spends: Array<{ day: string; amount: number }>;
  existing: MetaAdsExistingExpense[];
}): MetaAdsSyncPlan {
  const tenantId = input.tenantId || META_ADS_STORE_TENANT_ID;
  const byId = new Map<string, MetaAdsExistingExpense>();
  for (const row of input.existing) byId.set(row.id, row);

  const spends = new Map<string, number>();
  for (const row of input.spends) {
    if (!isIsoDate(row.day) || row.day < input.since || row.day > input.until) continue;
    spends.set(row.day, row.amount);
  }

  const writes: MetaAdsWrite[] = [];
  const deleteIds: string[] = [];
  let unchanged = 0;

  for (const day of eachCalendarDay(input.since, input.until)) {
    const newId = directMetaAdsExpenseId(input.accountId, day);
    const legacyId = legacyYuryMetaAdsExpenseId(day);
    const newRow = byId.get(newId) ?? null;
    const legacyRow = byId.get(legacyId) ?? null;
    if (newRow && !rowBelongsToStore(newRow, tenantId)) continue;

    const amount = moneyText(spends.get(day) ?? 0);
    if (!amount || amount === "0.00") {
      if (newRow && rowBelongsToStore(newRow, tenantId)) deleteIds.push(newId);
      if (legacyRow && rowBelongsToStore(legacyRow, tenantId) && legacyId !== newId) deleteIds.push(legacyId);
      continue;
    }

    const period = expensePeriodForDay(day);
    if (!period) continue;
    const next = { day, amount, channel: META_ADS_CHANNEL, note: input.note, tenantId };
    if (!newRow) {
      writes.push({
        op: "insert",
        id: newId,
        ...period,
        ...next,
      });
    } else if (!sameAutomaticRow(newRow, next)) {
      writes.push({
        op: "update",
        id: newId,
        ...period,
        ...next,
      });
    } else {
      unchanged += 1;
    }
    if (legacyRow && rowBelongsToStore(legacyRow, tenantId)) deleteIds.push(legacyId);
  }

  return { writes, deleteIds, unchanged };
}

async function readMetaJson(url: string, token: string, fetchImpl: MetaFetch): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new MetaAdsRequestError("Não foi possível ler o gasto na Meta.");
  }

  const text = await response.text();
  if (response.status === 401 || response.status === 403) {
    throw new MetaAdsRequestError("A Meta recusou o acesso.");
  }

  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      throw new MetaAdsRequestError("A Meta devolveu um JSON inválido.");
    }
  } else {
    throw new MetaAdsRequestError("A Meta devolveu um JSON inválido.");
  }

  const graphMessage = metaGraphErrorMessage(body);
  if (!response.ok || graphMessage) {
    throw new MetaAdsRequestError(graphMessage || `A Meta respondeu HTTP ${response.status}.`);
  }
  return body;
}

export async function loadMetaDailySpend(input: {
  accountId: string;
  token: string;
  since: string;
  until: string;
  fetchImpl?: MetaFetch;
}): Promise<{ accountName: string | null; spends: Array<{ day: string; amount: number }> }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const account = parseMetaAdAccount(await readMetaJson(metaAdAccountUrl(input.accountId), input.token, fetchImpl));
  if (account.currency !== "BRL") {
    throw new MetaAdsRequestError(account.currency
      ? `A conta está em ${account.currency}. O painel só grava gasto em BRL.`
      : "A Meta não informou a moeda da conta.");
  }
  if (account.timezoneName !== "America/Sao_Paulo") {
    throw new MetaAdsRequestError(account.timezoneName
      ? `A conta está no fuso ${account.timezoneName}. Ajuste para América/São Paulo no Gerenciador.`
      : "A Meta não informou o fuso da conta.");
  }

  let url: string | null = metaInsightsUrl(input.accountId, input.since, input.until);
  const seen = new Set<string>();
  const rows: unknown[] = [];
  for (let page = 0; page < MAX_INSIGHT_PAGES && url; page += 1) {
    if (seen.has(url)) throw new MetaAdsRequestError("A Meta repetiu a mesma página de gastos.");
    seen.add(url);
    const body = await readMetaJson(url, input.token, fetchImpl);
    const parsed = parseMetaInsightsPage(body);
    if (parsed === "invalid") throw new MetaAdsRequestError("A Meta devolveu um JSON inválido.");
    if (parsed === "unsafe_next") throw new MetaAdsRequestError("A Meta devolveu uma página fora do graph.facebook.com.");
    rows.push(...parsed.rows);
    url = parsed.nextUrl;
  }
  if (url) throw new MetaAdsRequestError("A Meta não entregou todas as páginas de gastos.");
  return { accountName: account.name, spends: parseMetaInsightRows(rows) };
}

export type MetaAdsPull =
  | {
    ok: true;
    accountId: string;
    since: string;
    until: string;
    note: string;
    spends: Array<{ day: string; amount: number }>;
    accountIdMasked: string;
  }
  | { ok: false; message: string; accountIdMasked: string | null };

export async function pullMetaAdsSpend(input: {
  settings: MetaAdsSettings;
  todayYmd: string;
  fetchImpl?: MetaFetch;
  log?: (message: string) => void;
}): Promise<MetaAdsPull> {
  const settings = input.settings;
  const accountIdMasked = settings.accountId ? maskMetaAdAccountId(settings.accountId) : null;
  const write = input.log ?? ((message: string) => {
    console.error("[Meta Ads]", message);
  });
  if (!settings.configured || !settings.accountId || !settings.token) {
    return { ok: false, message: "Conta de anúncio não configurada no servidor.", accountIdMasked };
  }
  const window = metaAdsSyncWindow(input.todayYmd, settings.lookbackDays);
  try {
    const loaded = await loadMetaDailySpend({
      accountId: settings.accountId,
      token: settings.token,
      since: window.since,
      until: window.until,
      fetchImpl: input.fetchImpl,
    });
    return {
      ok: true,
      accountId: settings.accountId,
      since: window.since,
      until: window.until,
      note: metaAdsNote(settings.accountId, loaded.accountName),
      spends: loaded.spends,
      accountIdMasked: maskMetaAdAccountId(settings.accountId),
    };
  } catch (err) {
    const message = redactMetaSecret(err instanceof MetaAdsRequestError
      ? err.message
      : "Não foi possível ler o gasto na Meta.");
    write(message);
    return { ok: false, message, accountIdMasked };
  }
}
