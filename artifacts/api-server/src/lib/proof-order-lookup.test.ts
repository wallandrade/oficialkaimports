import assert from "node:assert/strict";
import test from "node:test";

import {
  parseProofOrderNumberParam,
  proofOrderLookupResponse,
  proofOrderPayload,
} from "./proof-order-lookup";

test("número do pedido na URL: só inteiro positivo", () => {
  assert.equal(parseProofOrderNumberParam("3379"), 3379);
  assert.equal(parseProofOrderNumberParam(" 12 "), 12);
  assert.equal(parseProofOrderNumberParam("0"), null);
  assert.equal(parseProofOrderNumberParam("-3"), null);
  assert.equal(parseProofOrderNumberParam("33a"), null);
  assert.equal(parseProofOrderNumberParam("1 OR 1=1"), null);
  assert.equal(parseProofOrderNumberParam(undefined), null);
});

test("resposta: só os campos da conferência", () => {
  const row = {
    id: "o1",
    orderNumber: 3379,
    status: "pending",
    total: "150.50",
    clientName: " Ana ",
    createdAt: new Date("2026-12-20T10:00:00.000Z"),
  };
  assert.deepEqual(proofOrderPayload(row), {
    id: "o1",
    orderNumber: 3379,
    status: "pending",
    total: 150.5,
    clientName: "Ana",
    createdAt: "2026-12-20T10:00:00.000Z",
  });
  assert.deepEqual(Object.keys(proofOrderLookupResponse([row]).body), ["order"]);
});

test("nenhum, um ou dois pedidos com o número", () => {
  assert.deepEqual(proofOrderLookupResponse([]), { status: 404, body: { error: "NOT_FOUND" } });
  const row = { id: "o1", orderNumber: 1, status: "paid", total: 10, clientName: null, createdAt: null };
  assert.equal(proofOrderLookupResponse([row]).status, 200);
  assert.deepEqual(proofOrderLookupResponse([row, { ...row, id: "o2" }]), { status: 409, body: { error: "AMBIGUOUS_ORDER_NUMBER" } });
  assert.equal(proofOrderLookupResponse([{ ...row, orderNumber: null }]).status, 404);
});
