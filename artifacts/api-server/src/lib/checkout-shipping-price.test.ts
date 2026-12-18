import assert from "node:assert/strict";
import test from "node:test";

import { pickShippingPriceSource, shippingCostMatches } from "./checkout-shipping-price";

const options = [
  { id: "opt_sedex", name: "SEDEX", price: 45.9 },
  { id: "opt_pac", name: "PAC", price: 25 },
  { id: "opt_pac_b", name: "PAC", price: 30 },
];

test("usa a opção pelo id enviado, nunca o preço do navegador", () => {
  const source = pickShippingPriceSource({ options, shippingOptionId: "opt_sedex", shippingType: "PAC", clientShippingCost: 0 });
  assert.deepEqual(source, { kind: "option", option: options[0] });
});

test("pedido sem id usa o nome da opção", () => {
  const source = pickShippingPriceSource({ options, shippingType: " sedex ", clientShippingCost: 1 });
  assert.deepEqual(source, { kind: "option", option: options[0] });
});

test("nomes repetidos: escolhe a opção do mesmo preço, se existir", () => {
  const source = pickShippingPriceSource({ options, shippingType: "PAC", clientShippingCost: 30 });
  assert.deepEqual(source, { kind: "option", option: options[2] });
  const fallback = pickShippingPriceSource({ options, shippingType: "PAC", clientShippingCost: 1 });
  assert.deepEqual(fallback, { kind: "option", option: options[1] });
});

test("motoboy vai para a cobertura do endereço", () => {
  assert.deepEqual(pickShippingPriceSource({ options, shippingType: "Motoboy" }), { kind: "motoboy" });
  assert.deepEqual(pickShippingPriceSource({ options, shippingOptionId: "motoboy_dist", shippingType: "Motoboy" }), { kind: "motoboy" });
});

test("loja sem fretes cadastrados cobra frete zero", () => {
  assert.deepEqual(pickShippingPriceSource({ options: [], shippingType: "Frete" }), { kind: "none" });
});

test("frete que não existe mais é recusado", () => {
  assert.deepEqual(pickShippingPriceSource({ options, shippingOptionId: "apagado", shippingType: "Expresso" }), { kind: "unknown" });
});

test("compara o frete do cliente com o do servidor em centavos", () => {
  assert.equal(shippingCostMatches(45.9, 45.9), true);
  assert.equal(shippingCostMatches("45.90", 45.9), true);
  assert.equal(shippingCostMatches(0, 45.9), false);
  assert.equal(shippingCostMatches(undefined, 0), true);
  assert.equal(shippingCostMatches(-10, 0), true);
});
