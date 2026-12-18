import { test } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_NAV_GROUPS, findAdminNavGroup, groupAdminTabs } from "./adminNav";

test("cada aba aparece em um grupo só", () => {
  const all = ADMIN_NAV_GROUPS.flatMap((g) => g.items);
  assert.equal(new Set(all).size, all.length);
});

test("grupos sem abas visíveis somem e a ordem segue o arquivo", () => {
  const groups = groupAdminTabs([
    { key: "webhook", label: "Webhook", icon: "Link" },
    { key: "orders", label: "Pedidos", icon: "QrCode" },
    { key: "painel", label: "Painel", icon: "LayoutDashboard" },
  ]);
  assert.deepEqual(groups.map((g) => g.id), ["inicio", "vendas", "financeiro"]);
  assert.equal(findAdminNavGroup(groups, "orders")?.id, "vendas");
});

test("aba visível sem grupo vai para Sistema", () => {
  const groups = groupAdminTabs([{ key: "novaAba", label: "Nova", icon: "Star" }]);
  assert.deepEqual(groups.map((g) => [g.id, g.items.map((t) => t.key)]), [["sistema", ["novaAba"]]]);
});
