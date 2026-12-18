import assert from "node:assert/strict";
import test from "node:test";

import { cardLastFourDigits, cpfMatches, firstNameForPublic, maskCpfForPublic } from "./kyc-public-view";

test("cartão: guarda só os 4 últimos dígitos", () => {
  assert.equal(cardLastFourDigits("4111 1111 1111 1234"), "1234");
  assert.equal(cardLastFourDigits("1234"), "1234");
  assert.equal(cardLastFourDigits("12"), null);
  assert.equal(cardLastFourDigits(undefined), null);
});

test("CPF aparece mascarado na página pública", () => {
  assert.equal(maskCpfForPublic("123.456.789-01"), "***.456.789-**");
  assert.equal(maskCpfForPublic("123"), "***");
});

test("nome público é só o primeiro nome", () => {
  assert.equal(firstNameForPublic("  Maria da Silva "), "Maria");
  assert.equal(firstNameForPublic(null), "");
});

test("CPF digitado precisa ser igual ao do pedido", () => {
  assert.equal(cpfMatches("123.456.789-01", "12345678901"), true);
  assert.equal(cpfMatches("123.456.789-01", "12345678900"), false);
  assert.equal(cpfMatches("", ""), false);
});
