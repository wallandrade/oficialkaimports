import test from "node:test";
import assert from "node:assert/strict";
import { parseStoreCategoryGroups, STORE_CATEGORY_GROUPS_MAX_GROUPS } from "./store-category-groups";

test("vazio apaga a configuração", () => {
  assert.deepEqual(parseStoreCategoryGroups(""), { ok: true, groups: [] });
  assert.deepEqual(parseStoreCategoryGroups("[]"), { ok: true, groups: [] });
});

test("limpa nomes e deixa cada categoria em um grupo só", () => {
  const parsed = parseStoreCategoryGroups(JSON.stringify([
    { title: "  Cosméticos ", categories: ["Skincare", " Cabelos  ", "Skincare", "", 5] },
    { title: "Saúde", categories: ["Cabelos", "Emagrecimento"] },
  ]));
  assert.deepEqual(parsed, {
    ok: true,
    groups: [
      { title: "Cosméticos", categories: ["Skincare", "Cabelos"] },
      { title: "Saúde", categories: ["Emagrecimento"] },
    ],
  });
});

test("guarda o nome exato da categoria: maiúscula e espaços do meio contam", () => {
  const parsed = parseStoreCategoryGroups(JSON.stringify([
    { title: "A", categories: ["Kit", "kit", "Dois  espaços"] },
  ]));
  assert.deepEqual(parsed, { ok: true, groups: [{ title: "A", categories: ["Kit", "kit", "Dois  espaços"] }] });
});

test("aceita configuração grande dentro dos limites", () => {
  const groups = Array.from({ length: 20 }, (_, g) => ({
    title: `Grupo ${g}`,
    categories: Array.from({ length: 100 }, (_, c) => `${"x".repeat(200)}-${g}-${c}`),
  }));
  const parsed = parseStoreCategoryGroups(JSON.stringify(groups));
  assert.equal(parsed.ok, true);
});

test("recusa formato errado, grupo sem nome, nome repetido e grupos demais", () => {
  for (const raw of ["{", "{}", "[1]", JSON.stringify([{ title: " ", categories: [] }])]) {
    assert.equal(parseStoreCategoryGroups(raw).ok, false, raw);
  }
  assert.equal(parseStoreCategoryGroups(JSON.stringify([{ title: "A" }, { title: "a" }])).ok, false);
  assert.equal(parseStoreCategoryGroups(JSON.stringify([{ title: "x".repeat(41) }])).ok, false);
  const many = Array.from({ length: STORE_CATEGORY_GROUPS_MAX_GROUPS + 1 }, (_, i) => ({ title: `G${i}`, categories: [] }));
  assert.equal(parseStoreCategoryGroups(JSON.stringify(many)).ok, false);
});

test("tira caracteres de controle do nome do grupo", () => {
  const parsed = parseStoreCategoryGroups(JSON.stringify([{ title: "Kits\n<b>", categories: ["A"] }]));
  assert.deepEqual(parsed, { ok: true, groups: [{ title: "Kits <b>", categories: ["A"] }] });
});
