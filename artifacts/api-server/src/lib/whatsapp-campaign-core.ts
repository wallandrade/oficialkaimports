/** Regras puras dos disparos agendados. Sem banco e sem Z-API. */

export const CAMPAIGN_TZ = "America/Sao_Paulo";
export const CAMPAIGN_BLOCKED_TENANT = "tenant_fh-imports";
export const CAMPAIGN_MESSAGE_MAX = 4096;
export const CAMPAIGN_RECIPIENT_MAX = 5000;
export const CAMPAIGN_STALE_SENDING_MS = 2 * 60 * 1000;

export const CAMPAIGN_DEFAULTS = {
  batchSize: 20,
  batchIntervalMinutes: 60,
  delayMinSeconds: 30,
  delayMaxSeconds: 90,
  windowStart: "08:00",
  windowEnd: "20:00",
  consecutiveFailureThreshold: 5,
} as const;

export type CampaignStatus = "scheduled" | "sending" | "paused" | "completed" | "cancelled";
export type CampaignRecipientStatus = "pending" | "sending" | "sent" | "failed" | "cancelled";
export type CampaignInstanceKey = "ka_bot" | "main" | "poly";

export type CampaignPhoneOk = { ok: true; phone: string };
export type CampaignPhoneFail = { ok: false; reason: string };
export type CampaignPhoneResult = CampaignPhoneOk | CampaignPhoneFail;

export type CampaignContactInput = { phone: string; name?: string | null };
export type CampaignPreviewRow = {
  raw: string;
  phone: string | null;
  name: string | null;
  ok: boolean;
  reason: string | null;
  duplicate: boolean;
};

export type CampaignPreview = {
  total: number;
  valid: number;
  invalid: number;
  duplicates: number;
  rows: CampaignPreviewRow[];
  contacts: Array<{ phone: string; name: string | null }>;
};

export type CampaignPacing = {
  batchSize: number;
  batchIntervalMinutes: number;
  delayMinSeconds: number;
  delayMaxSeconds: number;
  windowStart: string;
  windowEnd: string;
  consecutiveFailureThreshold: number;
};

export type SaoPauloClock = {
  date: string;
  hour: number;
  minute: number;
  minutes: number;
};

const PHONE_HEADERS = new Set(["telefone", "phone", "celular", "numero", "número", "whatsapp", "fone", "tel"]);
const NAME_HEADERS = new Set(["nome", "name", "cliente"]);

export function campaignFeatureEnabled(tenantId: string | null | undefined): boolean {
  return String(tenantId || "").trim() !== CAMPAIGN_BLOCKED_TENANT;
}

export function campaignInstanceKey(value: unknown): CampaignInstanceKey | null {
  const key = String(value || "").trim().toLowerCase();
  if (key === "ka_bot" || key === "main" || key === "poly") return key;
  return null;
}

export function normalizeCampaignPhone(raw: unknown): CampaignPhoneResult {
  const original = String(raw ?? "").trim();
  if (!original) return { ok: false, reason: "vazio" };
  let digits = original.replace(/\D/g, "");
  while (digits.startsWith("0")) digits = digits.slice(1);
  if (!digits) return { ok: false, reason: "sem dígitos" };
  if (!digits.startsWith("55")) {
    if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
    else return { ok: false, reason: "tamanho inválido" };
  }
  if (digits.length !== 12 && digits.length !== 13) return { ok: false, reason: "tamanho inválido" };
  const ddd = Number(digits.slice(2, 4));
  if (!Number.isInteger(ddd) || ddd < 11 || ddd > 99) return { ok: false, reason: "DDD inválido" };
  if (digits.length === 13 && digits[4] !== "9") return { ok: false, reason: "celular sem o 9" };
  return { ok: true, phone: digits };
}

function clipName(value: unknown): string | null {
  const name = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!name) return null;
  return name.slice(0, 120).trim() || null;
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === delimiter) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function detectDelimiter(headerLine: string): string {
  const commas = (headerLine.match(/,/g) || []).length;
  const semis = (headerLine.match(/;/g) || []).length;
  const tabs = (headerLine.match(/\t/g) || []).length;
  if (tabs > commas && tabs > semis) return "\t";
  if (semis > commas) return ";";
  return ",";
}

