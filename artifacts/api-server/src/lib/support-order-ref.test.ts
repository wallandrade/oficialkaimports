import assert from "node:assert/strict";
import test from "node:test";

import { buildSupportOrderRef, isSupportOrderRef, supportOrderRefMatches } from "./support-order-ref";

const secret = "segredo-de-teste";
const input = { tenantId: "tenant_loja1", orderId: "ord_123", cpf: "12345678901" };

test("a referência não contém o id do pedido", () => {
  const ref = buildSupportOrderRef(secret, input);
  assert.ok(isSupportOrderRef(ref));
  assert.ok(!ref.includes("ord_123"));
});

test("a referência só vale para o mesmo pedido, CPF e loja", () => {
  const ref = buildSupportOrderRef(secret, input);
  assert.equal(supportOrderRefMatches(secret, ref, input), true);
  assert.equal(supportOrderRefMatches(secret, ref, { ...input, cpf: "12345678900" }), false);
  assert.equal(supportOrderRefMatches(secret, ref, { ...input, orderId: "ord_124" }), false);
  assert.equal(supportOrderRefMatches(secret, ref, { ...input, tenantId: "outra" }), false);
  assert.equal(supportOrderRefMatches("outro-segredo", ref, input), false);
});

test("um id comum não é tratado como referência", () => {
  assert.equal(isSupportOrderRef("ord_123"), false);
  assert.equal(isSupportOrderRef("r_"), false);
});
