/** Regras puras da resposta automática dos disparos. Sem banco e sem Z-API. */

import { timingSafeEqual } from "node:crypto";
import { inboundTypeShouldIgnore } from "./whatsapp-notices";
import {
  CAMPAIGN_MESSAGE_MAX,
  campaignInstanceKey,
  normalizeCampaignPhone,
  randomDelayMs,
  type CampaignInstanceKey,
} from "./whatsapp-campaign-core";

export const CAMPAIGN_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const CAMPAIGN_REPLY_SNIPPET_MAX = 280;
export const CAMPAIGN_AUTO_REPLY_DELAY_MIN_SECONDS = 5;
export const CAMPAIGN_AUTO_REPLY_DELAY_MAX_SECONDS = 20;
export const CAMPAIGN_AUTO_REPLY_STALE_MS = 2 * 60 * 1000;
export const CAMPAIGN_WEBHOOK_SECRET_ENV = "ZAPI_CAMPAIGN_WEBHOOK_SECRET";
export const CAMPAIGN_WEBHOOK_HEADER = "x-zapi-campaign-webhook-secret";

export const DEFAULT_CAMPAIGN_YES_KEYWORDS = [
  "sim",
  "s",
  "ss",
  "quero",
  "pode",
  "manda",
  "claro",
  "quero sim",
  "pode mandar",
  "ok",
  "👍",
] as const;

export type CampaignReplyKind = "yes" | "other";
export type CampaignAutoReplyStatus =
  | "none"
  | "pending"
  | "sending"
  | "sent"
  | "failed"
  | "skipped"
  | "skipped_disabled"
  | "waiting_text";

export type CampaignAutoReplyConfig = {
  enabled: boolean;
  message: string;
  keywords: string[];
};

export type CampaignInboundIgnore =
  | "from_me"
  | "group"
  | "newsletter"
  | "status"
  | "not_received"
  | "non_text"
  | "no_phone"
  | "wrong_instance";

export type CampaignInboundParsed =
  | { ignore: CampaignInboundIgnore }
  | {
    ignore: null;
    phone: string;
    text: string;
    messageId: string | null;
    instanceId: string | null;
  };

export type CampaignReplyCandidate = {
  campaignId: string;
  recipientId: string;
  tenantId: string;
  phone: string;
  name: string | null;
  instanceKey: CampaignInstanceKey;
  sentAt: number;
  autoReplyEnabled: boolean;
  autoReplyMessage: string;
  autoReplyKeywords: string[];
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function clip(value: string, max: number): string {
  return value.trim().slice(0, max);
}

export function defaultCampaignYesKeywords(): string[] {
  return [...DEFAULT_CAMPAIGN_YES_KEYWORDS];
}

export function parseCampaignYesKeywords(raw: unknown): string[] {
  const source = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ""))
    : String(raw ?? "").split(/[,;\n]+/);
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const part of source) {
    const keyword = part.trim().replace(/\s+/g, " ");
    if (!keyword) continue;
    const key = normalizeCampaignReplyText(keyword) || keyword;
    if (seen.has(key)) continue;
    seen.add(key);
    keywords.push(keyword.slice(0, 40));
    if (keywords.length >= 40) break;
  }
  return keywords.length ? keywords : defaultCampaignYesKeywords();
}

export function serializeCampaignYesKeywords(keywords: string[]): string {
  return parseCampaignYesKeywords(keywords).join(", ");
}

export function normalizeCampaignAutoReply(input: {
  enabled?: unknown;
  message?: unknown;
  keywords?: unknown;
} | null | undefined): CampaignAutoReplyConfig {
  const enabled = input?.enabled === true || input?.enabled === 1 || input?.enabled === "1" || input?.enabled === "true";
  const message = String(input?.message ?? "").trim().slice(0, CAMPAIGN_MESSAGE_MAX);
  return {
    enabled,
    message,
    keywords: parseCampaignYesKeywords(input?.keywords),
  };
}

export function stripCampaignReplyAccents(value: string): string {
  return String(value || "").normalize("NFD").replace(/\p{M}/gu, "");
}

