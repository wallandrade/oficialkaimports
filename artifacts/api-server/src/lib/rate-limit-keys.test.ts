import assert from "node:assert/strict";
import test from "node:test";

import { edgeRateMax, forwardedClientIp, normalizeRatePath, parseEdgeMultiplier } from "./rate-limit-keys";

test("caminho com maiúsculas, barra no fim ou barra dupla cai na mesma regra", () => {
  assert.equal(normalizeRatePath("/api/Checkout/PIX/"), "/api/checkout/pix");
  assert.equal(normalizeRatePath("/api//orders//"), "/api/orders");
  assert.equal(normalizeRatePath("/"), "/");
  assert.equal(normalizeRatePath(""), "/");
});

test("IP informado pela loja é o primeiro do X-Forwarded-For", () => {
  assert.equal(forwardedClientIp("1.1.1.1, 2.2.2.2", "3.3.3.3"), "1.1.1.1");
  assert.equal(forwardedClientIp("", "3.3.3.3"), "3.3.3.3");
  assert.equal(forwardedClientIp(undefined, undefined), "unknown");
});

test("segunda contagem é mais larga e pode ser desligada", () => {
  assert.equal(edgeRateMax(40, 20), 800);
  assert.equal(edgeRateMax(12, 0.5), 6);
  assert.equal(edgeRateMax(40, 0), 0);
  assert.equal(parseEdgeMultiplier(undefined), 20);
  assert.equal(parseEdgeMultiplier("5"), 5);
  assert.equal(parseEdgeMultiplier("0"), 0);
  assert.equal(parseEdgeMultiplier("abc"), 20);
});
