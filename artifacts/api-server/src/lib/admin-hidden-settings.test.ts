import assert from "node:assert/strict";
import test from "node:test";

import {
  ADMIN_HIDDEN_SETTING_PLACEHOLDER,
  classifyHiddenSettingWrite,
  hideAdminSecretSettings,
  isAdminHiddenSettingKey,
} from "./admin-hidden-settings";

test("GET do admin troca os 4 segredos pelo marcador e não deixa o valor sair", () => {
  const out: Record<string, string> = {
    site_password: "senha-site-123",
    payment_password: "senha-pag-456",
    outbound_webhook_secret: "segredo-webhook-789",
    n8n_whatsapp_support_token: "token-n8n-000",
    site_name: "Ka Imports",
  };
  hideAdminSecretSettings(out);
  for (const key of ["site_password", "payment_password", "outbound_webhook_secret", "n8n_whatsapp_support_token"]) {
    assert.equal(out[key], ADMIN_HIDDEN_SETTING_PLACEHOLDER);
  }
  assert.equal(out.site_name, "Ka Imports");
  const json = JSON.stringify(out);
  for (const secret of ["senha-site-123", "senha-pag-456", "segredo-webhook-789", "token-n8n-000", "123", "456", "789"]) {
    assert.equal(json.includes(secret), false);
  }
});

test("segredo não gravado continua ausente ou vazio (a tela sabe que não há proteção)", () => {
  const out: Record<string, string> = { payment_password: "", outbound_webhook_secret: "   " };
  hideAdminSecretSettings(out);
  assert.equal("site_password" in out, false);
  assert.equal(out.payment_password, "");
  assert.equal(out.outbound_webhook_secret, "   ");
});

test("salvar com o marcador mantém; marcador editado é recusado; valor novo grava", () => {
  assert.equal(classifyHiddenSettingWrite(ADMIN_HIDDEN_SETTING_PLACEHOLDER), "keep");
  assert.equal(classifyHiddenSettingWrite(` ${ADMIN_HIDDEN_SETTING_PLACEHOLDER} `), "keep");
  assert.equal(classifyHiddenSettingWrite(`${ADMIN_HIDDEN_SETTING_PLACEHOLDER}abc`), "invalid");
  assert.equal(classifyHiddenSettingWrite("nova-senha"), "write");
  assert.equal(classifyHiddenSettingWrite("****1234"), "write");
  assert.equal(classifyHiddenSettingWrite(""), "write");
  assert.equal(classifyHiddenSettingWrite(undefined), "write");
});

test("só as 4 chaves são escondidas", () => {
  assert.equal(isAdminHiddenSettingKey("site_password"), true);
  assert.equal(isAdminHiddenSettingKey("payment_password"), true);
  assert.equal(isAdminHiddenSettingKey("outbound_webhook_secret"), true);
  assert.equal(isAdminHiddenSettingKey("n8n_whatsapp_support_token"), true);
  assert.equal(isAdminHiddenSettingKey("outbound_webhook_url"), false);
  assert.equal(isAdminHiddenSettingKey("site_name"), false);
});