/** Minúsculas, sem acento, sem pontuação/emoji, espaços colapsados. */
export function normalizeCampaignReplyText(value: string): string {
  return stripCampaignReplyAccents(String(value || ""))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isLetterOrDigit(value: string): boolean {
  return value !== "" && /[\p{L}\p{N}]/u.test(value);
}

function startsWithWholeKeyword(message: string, keyword: string): boolean {
  if (!keyword) return false;
  if (message === keyword) return true;
  if (!message.startsWith(keyword)) return false;
  const next = message.charAt(keyword.length);
  return next === "" || !isLetterOrDigit(next);
}

export function isCampaignNegativeReply(text: string): boolean {
  const normalized = normalizeCampaignReplyText(text);
  if (!normalized) return false;
  const negatives = ["nao", "n", "nop", "negativo", "nunca", "agora nao"];
  return negatives.some((item) => normalized === item || normalized.startsWith(`${item} `));
}

function emojiKeywordMatches(raw: string, keyword: string): boolean {
  const compact = String(raw || "").replace(/\s+/g, "");
  const key = String(keyword || "").replace(/\s+/g, "");
  if (!key) return false;
  if (compact === key) return true;
  if (!compact.startsWith(key)) return false;
  const next = compact.charAt(key.length);
  return next === "" || !isLetterOrDigit(next);
}

export function messageMatchesYesKeyword(text: string, keywords: readonly string[] = DEFAULT_CAMPAIGN_YES_KEYWORDS): boolean {
  if (isCampaignNegativeReply(text)) return false;
  const raw = String(text || "").trim();
  if (!raw) return false;
  const normalized = normalizeCampaignReplyText(raw);
  const ordered = [...keywords].sort((left, right) => {
    const leftKey = normalizeCampaignReplyText(left) || left;
    const rightKey = normalizeCampaignReplyText(right) || right;
    return rightKey.length - leftKey.length;
  });
  for (const keyword of ordered) {
    const trimmed = String(keyword || "").trim();
    if (!trimmed) continue;
    const key = normalizeCampaignReplyText(trimmed);
    if (!key) {
      if (emojiKeywordMatches(raw, trimmed)) return true;
      continue;
    }
    if (normalized && startsWithWholeKeyword(normalized, key)) return true;
  }
  return false;
}

export function classifyCampaignReply(text: string, keywords: readonly string[]): CampaignReplyKind {
  return messageMatchesYesKeyword(text, keywords) ? "yes" : "other";
}

export function campaignReplySnippet(text: string): string {
  return clip(String(text || "").replace(/\s+/g, " "), CAMPAIGN_REPLY_SNIPPET_MAX);
}

function digitsFromWhatsappId(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower.includes("@lid") || lower.includes("@g.us") || lower.includes("status@") || lower.includes("@broadcast")) {
    return "";
  }
  const withoutJid = raw.replace(/@c\.us$/i, "").replace(/@s\.whatsapp\.net$/i, "");
  return withoutJid.replace(/\D/g, "").replace(/^0+/, "");
}

/** Variantes com e sem o 9 depois do DDD, sempre com 55 quando o número é brasileiro. */
export function campaignPhoneVariants(raw: unknown): string[] {
  const digits = digitsFromWhatsappId(raw);
  if (!digits) return [];
  const variants = new Set<string>();
  const normalized = normalizeCampaignPhone(digits);
  const base = normalized.ok ? normalized.phone : (
    digits.startsWith("55") && (digits.length === 12 || digits.length === 13) ? digits : ""
  );
  if (!base) {
    if (digits.length === 10 || digits.length === 11) {
      return campaignPhoneVariants(`55${digits}`);
    }
    return [];
  }
  variants.add(base);
  if (base.startsWith("55") && base.length === 13 && base[4] === "9") {
    variants.add(`${base.slice(0, 4)}${base.slice(5)}`);
  }
  if (base.startsWith("55") && base.length === 12) {
    variants.add(`${base.slice(0, 4)}9${base.slice(4)}`);
  }
  return [...variants];
}

export function campaignPhonesMatch(left: unknown, right: unknown): boolean {
  const keys = new Set(campaignPhoneVariants(left));
  if (keys.size === 0) return false;
  return campaignPhoneVariants(right).some((item) => keys.has(item));
}

export function readCampaignInboundPhone(body: Record<string, unknown>): string | null {
  const candidates = [
    body.phone,
    body.chatId,
    body.from,
    body.senderPhone,
    body.participantPhone,
    body.chatLid,
  ];
  for (const candidate of candidates) {
    const variants = campaignPhoneVariants(candidate);
    if (variants[0]) return variants[0];
  }
  return null;
}

export function readCampaignInboundText(body: Record<string, unknown>): string {
  const text = asRecord(body.text);
  if (typeof text.message === "string" && text.message.trim()) return text.message.trim();
  if (typeof body.message === "string" && body.message.trim()) return body.message.trim();
  return "";
}

export function parseCampaignInbound(
  body: unknown,
  expectedInstanceId?: string | null,
): CampaignInboundParsed {
  const row = asRecord(body);
  if (truthy(row.fromMe)) return { ignore: "from_me" };
  if (truthy(row.isGroup)) return { ignore: "group" };
  if (truthy(row.isNewsletter)) return { ignore: "newsletter" };
  if (truthy(row.isStatusReply)) return { ignore: "status" };
  const type = String(row.type ?? "").trim();
  if (type.toLowerCase().includes("status")) return { ignore: "status" };
  if (inboundTypeShouldIgnore(row.type)) return { ignore: "not_received" };
  const instanceId = String(row.instanceId || "").trim() || null;
  const expected = String(expectedInstanceId || "").trim();
  if (expected && instanceId && instanceId !== expected) return { ignore: "wrong_instance" };
  const text = readCampaignInboundText(row);
  if (!text) return { ignore: "non_text" };
  const phone = readCampaignInboundPhone(row);
  if (!phone) return { ignore: "no_phone" };
  const messageId = String(row.messageId || row.id || "").trim() || null;
  return { ignore: null, phone, text, messageId, instanceId };
}

