/**
 * Recuperação de senha do cliente da loja ("esqueci a senha").
 * Partes sem banco e sem rede, para testar.
 *
 * - O token vai só no link do e-mail. No banco fica o SHA-256 dele.
 * - O link vale 30 minutos e uma vez só.
 * - O link usa o fragmento (#token=...), que o navegador não manda ao servidor
 *   nem no Referer, e a página tira o token da barra assim que abre.
 */
import crypto from "crypto";

export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
/** Um e-mail por conta a cada minuto, mesmo que peçam de novo. */
export const PASSWORD_RESET_RESEND_COOLDOWN_MS = 60 * 1000;
/** Linhas vencidas ou usadas há mais de um dia são apagadas. */
export const PASSWORD_RESET_PURGE_AFTER_MS = 24 * 60 * 60 * 1000;
export const PASSWORD_RESET_PAGE_PATH = "/recuperar-senha";

export const PASSWORD_MIN_LENGTH = 8;
/** Teto para ninguém mandar um texto enorme para o PBKDF2. */
export const PASSWORD_MAX_LENGTH = 200;

/** Resposta igual para e-mail com ou sem conta: não revela quem é cliente. */
export const PASSWORD_RESET_NEUTRAL_MESSAGE =
  "Se existir uma conta com esse e-mail, enviamos um link para criar uma senha nova. Ele vale por 30 minutos. Confira também a caixa de spam.";

export const PASSWORD_RESET_INVALID_LINK_MESSAGE =
  "Este link não vale mais. Peça um novo em \"Esqueci minha senha\".";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function generatePasswordResetToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashPasswordResetToken(token: string): string {
  return crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

export function isWellFormedResetToken(token: unknown): token is string {
  return typeof token === "string" && TOKEN_PATTERN.test(token);
}

export function normalizeResetEmail(value: unknown): string | null {
  const email = String(value ?? "").trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  return email;
}

export function validateNewPassword(value: unknown): { ok: true; password: string } | { ok: false; message: string } {
  const password = typeof value === "string" ? value : "";
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { ok: false, message: `A senha deve ter pelo menos ${PASSWORD_MIN_LENGTH} caracteres.` };
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return { ok: false, message: `A senha pode ter no máximo ${PASSWORD_MAX_LENGTH} caracteres.` };
  }
  return { ok: true, password };
}

export function buildPasswordResetLink(storeBaseUrl: string, token: string): string {
  const base = String(storeBaseUrl || "").trim().replace(/\/+$/, "");
  return `${base}${PASSWORD_RESET_PAGE_PATH}#token=${encodeURIComponent(token)}`;
}

export type PasswordResetRowState = {
  tenantId: string | null;
  expiresAt: Date | string | null;
  usedAt: Date | string | null;
};

function toTime(value: Date | string | null | undefined): number {
  if (!value) return NaN;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : NaN;
}

/** Linha vale se não foi usada, não venceu e é da mesma loja do pedido. */
export function isPasswordResetUsable(
  row: PasswordResetRowState | null | undefined,
  requestTenantId: string,
  now: number,
  resolveTenant: (tenantId: string | null | undefined) => string,
): boolean {
  if (!row) return false;
  if (row.usedAt) return false;
  const expiresAt = toTime(row.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  return resolveTenant(row.tenantId) === resolveTenant(requestTenantId);
}

/** Pedido recente demais para a mesma conta: não manda outro e-mail. */
export function isWithinResendCooldown(lastCreatedAt: Date | string | null | undefined, now: number): boolean {
  const created = toTime(lastCreatedAt);
  if (!Number.isFinite(created)) return false;
  return now - created < PASSWORD_RESET_RESEND_COOLDOWN_MS;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildPasswordResetEmail(input: { customerName: string; storeName: string; link: string }): {
  subject: string;
  htmlContent: string;
  textContent: string;
} {
  const storeName = String(input.storeName || "").trim() || "Ka Imports";
  const firstName = String(input.customerName || "").trim().split(/\s+/)[0] || "";
  const greeting = firstName ? `Olá, ${firstName}!` : "Olá!";
  const subject = `Criar uma senha nova na ${storeName}`;
  const lines = [
    `Recebemos um pedido para criar uma senha nova na sua conta da ${storeName}.`,
    "O link abaixo vale por 30 minutos e só pode ser usado uma vez.",
    "Se não foi você, pode ignorar este e-mail. Sua senha continua a mesma.",
  ];
  const textContent = [greeting, "", lines[0], "", input.link, "", lines[1], lines[2]].join("\n");
  const safeLink = escapeHtml(input.link);
  const htmlContent = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif;color:#171717">`
    + `<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px">`
    + `<p style="font-size:16px;margin:0 0 12px">${escapeHtml(greeting)}</p>`
    + `<p style="font-size:14px;line-height:1.5;margin:0 0 20px">${escapeHtml(lines[0]!)}</p>`
    + `<p style="margin:0 0 20px"><a href="${safeLink}" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:10px;font-size:14px;font-weight:bold">Criar senha nova</a></p>`
    + `<p style="font-size:13px;line-height:1.5;color:#525252;margin:0 0 8px">${escapeHtml(lines[1]!)}</p>`
    + `<p style="font-size:13px;line-height:1.5;color:#525252;margin:0 0 16px">${escapeHtml(lines[2]!)}</p>`
    + `<p style="font-size:12px;line-height:1.5;color:#737373;margin:0;word-break:break-all">Se o botão não abrir, copie este endereço no navegador:<br>${safeLink}</p>`
    + `</div></body></html>`;
  return { subject, htmlContent, textContent };
}
