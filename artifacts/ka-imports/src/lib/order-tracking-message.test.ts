import assert from "node:assert/strict";
import test from "node:test";
import { buildTrackingMessage } from "./order-tracking-message";

const brl = (value: number) => `R$ ${value.toFixed(2).replace(".", ",")}`;

const base = {
  orderId: "9a590f6f07c3b4ec",
  clientName: "Cliente Teste",
  products: [{ name: "Produto", quantity: 2, price: 50 }],
  subtotal: 100,
  shippingType: "Frete Padrão",
  shippingCost: 0,
  total: 99.29,
};

test("pedido confirmado: número do admin e vendedor, sem o código longo", () => {
  const msg = buildTrackingMessage({ ...base, orderNumber: 3756, sellerCode: "bia" }, brl);
  assert.match(msg, /Pedido Confirmado — KA Imports/);
  assert.match(msg, /\*Nº do Pedido:\* 3756\n/);
  assert.doesNotMatch(msg, /9a590f6f07c3b4ec/);
  assert.match(msg, /\*Total Pago: R\$ 99,29\*\n\n\*Vendedor:\* bia\n\nQuero acompanhar meu pedido/);
});

test("pedido sem número (salvo antes da mudança): usa o código; sem vendedor, sem linha", () => {
  const msg = buildTrackingMessage(base, brl);
  assert.match(msg, /\*Nº do Pedido:\* 9a590f6f07c3b4ec\n/);
  assert.doesNotMatch(msg, /Vendedor/);
  assert.match(msg, /\*Total Pago: R\$ 99,29\*\n\nQuero acompanhar meu pedido/);
});

test("código do vendedor sem marcação do WhatsApp", () => {
  const msg = buildTrackingMessage({ ...base, orderNumber: 10, sellerCode: "*bia*\n_x_" }, brl);
  assert.match(msg, /\*Vendedor:\* bia x\n/);
  assert.match(buildTrackingMessage({ ...base, sellerCode: "   " }, brl), /Total Pago: R\$ 99,29\*\n\nQuero/);
});
