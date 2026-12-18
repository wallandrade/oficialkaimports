import assert from "node:assert/strict";
import test from "node:test";

import { realSocialProofEntries } from "./social-proof-core";

test("prova social usa só pedidos pagos, com primeiro nome, cidade e produto", () => {
  const entries = realSocialProofEntries([
    { status: "paid", clientName: "Maria Souza", addressCity: "Campinas", products: [{ name: "Perfume" }, { name: "" }] },
    { status: "awaiting_payment", clientName: "João", addressCity: "Santos", products: [{ name: "Relógio" }] },
    { status: "paid", clientName: "", addressCity: "Recife", products: [{ name: "Bolsa" }] },
    { status: "paid", clientName: "Ana", addressCity: "", products: [{ name: "Bolsa" }] },
    { status: "paid", clientName: "Carla Lima", addressCity: "Natal", products: null },
  ]);
  assert.deepEqual(entries, [{ firstName: "Maria", city: "Campinas", productName: "Perfume", source: "real" }]);
});

test("sem pedidos, nenhum card", () => {
  assert.deepEqual(realSocialProofEntries([]), []);
});