function headerIndex(cells: string[], names: Set<string>): number {
  return cells.findIndex((cell) => names.has(cell.trim().toLowerCase()));
}

export function parseCampaignTable(rows: string[][]): CampaignContactInput[] {
  if (rows.length === 0) return [];
  const first = rows[0].map((cell) => String(cell || "").trim());
  const phoneCol = headerIndex(first, PHONE_HEADERS);
  const nameCol = headerIndex(first, NAME_HEADERS);
  const hasHeader = phoneCol >= 0 || nameCol >= 0;
  const start = hasHeader ? 1 : 0;
  const phoneIndex = hasHeader && phoneCol >= 0 ? phoneCol : 0;
  const nameIndex = hasHeader ? nameCol : (first.length > 1 ? 1 : -1);
  const contacts: CampaignContactInput[] = [];
  for (let i = start; i < rows.length; i += 1) {
    const row = rows[i] || [];
    const phone = String(row[phoneIndex] ?? "").trim();
    const name = nameIndex >= 0 ? String(row[nameIndex] ?? "").trim() : "";
    if (!phone && !name) continue;
    contacts.push({ phone, name: name || null });
  }
  return contacts;
}

export function campaignBodyHasSource(body: {
  text?: unknown;
  csvText?: unknown;
  fileBase64?: unknown;
}): boolean {
  return Boolean(String(body.text || body.csvText || "").trim() || String(body.fileBase64 || "").trim());
}

export function parseCampaignSource(
  body: {
    text?: unknown;
    csvText?: unknown;
    fileName?: unknown;
    fileBase64?: unknown;
  },
  parseXlsx: (buffer: Buffer) => string[][],
): CampaignContactInput[] {
  const text = String(body.text || body.csvText || "");
  if (text.trim()) return parseCampaignText(text);
  const fileBase64 = String(body.fileBase64 || "");
  const fileName = String(body.fileName || "").toLowerCase();
  if (!fileBase64) return [];
  const buffer = Buffer.from(fileBase64, "base64");
  if (fileName.endsWith(".xlsx")) return parseCampaignTable(parseXlsx(buffer));
  return parseCampaignText(buffer.toString("utf8"));
}

export function parseCampaignText(text: string): CampaignContactInput[] {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const delimiter = detectDelimiter(lines[0]);
  const looksTabular = lines.some((line) => line.includes(delimiter) || PHONE_HEADERS.has(line.toLowerCase()));
  if (!looksTabular) {
    return lines.map((line) => ({ phone: line, name: null }));
  }
  return parseCampaignTable(lines.map((line) => splitCsvLine(line, delimiter)));
}

export function campaignContactsMatch(
  left: Array<{ phone: string; name: string | null }>,
  right: Array<{ phone: string; name: string | null }>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => (
    item.phone === right[index]?.phone
    && (String(item.name || "").trim() || null) === (String(right[index]?.name || "").trim() || null)
  ));
}

export function previewCampaignContacts(inputs: CampaignContactInput[]): CampaignPreview {
  const seen = new Set<string>();
  const rows: CampaignPreviewRow[] = [];
  const contacts: Array<{ phone: string; name: string | null }> = [];
  let invalid = 0;
  let duplicates = 0;
  for (const input of inputs) {
    const raw = String(input.phone || "").trim();
    const name = clipName(input.name);
    const normalized = normalizeCampaignPhone(raw);
    if (!normalized.ok) {
      invalid += 1;
      rows.push({ raw, phone: null, name, ok: false, reason: normalized.reason, duplicate: false });
      continue;
    }
    if (seen.has(normalized.phone)) {
      duplicates += 1;
      rows.push({ raw, phone: normalized.phone, name, ok: false, reason: "duplicado", duplicate: true });
      continue;
    }
    seen.add(normalized.phone);
    contacts.push({ phone: normalized.phone, name });
    rows.push({ raw, phone: normalized.phone, name, ok: true, reason: null, duplicate: false });
  }
  return {
    total: inputs.length,
    valid: contacts.length,
    invalid,
    duplicates,
    rows,
    contacts,
  };
}

