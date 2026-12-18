import assert from "node:assert/strict";
import test from "node:test";

import { hashAdminPassword, isLegacyAdminHash, legacyAdminHash, safeEqualText, verifyAdminPassword } from "./admin-password";

test("senha nova vai para scrypt e confere", async () => {
  const record = await hashAdminPassword("senha-de-teste-123");
  assert.match(record.passwordHash, /^scrypt\$32768\$8\$1\$[0-9a-f]{128}$/);
  assert.equal(record.salt.length, 32);
  assert.ok(record.passwordHash.length <= 255);
  assert.deepEqual(await verifyAdminPassword("senha-de-teste-123", record), { ok: true, needsRehash: false });
  assert.deepEqual(await verifyAdminPassword("senha-errada", record), { ok: false, needsRehash: false });
});

test("hash antigo (sha256) ainda entra e pede regravação", async () => {
  const salt = "abcd";
  const record = { passwordHash: legacyAdminHash("antiga", salt), salt };
  assert.ok(isLegacyAdminHash(record.passwordHash));
  assert.deepEqual(await verifyAdminPassword("antiga", record), { ok: true, needsRehash: true });
  assert.deepEqual(await verifyAdminPassword("outra", record), { ok: false, needsRehash: false });
});

test("registro vazio ou estranho nunca confere", async () => {
  assert.equal((await verifyAdminPassword("x", null)).ok, false);
  assert.equal((await verifyAdminPassword("", { passwordHash: "abc", salt: "s" })).ok, false);
  assert.equal((await verifyAdminPassword("x", { passwordHash: "scrypt$1$1$1$00", salt: "s" })).ok, false);
  assert.equal((await verifyAdminPassword("x", { passwordHash: "scrypt$99999999$8$1$00", salt: "s" })).ok, false);
});

test("comparação de texto sem atalho", () => {
  assert.equal(safeEqualText("abc", "abc"), true);
  assert.equal(safeEqualText("abc", "abd"), false);
  assert.equal(safeEqualText("abc", "abcd"), false);
});
