import assert from "node:assert/strict";
import test from "node:test";

import { adminLoginLimitConfigFromEnv, createAdminLoginLimiter } from "./admin-login-limit";

const config = { windowMs: 60_000, blockMs: 120_000, maxPerClientIp: 3, maxPerEdgeIp: 30, maxPerUser: 5, maxEntries: 1000 };

test("trocar o X-Forwarded-For não escapa do limite por usuário", () => {
  const limiter = createAdminLoginLimiter(config);
  const now = 1_000;
  for (let i = 0; i < 5; i++) {
    const keys = { clientIp: `10.0.0.${i}`, edgeIp: "edge", username: "Admin" };
    assert.equal(limiter.check(keys, now).blocked, false);
    limiter.registerFailure(keys, now);
  }
  const next = limiter.check({ clientIp: "10.9.9.9", edgeIp: "edge", username: "admin" }, now);
  assert.equal(next.blocked, true);
  // Outro usuário vindo de IP novo segue livre.
  assert.equal(limiter.check({ clientIp: "10.9.9.9", edgeIp: "edge", username: "outro" }, now).blocked, false);
  // Depois do bloqueio, volta a aceitar.
  assert.equal(limiter.check({ clientIp: "10.9.9.9", edgeIp: "edge", username: "admin" }, now + 120_001).blocked, false);
});

test("mesmo IP tentando vários usuários é barrado pelo IP", () => {
  const limiter = createAdminLoginLimiter(config);
  for (let i = 0; i < 3; i++) limiter.registerFailure({ clientIp: "1.1.1.1", edgeIp: "e", username: `u${i}` }, 0);
  assert.equal(limiter.check({ clientIp: "1.1.1.1", edgeIp: "e", username: "novo" }, 10).blocked, true);
});

test("IP que conectou de fato também conta, com folga maior", () => {
  const limiter = createAdminLoginLimiter(config);
  for (let i = 0; i < 30; i++) limiter.registerFailure({ clientIp: `x${i}`, edgeIp: "edge", username: `u${i}` }, 0);
  assert.equal(limiter.check({ clientIp: "novo", edgeIp: "edge", username: "novo" }, 10).blocked, true);
});

test("login certo limpa a contagem do IP e do usuário", () => {
  const limiter = createAdminLoginLimiter(config);
  const keys = { clientIp: "1.1.1.1", edgeIp: "e", username: "admin" };
  limiter.registerFailure(keys, 0);
  limiter.registerFailure(keys, 0);
  limiter.registerSuccess(keys);
  limiter.registerFailure(keys, 0);
  limiter.registerFailure(keys, 0);
  assert.equal(limiter.check(keys, 0).blocked, false);
});

test("memória tem teto", () => {
  const limiter = createAdminLoginLimiter({ ...config, maxEntries: 50 });
  for (let i = 0; i < 500; i++) limiter.registerFailure({ clientIp: `ip${i}`, edgeIp: "e", username: `u${i}` }, 0);
  assert.ok(limiter.size() <= 50);
});

test("configuração pelas variáveis de ambiente", () => {
  const c = adminLoginLimitConfigFromEnv({ ADMIN_LOGIN_RATE_MAX_ATTEMPTS: "8" } as NodeJS.ProcessEnv);
  assert.equal(c.maxPerClientIp, 8);
  assert.equal(c.maxPerEdgeIp, 160);
  assert.equal(c.maxPerUser, 10);
  assert.equal(adminLoginLimitConfigFromEnv({ RL_EDGE_MULTIPLIER: "0" } as NodeJS.ProcessEnv).maxPerEdgeIp, 0);
});
