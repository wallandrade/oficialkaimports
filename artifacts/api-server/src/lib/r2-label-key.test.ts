import assert from "node:assert/strict";
import test from "node:test";

import { SHIPMENT_LABEL_CACHE_CONTROL, shipmentLabelObjectKey } from "./r2";

test("link da etiqueta não leva id do pedido nem horário e não se repete", () => {
  const a = shipmentLabelObjectKey("pdf");
  const b = shipmentLabelObjectKey("pdf");
  assert.match(a, /^tracking-labels\/[0-9a-f]{32}\.pdf$/);
  assert.notEqual(a, b);
  assert.match(shipmentLabelObjectKey("../PNG"), /^tracking-labels\/[0-9a-f]{32}\.png$/);
});

test("etiqueta não fica em cache compartilhado", () => {
  assert.equal(SHIPMENT_LABEL_CACHE_CONTROL, "private, no-store");
});
