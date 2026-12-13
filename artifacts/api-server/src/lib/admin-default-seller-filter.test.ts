import assert from "node:assert/strict";
import test from "node:test";
import { defaultSellerFilterForAdmin } from "./admin-default-seller-filter";

test("login global da Beatriz na loja 1 abre a Visão Geral em beatriz", () => {
  assert.equal(defaultSellerFilterForAdmin({
    username: "BeatrizKA_ ",
    tenantId: "tenant_loja1",
    hasGlobalAccess: true,
    sellerCode: null,
  }), "beatriz");
});

test("outro admin global da loja 1 continua em todos os vendedores", () => {
  assert.equal(defaultSellerFilterForAdmin({
    username: "wall",
    tenantId: "tenant_loja1",
    hasGlobalAccess: true,
    sellerCode: null,
  }), null);
});

test("filial não recebe o default da Beatriz", () => {
  assert.equal(defaultSellerFilterForAdmin({
    username: "beatrizka_",
    tenantId: "tenant_fh-imports",
    hasGlobalAccess: true,
    sellerCode: null,
  }), null);
});

test("seller-scoped continua no próprio sellerCode da sessão", () => {
  assert.equal(defaultSellerFilterForAdmin({
    username: "beatrizka_",
    tenantId: "tenant_loja1",
    hasGlobalAccess: false,
    sellerCode: "kaique",
  }), null);
  assert.equal(defaultSellerFilterForAdmin({
    username: "vendedor",
    tenantId: "tenant_loja1",
    hasGlobalAccess: false,
    sellerCode: "ana",
  }), null);
});

test("acesso global com sellerCode preenchido não ganha default de UI", () => {
  assert.equal(defaultSellerFilterForAdmin({
    username: "beatrizka_",
    tenantId: "tenant_loja1",
    hasGlobalAccess: true,
    sellerCode: "beatriz",
  }), null);
});
