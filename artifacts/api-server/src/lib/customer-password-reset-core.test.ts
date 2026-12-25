import assert from "node:assert/strict";
import test from "node:test";

import {
  PASSWORD_RESET_RESEND_COOLDOWN_MS,
  PASSWORD_RESET_TTL_MS,
  buildPasswordResetEmail,
  buildPasswordResetLink,
  generatePasswordResetToken,
  hashPasswordResetToken,
  isPasswordResetUsable,
  isWellFormedResetToken,
  isWithinResendCooldown,
  normalizeResetEmail,
  validateNewPassword,
} from "./customer-password-reset-core";
import { createAdminLoginLimiter } from "./admin-login-limit";
import { resolveStoreTenantId } from "./tenant-store-scope";

const NOW = Date.UTC(2026, 11, 25, 14, 0, 0);
const resolve = (value: string | null | undefined) => resolveStoreTenantId(value);

test("token é aleatório, bem formado, e o banco guarda só o hash", () => {
  const a = generatePasswordResetToken();
  const b = generatePasswordResetToken();
  assert.notEqual(a, b);
  assert.equal(isWellFormedResetToken(a), true);
  assert.equal(a.length >= 43, true);
  const hash = hashPasswordResetToken(a);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, a);
  assert.equal(hashPasswordResetToken(a), hash);
  assert.notEqual(hashPasswordResetToken(b), hash);
});

test("token mal formado é recusado sem ir ao banco", () => {
  for (const bad of [undefined, null, 123, "", "curto", "a".repeat(200), "abc def ghi jkl mno pqr stu vwx yz12", "<script>".repeat(5)]) {
    assert.equal(isWellFormedResetToken(bad), false, String(bad));
  }
});

test("e-mail é normalizado e validado", () => {
  assert.equal(normalizeResetEmail("  Cliente@Email.COM "), "cliente@email.com");
  assert.equal(normalizeResetEmail("sem-arroba"), null);
  assert.equal(normalizeResetEmail(""), null);
  assert.equal(normalizeResetEmail(undefined), null);
  assert.equal(normalizeResetEmail(`${"a".repeat(250)}@x.com`), null);
});

test("senha nova: mínimo 8, teto 200", () => {
  assert.equal(validateNewPassword("1234567").ok, false);
  assert.equal(validateNewPassword(12345678).ok, false);
  assert.equal(validateNewPassword("12345678").ok, true);
  assert.equal(validateNewPassword("x".repeat(200)).ok, true);
  assert.equal(validateNewPassword("x".repeat(201)).ok, false);
});

test("link usa o fragmento, que não vai ao servidor nem no Referer", () => {
  const link = buildPasswordResetLink("https://www.ka-imports.com/", "abc_DEF-123");
  assert.equal(link, "https://www.ka-imports.com/recuperar-senha#token=abc_DEF-123");
  assert.equal(new URL(link).search, "");
});

test("link vale até vencer, uma vez só e só na mesma loja", () => {
  const fresh = { tenantId: "tenant_loja1", expiresAt: new Date(NOW + PASSWORD_RESET_TTL_MS), usedAt: null };
  assert.equal(isPasswordResetUsable(fresh, "tenant_loja1", NOW, resolve), true);
  // Linha antiga sem loja conta como loja principal.
  assert.equal(isPasswordResetUsable({ ...fresh, tenantId: null }, "tenant_loja1", NOW, resolve), true);
  assert.equal(isPasswordResetUsable(fresh, "tenant_filial", NOW, resolve), false);
  assert.equal(isPasswordResetUsable({ ...fresh, usedAt: new Date(NOW - 1000) }, "tenant_loja1", NOW, resolve), false);
  assert.equal(isPasswordResetUsable({ ...fresh, expiresAt: new Date(NOW) }, "tenant_loja1", NOW, resolve), false);
  assert.equal(isPasswordResetUsable({ ...fresh, expiresAt: null }, "tenant_loja1", NOW, resolve), false);
  assert.equal(isPasswordResetUsable(null, "tenant_loja1", NOW, resolve), false);
  assert.equal(PASSWORD_RESET_TTL_MS, 30 * 60 * 1000);
});

test("pedido repetido em menos de 1 minuto não manda outro e-mail", () => {
  assert.equal(isWithinResendCooldown(new Date(NOW - 10_000), NOW), true);
  assert.equal(isWithinResendCooldown(new Date(NOW - PASSWORD_RESET_RESEND_COOLDOWN_MS), NOW), false);
  assert.equal(isWithinResendCooldown(null, NOW), false);
});

test("e-mail escapa o nome do cliente e leva o link", () => {
  const link = "https://www.ka-imports.com/recuperar-senha#token=abc";
  const email = buildPasswordResetEmail({ customerName: "<b>Ana</b> Souza", storeName: "Ka Imports", link });
  assert.equal(email.htmlContent.includes("<b>Ana</b>"), false);
  assert.equal(email.htmlContent.includes("&lt;b&gt;Ana&lt;/b&gt;"), true);
  assert.equal(email.htmlContent.includes(`href="${link}"`), true);
  assert.equal(email.textContent.includes(link), true);
  assert.match(email.subject, /Ka Imports/);
  assert.match(email.textContent, /30 minutos/);
});

test("limite do pedido: 3 por e-mail e 5 por IP em 15 minutos", () => {
  const limiter = createAdminLoginLimiter({
    windowMs: 15 * 60 * 1000,
    blockMs: 15 * 60 * 1000,
    maxPerClientIp: 5,
    maxPerEdgeIp: 100,
    maxPerUser: 3,
    maxEntries: 1000,
  });
  const keys = { clientIp: "1.1.1.1", edgeIp: "9.9.9.9", username: "tenant_loja1:ana@x.com" };
  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.check(keys, NOW).blocked, false);
    limiter.registerFailure(keys, NOW);
  }
  assert.equal(limiter.check(keys, NOW).blocked, true);
  // Outro e-mail pelo mesmo IP ainda passa até o limite do IP.
  const other = { ...keys, username: "tenant_loja1:bia@x.com" };
  assert.equal(limiter.check(other, NOW).blocked, false);
  limiter.registerFailure(other, NOW);
  limiter.registerFailure(other, NOW);
  assert.equal(limiter.check({ ...keys, username: "tenant_loja1:caio@x.com" }, NOW).blocked, true);
  assert.equal(limiter.check(keys, NOW + 16 * 60 * 1000).blocked, false);
});
