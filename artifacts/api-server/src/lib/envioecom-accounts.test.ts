import assert from "node:assert/strict";
import test from "node:test";

import {
  assembleEnvioEcomAccounts,
  isEnvioEcomAccountConfigured,
  maskEmail,
  nextEnvioEcomPassword,
  orderEnvioEcomAccountsForFallback,
  parseEnvioEcomExtrasJson,
  pickWriteEnvioEcomAccount,
  toAdminEnvioEcomAccount,
  toEnvioEcomStoreLogin,
  toPublicEnvioEcomAccount,
} from "./envioecom-accounts-core";

test("painel devolve o usuário da conta da loja e só avisa que há senha; conta do servidor não", () => {
  const store = toAdminEnvioEcomAccount({
    accountId: "tenant",
    name: "Conta da loja",
    token: "perm-token-1234",
    email: "loja@mail.com",
    password: "senha-loja",
    originCep: "01310100",
    fromEnv: false,
  });
  assert.equal(store.email, "loja@mail.com");
  assert.equal(store.passwordSet, true);
  assert.equal("password" in store, false);
  assert.equal(JSON.stringify(store).includes("senha-loja"), false);
  assert.equal(store.tokenMasked?.endsWith("1234"), true);
  assert.equal("token" in store, false);

  const env = toAdminEnvioEcomAccount({
    accountId: "env",
    name: "São Paulo",
    token: "env-token",
    email: "sp@mail.com",
    password: "senha-servidor",
    originCep: "01310100",
    fromEnv: true,
  });
  assert.equal(env.email, null);
  assert.equal(env.passwordSet, false);
  assert.equal("password" in env, false);
  assert.equal(JSON.stringify(env).includes("senha-servidor"), false);
  assert.equal(env.emailMasked, "sp••••@mail.com");
});

test("login da loja traz nome e e-mail, esconde a senha e deixa a conta do servidor de fora", () => {
  const store = toEnvioEcomStoreLogin({
    tenantId: "tenant_minas",
    tenantName: "Minas",
    settings: {
      envioecom_email: "minas@mail.com",
      envioecom_password: "senha-minas",
      envioecom_origin_cep: "30000000",
      envioecom_accounts: JSON.stringify([
        { id: "extra-1", name: "Conta 2", token: "tok-54d1", originCep: "30000000" },
      ]),
    },
  });
  assert.equal(store.tenantName, "Minas");
  assert.equal(store.accounts[0]?.id, "tenant");
  assert.equal(store.accounts[0]?.email, "minas@mail.com");
  assert.equal(store.accounts[0]?.passwordSet, true);
  assert.equal(store.accounts[1]?.email, null);
  assert.equal(store.accounts[1]?.passwordSet, false);
  assert.equal(JSON.stringify(store).includes("senha-minas"), false);
  assert.equal(store.accounts.some((account) => "password" in account), false);
  assert.equal(store.accounts.some((account) => account.id === "env"), false);
});

test("GET status/config mascara e-mail e nunca devolve senha", () => {
  const publicAccount = toPublicEnvioEcomAccount({
    accountId: "abc",
    name: "Conta 2",
    token: "perm-token-1234",
    email: "ab@mail.com",
    password: "secret",
    originCep: "01310100",
    fromEnv: false,
  });
  assert.equal(publicAccount.emailMasked, "ab••••@mail.com");
  assert.equal(publicAccount.tokenMasked?.endsWith("1234"), true);
  assert.equal("password" in publicAccount, false);
  assert.equal("token" in publicAccount, false);
});

test("conta extra com e-mail e senha: senha nunca sai, só passwordSet", () => {
  const store = toEnvioEcomStoreLogin({
    tenantId: "tenant_loja1",
    tenantName: "Loja 1",
    settings: {
      envioecom_accounts: JSON.stringify([
        { id: "extra-2", name: "Conta 3", email: "c3@mail.com", password: "senha-extra-999", originCep: "01310100" },
      ]),
    },
  });
  const extra = store.accounts.find((account) => account.id === "extra-2");
  assert.equal(extra?.email, "c3@mail.com");
  assert.equal(extra?.passwordSet, true);
  assert.equal(JSON.stringify(store).includes("senha-extra-999"), false);
});