export function renderCampaignMessage(template: string, name: string | null | undefined): string {
  const safeName = String(name || "").trim();
  let text = String(template || "").replaceAll("{nome}", safeName);
  text = text.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+,/g, ",").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return "Olá";
  return text.slice(0, CAMPAIGN_MESSAGE_MAX);
}

export function parseClockHm(value: unknown): { hour: number; minute: number } | null {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

export function saoPauloClock(now: Date, timeZone = CAMPAIGN_TZ): SaoPauloClock {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  const hour = Number(parts.hour === "24" ? "0" : parts.hour || "0");
  const minute = Number(parts.minute || "0");
  return {
    date: `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`,
    hour,
    minute,
    minutes: hour * 60 + minute,
  };
}

export function isInsideSendWindow(now: Date, windowStart: string, windowEnd: string): boolean {
  const start = parseClockHm(windowStart);
  const end = parseClockHm(windowEnd);
  if (!start || !end) return false;
  const clock = saoPauloClock(now);
  const startMin = start.hour * 60 + start.minute;
  const endMin = end.hour * 60 + end.minute;
  if (startMin === endMin) return true;
  if (startMin < endMin) return clock.minutes >= startMin && clock.minutes < endMin;
  return clock.minutes >= startMin || clock.minutes < endMin;
}

function zonedLocalToUtc(date: string, hour: number, minute: number, timeZone = CAMPAIGN_TZ): Date {
  const guess = new Date(`${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`);
  const clock = saoPauloClock(guess, timeZone);
  const wanted = hour * 60 + minute;
  const got = clock.minutes;
  let deltaMin = wanted - got;
  if (clock.date > date) deltaMin -= 24 * 60;
  if (clock.date < date) deltaMin += 24 * 60;
  return new Date(guess.getTime() + deltaMin * 60 * 1000);
}

export function nextWindowOpen(now: Date, windowStart: string, windowEnd: string): Date {
  if (isInsideSendWindow(now, windowStart, windowEnd)) return now;
  const start = parseClockHm(windowStart) || { hour: 8, minute: 0 };
  const clock = saoPauloClock(now);
  const startMin = start.hour * 60 + start.minute;
  if (clock.minutes < startMin) {
    return zonedLocalToUtc(clock.date, start.hour, start.minute);
  }
  const next = new Date(zonedLocalToUtc(clock.date, 12, 0).getTime() + 24 * 60 * 60 * 1000);
  const nextClock = saoPauloClock(next);
  return zonedLocalToUtc(nextClock.date, start.hour, start.minute);
}

export function parseSaoPauloDateTime(value: unknown): Date | null {
  const raw = String(value || "").trim();
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (hour > 23 || minute > 59) return null;
  const date = zonedLocalToUtc(match[1], hour, minute);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

export function normalizeCampaignPacing(input: Partial<CampaignPacing> | null | undefined): CampaignPacing {
  const batchSize = clampInt(input?.batchSize, 1, 200, CAMPAIGN_DEFAULTS.batchSize);
  const batchIntervalMinutes = clampInt(input?.batchIntervalMinutes, 1, 24 * 60, CAMPAIGN_DEFAULTS.batchIntervalMinutes);
  let delayMinSeconds = clampInt(input?.delayMinSeconds, 5, 600, CAMPAIGN_DEFAULTS.delayMinSeconds);
  let delayMaxSeconds = clampInt(input?.delayMaxSeconds, 5, 900, CAMPAIGN_DEFAULTS.delayMaxSeconds);
  if (delayMaxSeconds < delayMinSeconds) delayMaxSeconds = delayMinSeconds;
  const windowStart = parseClockHm(input?.windowStart) ? String(input?.windowStart) : CAMPAIGN_DEFAULTS.windowStart;
  const windowEnd = parseClockHm(input?.windowEnd) ? String(input?.windowEnd) : CAMPAIGN_DEFAULTS.windowEnd;
  const consecutiveFailureThreshold = clampInt(
    input?.consecutiveFailureThreshold,
    1,
    50,
    CAMPAIGN_DEFAULTS.consecutiveFailureThreshold,
  );
  return {
    batchSize,
    batchIntervalMinutes,
    delayMinSeconds,
    delayMaxSeconds,
    windowStart: windowStart.padStart(5, "0"),
    windowEnd: windowEnd.padStart(5, "0"),
    consecutiveFailureThreshold,
  };
}

export function randomDelayMs(minSeconds: number, maxSeconds: number, random: () => number = Math.random): number {
  const min = Math.max(0, Math.floor(minSeconds));
  const max = Math.max(min, Math.floor(maxSeconds));
  const span = max - min;
  const pick = min + Math.floor(random() * (span + 1));
  return pick * 1000;
}

export const CAMPAIGN_KA_BOT_PHONE = "5521980666452";
export const CAMPAIGN_MAIN_PHONE = "5535992119139";
export const CAMPAIGN_DISCONNECTED_PAUSE =
  "Pausado: o WhatsApp deste canal está desconectado na Z-API. Reconecte o número e retome o disparo. Os destinatários continuam pendentes.";
export const CAMPAIGN_CONNECTION_RETRY_MS = 15_000;

/** Celular com ou sem o 9 depois do DDD vira a forma com 9. Fixo de 12 dígitos permanece. */
export function canonicalCampaignMobilePhone(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
  if (!digits) return null;
  const withCountry = digits.startsWith("55")
    ? digits
    : (digits.length === 10 || digits.length === 11 ? `55${digits}` : "");
  const normalized = normalizeCampaignPhone(withCountry || digits);
  if (!normalized.ok) return null;
  const phone = normalized.phone;
  if (phone.length === 12 && phone.startsWith("55")) {
    const firstLocal = phone.charAt(4);
    if (firstLocal >= "6" && firstLocal <= "9") return `${phone.slice(0, 4)}9${phone.slice(4)}`;
  }
  return phone;
}

export function campaignPhonesEquivalent(left: unknown, right: unknown): boolean {
  const a = canonicalCampaignMobilePhone(left);
  const b = canonicalCampaignMobilePhone(right);
  return Boolean(a && b && a === b);
}

export function formatCampaignChannelPhone(raw: unknown): string | null {
  const phone = canonicalCampaignMobilePhone(raw);
  if (!phone) return null;
  const local = phone.startsWith("55") ? phone.slice(2) : phone;
  if (local.length === 11) return `${local.slice(0, 2)} ${local.slice(2, 7)}-${local.slice(7)}`;
  if (local.length === 10) return `${local.slice(0, 2)} ${local.slice(2, 6)}-${local.slice(6)}`;
  return local;
}

export function campaignChannelLabel(instanceKey: CampaignInstanceKey, phoneRaw?: unknown): string {
  const formatted = formatCampaignChannelPhone(phoneRaw);
  if (instanceKey === "ka_bot") return formatted ? `Ka bot (${formatted})` : "Ka bot";
  if (instanceKey === "main") return formatted ? `Principal (${formatted})` : "Principal";
  return formatted ? `Poly (${formatted})` : "Poly";
}

export function campaignFallbackPhone(instanceKey: CampaignInstanceKey): string | null {
  if (instanceKey === "ka_bot") return CAMPAIGN_KA_BOT_PHONE;
  if (instanceKey === "main") return CAMPAIGN_MAIN_PHONE;
  return null;
}

export function campaignStatusLabel(status: string): string {
  if (status === "scheduled") return "agendado";
  if (status === "sending") return "enviando";
  if (status === "paused") return "pausado";
  if (status === "completed") return "concluído";
  if (status === "cancelled") return "cancelado";
  return status;
}

export function canPauseCampaign(status: string): boolean {
  return status === "scheduled" || status === "sending";
}

export function canResumeCampaign(status: string): boolean {
  return status === "paused";
}

export function canCancelCampaign(status: string): boolean {
  return status === "scheduled" || status === "sending" || status === "paused";
}

export function canEditCampaign(status: string): boolean {
  return status === "scheduled" || status === "sending" || status === "paused";
}

