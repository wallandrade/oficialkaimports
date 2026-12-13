import assert from "node:assert/strict";
import test from "node:test";
import { initialOverviewSellerFilter, weeklyGoalQuery } from "./admin-overview-seller.ts";

test("Beatriz abre a Visão Geral em beatriz e a meta pede esse slug na hora", () => {
  const statsSeller = initialOverviewSellerFilter({
    defaultSellerFilter: "beatriz",
    hasGlobalAccess: true,
    tenantId: "tenant_loja1",
    sellerCode: null,
  });
  assert.equal(statsSeller, "beatriz");
  assert.deepEqual(weeklyGoalQuery({ hasGlobalAccess: true, statsSeller }), {
    skip: false,
    sellerCode: "beatriz",
  });
});

test("trocar para todos os vendedores esconde a meta e voltar para beatriz busca de novo", () => {
  assert.deepEqual(weeklyGoalQuery({ hasGlobalAccess: true, statsSeller: "all" }), { skip: true });
  assert.deepEqual(weeklyGoalQuery({ hasGlobalAccess: true, statsSeller: "beatriz" }), {
    skip: false,
    sellerCode: "beatriz",
  });
  assert.deepEqual(weeklyGoalQuery({ hasGlobalAccess: true, statsSeller: "kaique" }), {
    skip: false,
    sellerCode: "kaique",
  });
});

test("outro admin global e a filial continuam em todos os vendedores", () => {
  assert.equal(initialOverviewSellerFilter({
    defaultSellerFilter: null,
    hasGlobalAccess: true,
    tenantId: "tenant_loja1",
    sellerCode: null,
  }), "all");
  assert.equal(initialOverviewSellerFilter({
    defaultSellerFilter: "beatriz",
    hasGlobalAccess: true,
    tenantId: "tenant_fh-imports",
    sellerCode: null,
  }), "all");
  assert.deepEqual(weeklyGoalQuery({ hasGlobalAccess: true, statsSeller: "all" }), { skip: true });
});

test("seller-scoped não usa o default e a meta segue o seller da sessão", () => {
  assert.equal(initialOverviewSellerFilter({
    defaultSellerFilter: "beatriz",
    hasGlobalAccess: false,
    tenantId: "tenant_loja1",
    sellerCode: "ana",
  }), "all");
  assert.deepEqual(weeklyGoalQuery({ hasGlobalAccess: false, statsSeller: "all" }), {
    skip: false,
    sellerCode: null,
  });
  assert.deepEqual(weeklyGoalQuery({ hasGlobalAccess: false, statsSeller: "kaique" }), {
    skip: false,
    sellerCode: null,
  });
});
