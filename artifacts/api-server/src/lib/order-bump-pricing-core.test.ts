import assert from "node:assert/strict";
import test from "node:test";

import { bumpUnitPriceForQuantity, resolveBumpLinePrice, type OrderBumpPricingRow } from "./order-bump-pricing-core";

function bump(partial: Partial<OrderBumpPricingRow>): OrderBumpPricingRow {
  return {
    id: "b1",
    productId: "gatilho",
    offerProductId: "oferta",
    discountType: "percent",
    discountValue: "20",
    buyQuantity: null,
    getQuantity: null,
    tiers: null,
    isActive: true,
    ...partial,
  };
}

const cart = new Set(["gatilho"]);

test("percentual, fixo e leve-pague seguem a conta do checkout", () => {
  assert.equal(bumpUnitPriceForQuantity(bump({ discountType: "percent", discountValue: "20" }), 100, 1), 80);
  assert.equal(bumpUnitPriceForQuantity(bump({ discountType: "fixed", discountValue: "30" }), 100, 1), 70);
  assert.equal(bumpUnitPriceForQuantity(bump({ discountType: "fixed", discountValue: "300" }), 100, 1), 0);
  assert.equal(bumpUnitPriceForQuantity(bump({ discountType: "buy_x_get_y", buyQuantity: 1, getQuantity: 2 }), 100, 2), 50);
});

test("desconto percentual fora da faixa não gera preço negativo", () => {
  assert.equal(bumpUnitPriceForQuantity(bump({ discountType: "percent", discountValue: "150" }), 100, 1), 0);
  assert.equal(bumpUnitPriceForQuantity(bump({ discountType: "percent", discountValue: "-50" }), 100, 1), 100);
});

test("níveis por quantidade só valem para as unidades extras de um nível", () => {
  const tiers = JSON.stringify([{ qty: 2, price: 90 }, { qty: 4, price: 240 }]);
  const row = bump({ discountType: "quantity_tiers", tiers });
  assert.equal(bumpUnitPriceForQuantity(row, 100, 1), 90);
  assert.equal(bumpUnitPriceForQuantity(row, 100, 3), 80);
  assert.equal(bumpUnitPriceForQuantity(row, 100, 2), null);
});

test("quantidade fracionada ou zero não tem preço", () => {
  assert.equal(bumpUnitPriceForQuantity(bump({}), 100, 0.5), null);
  assert.equal(bumpUnitPriceForQuantity(bump({}), 100, 0), null);
});

test("preço enviado igual ao configurado é aceito com o valor do servidor", () => {
  const decision = resolveBumpLinePrice({
    bumps: [bump({})],
    offerProductId: "oferta",
    offerCatalogPrice: 100,
    quantity: 1,
    sentUnitPrice: 80.000001,
    cartProductIds: cart,
  });
  assert.deepEqual(decision, { ok: true, unitPrice: 80, bumpId: "b1" });
});

test("preço enviado menor que o configurado é recusado", () => {
  const decision = resolveBumpLinePrice({
    bumps: [bump({})],
    offerProductId: "oferta",
    offerCatalogPrice: 100,
    quantity: 1,
    sentUnitPrice: 0.01,
    cartProductIds: cart,
  });
  assert.equal(decision.ok, false);
  assert.equal(!decision.ok && decision.reason, "PRICE_MISMATCH");
  assert.equal(!decision.ok && decision.expectedUnitPrice, 80);
});

test("produto sem bump ativo para ele é recusado", () => {
  const base = {
    offerCatalogPrice: 100,
    quantity: 1,
    sentUnitPrice: 80,
    cartProductIds: cart,
  };
  const outro = resolveBumpLinePrice({ ...base, bumps: [bump({})], offerProductId: "produto-caro" });
  assert.equal(!outro.ok && outro.reason, "NO_ACTIVE_BUMP");

  const inativo = resolveBumpLinePrice({ ...base, bumps: [bump({ isActive: false })], offerProductId: "oferta" });
  assert.equal(!inativo.ok && inativo.reason, "NO_ACTIVE_BUMP");
});

test("bump só vale com o produto gatilho no carrinho", () => {
  const decision = resolveBumpLinePrice({
    bumps: [bump({})],
    offerProductId: "oferta",
    offerCatalogPrice: 100,
    quantity: 1,
    sentUnitPrice: 80,
    cartProductIds: new Set(["outro"]),
  });
  assert.equal(!decision.ok && decision.reason, "NO_ACTIVE_BUMP");
});

test("sem produto ofertado próprio, o bump oferece o próprio gatilho", () => {
  const decision = resolveBumpLinePrice({
    bumps: [bump({ offerProductId: null })],
    offerProductId: "gatilho",
    offerCatalogPrice: 50,
    quantity: 1,
    sentUnitPrice: 40,
    cartProductIds: cart,
  });
  assert.deepEqual(decision, { ok: true, unitPrice: 40, bumpId: "b1" });
});

test("com dois bumps para o mesmo produto, vale o preço que bate", () => {
  const decision = resolveBumpLinePrice({
    bumps: [bump({ id: "b1", discountValue: "10" }), bump({ id: "b2", discountValue: "50" })],
    offerProductId: "oferta",
    offerCatalogPrice: 100,
    quantity: 1,
    sentUnitPrice: 50,
    cartProductIds: cart,
  });
  assert.deepEqual(decision, { ok: true, unitPrice: 50, bumpId: "b2" });
});