export function campaignWebhookSecret(env: NodeJS.ProcessEnv = process.env): string {
  return String(env[CAMPAIGN_WEBHOOK_SECRET_ENV] || "").trim();
}

export function campaignWebhookSecretsMatch(expected: string, provided: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function readCampaignWebhookSecret(input: {
  pathSecret?: unknown;
  headerSecret?: unknown;
}): string {
  const header = String(input.headerSecret || "").trim();
  if (header) return header;
  return String(input.pathSecret || "").trim();
}

export function authorizeCampaignWebhook(input: {
  env?: NodeJS.ProcessEnv;
  pathSecret?: unknown;
  headerSecret?: unknown;
}): { ok: true } | { ok: false; status: 401 | 503; error: string } {
  const expected = campaignWebhookSecret(input.env ?? process.env);
  if (expected.length < 8) return { ok: false, status: 503, error: "WEBHOOK_NOT_CONFIGURED" };
  const provided = readCampaignWebhookSecret(input);
  if (!campaignWebhookSecretsMatch(expected, provided)) {
    return { ok: false, status: 401, error: "UNAUTHORIZED" };
  }
  return { ok: true };
}

/** TIMESTAMP do MySQL arredonda o segundo; 2 s cobrem esse futuro curto sem abrir fuso. */
export const CAMPAIGN_REPLY_FUTURE_SKEW_MS = 2_000;

export function campaignReplyInsideWindow(sentAt: number, now: number, windowMs = CAMPAIGN_REPLY_WINDOW_MS): boolean {
  if (!Number.isFinite(sentAt) || sentAt <= 0) return false;
  if (sentAt - now > CAMPAIGN_REPLY_FUTURE_SKEW_MS) return false;
  return now - sentAt <= windowMs;
}

export function pickCampaignForReply(
  candidates: CampaignReplyCandidate[],
  inboundPhone: string,
  now: number,
  instanceKey: CampaignInstanceKey = "ka_bot",
): CampaignReplyCandidate | null {
  const matched = candidates
    .filter((item) => item.instanceKey === instanceKey)
    .filter((item) => campaignPhonesMatch(item.phone, inboundPhone))
    .filter((item) => campaignReplyInsideWindow(item.sentAt, now))
    .sort((left, right) => right.sentAt - left.sentAt || right.campaignId.localeCompare(left.campaignId));
  return matched[0] || null;
}

export function campaignAutoReplyDelayMs(random: () => number = Math.random): number {
  return randomDelayMs(
    CAMPAIGN_AUTO_REPLY_DELAY_MIN_SECONDS,
    CAMPAIGN_AUTO_REPLY_DELAY_MAX_SECONDS,
    random,
  );
}

export function campaignAutoReplySupported(instanceKey: string | null | undefined): boolean {
  const key = String(instanceKey || "").trim();
  return key === "ka_bot" || key === "main";
}

export function campaignAutoReplyInstanceId(
  instanceKey: CampaignInstanceKey,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (instanceKey === "main") return String(env.ZAPI_MAIN_INSTANCE_ID || "").trim();
  if (instanceKey === "poly") return String(env.ZAPI_POLY_INSTANCE_ID || "").trim();
  return String(env.ZAPI_KA_BOT_INSTANCE_ID || "").trim();
}

export function campaignAutoReplyReserved(status: string | null | undefined): boolean {
  return status === "pending" || status === "sending" || status === "sent" || status === "failed";
}

export function campaignAutoReplyCanReserve(status: string | null | undefined): boolean {
  return !status || status === "none" || status === "skipped_disabled" || status === "waiting_text" || status === "skipped";
}

export function nextCampaignAutoReplyWaitStatus(input: {
  kind: CampaignReplyKind;
  autoReplyEnabled: boolean;
  autoReplyMessage: string;
  instanceKey: string;
}): CampaignAutoReplyStatus | null {
  if (input.kind !== "yes") return null;
  if (!campaignAutoReplySupported(input.instanceKey)) return null;
  if (!input.autoReplyEnabled) return "skipped_disabled";
  if (!String(input.autoReplyMessage || "").trim()) return "waiting_text";
  return "pending";
}

export function shouldQueueCampaignAutoReply(input: {
  kind: CampaignReplyKind;
  autoReplyEnabled: boolean;
  alreadyClaimed: boolean;
}): boolean {
  return input.kind === "yes" && input.autoReplyEnabled && !input.alreadyClaimed;
}

export function campaignAutoReplyAlreadyClaimed(status: string | null | undefined): boolean {
  return campaignAutoReplyReserved(status);
}

export function campaignAutoReplySaveFound(row: unknown): boolean {
  return Boolean(row && typeof row === "object");
}

export function campaignInstanceFromUnknown(value: unknown): CampaignInstanceKey {
  return campaignInstanceKey(value) || "ka_bot";
}
