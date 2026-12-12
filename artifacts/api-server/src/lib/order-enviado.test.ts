import assert from "node:assert/strict";
import test from "node:test";

import { isMotoboyEnviadoStockWaiver } from "./order-enviado";

test("pedido motoboy marca enviado sem saldo e sem produto mapeado", () => {
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "INSUFFICIENT_STOCK"), true);
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "INVENTORY_PRODUCT_MAPPING_ERROR"), true);
});

test("falha de token ou outro depósito continua travando o enviado", () => {
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "YURY_TOKEN_INVALID"), false);
  assert.equal(isMotoboyEnviadoStockWaiver("motoboy", "YURY_SYNC_DISABLED"), false);
  assert.equal(isMotoboyEnviadoStockWaiver("loja", "INSUFFICIENT_STOCK"), false);
  assert.equal(isMotoboyEnviadoStockWaiver("minas", "INSUFFICIENT_STOCK"), false);
  assert.equal(isMotoboyEnviadoStockWaiver("santa_catarina", "INVENTORY_PRODUCT_MAPPING_ERROR"), false);
});
