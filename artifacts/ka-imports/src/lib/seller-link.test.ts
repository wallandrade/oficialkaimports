import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getActiveSellerCode, rememberSellerFromLink } from "./utils.ts";

const SELLER_KEY = "sellerCode";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

function installStorage(): void {
  const session = memoryStorage();
  const local = memoryStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: session, configurable: true });
  Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true });
}

function savedSlug(): { session: string | null; local: string | null } {
  return {
    session: globalThis.sessionStorage.getItem(SELLER_KEY),
    local: globalThis.localStorage.getItem(SELLER_KEY),
  };
}

test("link de ofertas e categoria grava o slug nos dois storages", () => {
  installStorage();
  let memory: string | null = null;
  memory = rememberSellerFromLink(" Kaique ", memory);
  assert.equal(memory, " kaique ");
  assert.deepEqual(savedSlug(), { session: "kaique", local: "kaique" });
  assert.equal(getActiveSellerCode(), "kaique");
  assert.equal(globalThis.sessionStorage.getItem(SELLER_KEY), "kaique");
});

test("o último link aberto substitui o anterior", () => {
  installStorage();
  let memory: string | null = null;
  memory = rememberSellerFromLink("kaique", memory);
  memory = rememberSellerFromLink("Beatriz", memory);
  assert.equal(memory, "beatriz");
  assert.deepEqual(savedSlug(), { session: "beatriz", local: "beatriz" });
  assert.equal(getActiveSellerCode(), "beatriz");
});

test("repetir o mesmo slug não troca o valor e slug vazio não apaga", () => {
  installStorage();
  let memory: string | null = null;
  memory = rememberSellerFromLink("kaique", memory);
  globalThis.sessionStorage.setItem("sellerWhatsapp", "5511988887777");
  memory = rememberSellerFromLink("Kaique", memory);
  assert.equal(globalThis.sessionStorage.getItem("sellerWhatsapp"), "5511988887777");
  assert.equal(rememberSellerFromLink(undefined, memory), memory);
  assert.equal(rememberSellerFromLink(null, memory), memory);
  assert.equal(rememberSellerFromLink("", memory), memory);
  assert.equal(rememberSellerFromLink("   ", memory), "   ");
  assert.deepEqual(savedSlug(), { session: "kaique", local: "kaique" });
  assert.equal(getActiveSellerCode(), "kaique");
});

test("trocar o slug apaga o WhatsApp do vendedor anterior", () => {
  installStorage();
  let memory: string | null = null;
  memory = rememberSellerFromLink("kaique", memory);
  globalThis.sessionStorage.setItem("sellerWhatsapp", "5511988887777");
  globalThis.sessionStorage.setItem("sellerWhatsappSlug", "kaique");
  memory = rememberSellerFromLink("beatriz", memory);
  assert.equal(memory, "beatriz");
  assert.equal(globalThis.sessionStorage.getItem(SELLER_KEY), "beatriz");
  assert.equal(globalThis.sessionStorage.getItem("sellerWhatsapp"), null);
  assert.equal(globalThis.sessionStorage.getItem("sellerWhatsappSlug"), null);
});

const SELLER_ROUTES = [
  { path: "/:seller/produto/:id", page: "ProductDetail.tsx" },
  { path: "/:seller/checkout", page: "SellerCheckoutPage.tsx" },
  { path: "/:seller/ofertas", page: "OffersPage.tsx" },
  { path: "/:seller/categoria/:categoryName", page: "CategoryPage.tsx" },
  { path: "/:seller", page: "SellerPage.tsx" },
];

function savesSellerBeforeRender(source: string, component: string): boolean {
  const start = source.indexOf(`function ${component}(`);
  if (start < 0) return false;
  const body = source.slice(start);
  const saveAt = body.search(/\b(?:rememberSellerFromLink|setSellerContext)\s*\(/);
  const returnAt = body.search(/^\s+return\b/m);
  return saveAt !== -1 && returnAt !== -1 && saveAt < returnAt;
}

test("toda rota /:seller grava o vendedor antes de renderizar", () => {
  const app = readFileSync(fileURLToPath(new globalThis.URL("../App.tsx", import.meta.url)), "utf8");
  const found = [...app.matchAll(/<Route\s+path="([^"]+)"\s+component=\{(\w+)\}\s*\/>/g)]
    .filter((match) => match[1].includes(":seller"))
    .map((match) => ({ path: match[1], page: `${match[2]}.tsx` }));

  assert.deepEqual(found, SELLER_ROUTES);

  for (const route of found) {
    const source = readFileSync(
      fileURLToPath(new globalThis.URL(`../pages/${route.page}`, import.meta.url)),
      "utf8",
    );
    const component = route.page.replace(/\.tsx$/, "");
    assert.equal(
      savesSellerBeforeRender(source, component),
      true,
      `${route.path} (${component}) grava o slug no render, antes do return`,
    );
  }
});
