import test from "node:test";
import assert from "node:assert/strict";
import {
  deliveryBalanceAfterEdit,
  isDeliveryBalanceOrder,
  orderDueOnDelivery,
  orderSaleValue,
  parseMotoboyPixDeliveryOnly,
  splitMotoboyPixPayment,
} from "./motoboy-pix-split";
import { orderToPostPaymentText } from "./post-payment-message";

test("desligado ou sem motoboy: não divide", () => {
  assert.equal(splitMotoboyPixPayment({ enabled: false, isMotoboy: true, shippingCost: 15, payable: 200 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: false, shippingCost: 15, payable: 200 }), null);
});

test("motoboy ligado: Pix só da taxa, resto na entrega", () => {
  assert.deepEqual(
    splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 215.9 }),
    { pixAmount: 15, dueOnDelivery: 200.9 },
  );
});

test("motoboy grátis ou carrinho que não passa da taxa: Pix cobra tudo", () => {
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 0, payable: 300 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 15 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 10 }), null);
});

test("valores inválidos não dividem", () => {
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: Number.NaN, payable: 100 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 10, payable: Number.NaN }), null);
});

test("leitura do saldo e do valor do pedido inteiro", () => {
  assert.equal(orderDueOnDelivery({ amountDueOnDelivery: "200.90" }), 200.9);
  assert.equal(orderDueOnDelivery({ amountDueOnDelivery: null }), 0);
  assert.equal(orderDueOnDelivery({ amountDueOnDelivery: "x" }), 0);
  assert.equal(orderSaleValue({ total: "14.71", amountDueOnDelivery: "200.90" }), 215.61);
  assert.equal(orderSaleValue({ total: "99.29" }), 99.29);
  assert.equal(isDeliveryBalanceOrder({ amountDueOnDelivery: "0.00" }), true);
  assert.equal(isDeliveryBalanceOrder({ amountDueOnDelivery: null }), false);
});

test("edição: Pix já cobrado fica, muda o saldo", () => {
  assert.equal(deliveryBalanceAfterEdit({ fullPayable: 250.61, pixPortion: 14.71 }), 235.9);
  assert.equal(deliveryBalanceAfterEdit({ fullPayable: 10, pixPortion: 14.71 }), 0);
});

test("toggle", () => {
  assert.equal(parseMotoboyPixDeliveryOnly("1"), true);
  assert.equal(parseMotoboyPixDeliveryOnly("0"), false);
  assert.equal(parseMotoboyPixDeliveryOnly(null), false);
});

test("WhatsApp de pago lembra o saldo na entrega", () => {
  const withBalance = orderToPostPaymentText({ clientName: "Ana", orderNumber: 7, amountDueOnDelivery: "200.90" });
  assert.match(withBalance, /Quando o motoboy chegar, falta pagar \*\*R\$ 200,90\*\*/);
  const without = orderToPostPaymentText({ clientName: "Ana", orderNumber: 7 });
  assert.doesNotMatch(without, /Pagamento na entrega/);
});