test("JSON extra ignora env/tenant e id duplicado", () => {
  const extras = parseEnvioEcomExtrasJson([
    { id: "env", name: "nope", token: "x" },
    { id: "tenant", name: "nope", token: "y" },
    { id: "11111111-1111-1111-1111-111111111111", name: "Conta 2", token: "tok", originCep: "01310-100" },
    { id: "11111111-1111-1111-1111-111111111111", name: "dup", token: "other" },
  ]);
  assert.equal(extras.length, 1);
  assert.equal(extras[0].name, "Conta 2");
  assert.equal(extras[0].originCep, "01310100");
});

test("várias contas sem accountId exigem escolha; uma conta segue sozinha", () => {
  const accounts = assembleEnvioEcomAccounts({
    tenantId: "filial",
    settings: {
      envioecom_token: "loja-token",
      envioecom_origin_cep: "01310100",
      envioecom_accounts: JSON.stringify([
        { id: "aaaa", name: "Conta 2", token: "extra-token", originCep: "04001000" },
      ]),
    },
  });
  assert.deepEqual(pickWriteEnvioEcomAccount(accounts), { error: "ACCOUNT_REQUIRED" });
  const missing = pickWriteEnvioEcomAccount(accounts, "nao-existe");
  assert.deepEqual(missing, { error: "NOT_FOUND" });
  const extra = pickWriteEnvioEcomAccount(accounts, "aaaa");
  if (!("account" in extra)) throw new Error("expected extra account");
  assert.equal(extra.account.originCep, "04001000");

  const only = assembleEnvioEcomAccounts({
    tenantId: "filial",
    settings: { envioecom_token: "loja-token", envioecom_origin_cep: "01310100" },
  });
  const picked = pickWriteEnvioEcomAccount(only);
  if (!("account" in picked)) throw new Error("expected the only account");
  assert.equal(picked.account.accountId, "tenant");
});

test("fallback prefere a conta do pedido, depois env, depois o resto", () => {
  const ordered = orderEnvioEcomAccountsForFallback([
    { accountId: "env", name: "São Paulo", token: "e", email: "", password: "", originCep: "01310100", fromEnv: true },
    { accountId: "tenant", name: "Conta da loja", token: "t", email: "", password: "", originCep: "01310100", fromEnv: false },
    { accountId: "aaaa", name: "Conta 2", token: "x", email: "", password: "", originCep: "04001000", fromEnv: false },
  ], "aaaa");
  assert.deepEqual(ordered.map((item) => item.accountId), ["aaaa", "env", "tenant"]);
});

test("zero contas configuradas é NONE", () => {
  assert.equal(isEnvioEcomAccountConfigured({ token: "", email: "a@b.com", password: "" }), false);
  assert.deepEqual(pickWriteEnvioEcomAccount([]), { error: "NONE" });
});

test("mascara e-mail curto", () => {
  assert.equal(maskEmail("ab@mail.com"), "ab••••@mail.com");
});

test("salvar com senha em branco mantém a senha gravada; senha nova substitui", () => {
  assert.equal(nextEnvioEcomPassword("senha-gravada", undefined), "senha-gravada");
  assert.equal(nextEnvioEcomPassword("senha-gravada", null), "senha-gravada");
  assert.equal(nextEnvioEcomPassword("senha-gravada", ""), "senha-gravada");
  assert.equal(nextEnvioEcomPassword("senha-gravada", "   "), "senha-gravada");
  assert.equal(nextEnvioEcomPassword("senha-gravada", " nova-senha "), "nova-senha");
  assert.equal(nextEnvioEcomPassword("", ""), "");
});
