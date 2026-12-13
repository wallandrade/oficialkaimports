import assert from "node:assert/strict";
import test from "node:test";

import { isMotoboyEnviadoStockWaiver } from "./order-enviado-stock-waiver";

test("pedido motoboy marca enviado se a baixa da Yury falhar", () => {
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "INSUFFICIENT_STOCK"), true);
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "INVENTORY_PRODUCT_MAPPING_ERROR"), true);
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "YURY_EXIT_FAILED"), true);
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "YURY_TOKEN_INVALID"), true);
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy"), true);
});

test("outro depósito continua travando o enviado sem saldo", () => {
  assert.equal(isMotoboyEnviadoStockWaiver("loja", "INSUFFICIENT_STOCK"), false);
  assert.equal(isMotoboyEnviadoStockWaiver("minas", "INSUFFICIENT_STOCK"), false);
  assert.equal(isMotoboyEnviadoStockWaiver("santa_catarina", "YURY_EXIT_FAILED"), false);
});
