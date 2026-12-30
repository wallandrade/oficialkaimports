import assert from "node:assert/strict";
import test from "node:test";
import {
  campaignBodyHasSource,
  campaignContactsMatch,
  campaignFeatureEnabled,
  campaignPhonesEquivalent,
  formatCampaignChannelPhone,
  parseCampaignSource,
  isInsideSendWindow,
  nextWindowOpen,
  normalizeCampaignPhone,
  parseCampaignText,
  parseSaoPauloDateTime,
  previewCampaignContacts,
  randomDelayMs,
  renderCampaignMessage,
  saoPauloClock,
} from "./whatsapp-campaign-core";

test("normaliza celular brasileiro, tira máscara e coloca 55", () => {
  assert.deepEqual(normalizeCampaignPhone("(21) 98066-6452"), { ok: true, phone: "5521980666452" });
  assert.deepEqual(normalizeCampaignPhone("21980666452"), { ok: true, phone: "5521980666452" });
  assert.deepEqual(normalizeCampaignPhone("5521980666452"), { ok: true, phone: "5521980666452" });
  assert.deepEqual(normalizeCampaignPhone("+55 21 98066-6452"), { ok: true, phone: "5521980666452" });
  assert.equal(normalizeCampaignPhone("123").ok, false);
  assert.equal(normalizeCampaignPhone("").ok, false);
  assert.equal(normalizeCampaignPhone("021980666452").ok, true);
});

test("prévia tira duplicado e explica o inválido", () => {
  const preview = previewCampaignContacts(parseCampaignText("telefone,nome\n21980666452,Ka\n(21) 98066-6452,Outro\n123,X\n11988887777,Ana"));
  assert.equal(preview.total, 4);
  assert.equal(preview.valid, 2);
  assert.equal(preview.duplicates, 1);
  assert.equal(preview.invalid, 1);
  assert.equal(preview.contacts[0]?.phone, "5521980666452");
  assert.equal(preview.contacts[1]?.name, "Ana");
  assert.equal(preview.rows[1]?.reason, "duplicado");
  assert.equal(preview.rows[2]?.ok, false);
});

test("mensagem troca {nome} e cai em texto neutro sem nome", () => {
  assert.equal(renderCampaignMessage("Oi {nome}, tudo bem?", "Ana"), "Oi Ana, tudo bem?");
  assert.equal(renderCampaignMessage("Oi {nome}, tudo bem?", ""), "Oi, tudo bem?");
  assert.equal(renderCampaignMessage("{nome}", null), "Olá");
});

test("janela e próximo horário usam America/Sao_Paulo", () => {
  const morning = parseSaoPauloDateTime("2026-12-30T09:00");
  const night = parseSaoPauloDateTime("2026-12-30T21:00");
  const dawn = parseSaoPauloDateTime("2026-12-30T07:30");
  assert.ok(morning && night && dawn);
  assert.equal(saoPauloClock(morning!).hour, 9);
  assert.equal(isInsideSendWindow(morning!, "08:00", "20:00"), true);
  assert.equal(isInsideSendWindow(night!, "08:00", "20:00"), false);
  assert.equal(isInsideSendWindow(dawn!, "08:00", "20:00"), false);
  const nextFromNight = nextWindowOpen(night!, "08:00", "20:00");
  assert.equal(saoPauloClock(nextFromNight).date, "2026-12-31");
  assert.equal(saoPauloClock(nextFromNight).hour, 8);
  const nextFromDawn = nextWindowOpen(dawn!, "08:00", "20:00");
  assert.equal(saoPauloClock(nextFromDawn).date, "2026-12-30");
  assert.equal(saoPauloClock(nextFromDawn).hour, 8);
});

test("atraso aleatório fica entre o mínimo e o máximo", () => {
  assert.equal(randomDelayMs(30, 90, () => 0), 30_000);
  assert.equal(randomDelayMs(30, 90, () => 0.999), 90_000);
});

test("agendar recusa lista diferente da conferida", () => {
  const preview = previewCampaignContacts(parseCampaignText("21980666452,Ka"));
  assert.equal(campaignContactsMatch(preview.contacts, [{ phone: "5521980666452", name: "Ka" }]), true);
  assert.equal(campaignContactsMatch(preview.contacts, [{ phone: "5511988887777", name: "Ka" }]), false);
  const fromText = previewCampaignContacts(parseCampaignSource(
    { text: "21980666452,Ka", contacts: [{ phone: "11988887777", name: "Ana" }] } as { text: string },
    () => [],
  ));
  assert.equal(campaignBodyHasSource({ text: "21980666452,Ka" }), true);
  assert.equal(campaignContactsMatch(fromText.contacts, preview.contacts), true);
  assert.equal(campaignContactsMatch(fromText.contacts, [{ phone: "5511988887777", name: "Ana" }]), false);
  const longName = `${"A".repeat(119)} B`;
  const clipped = previewCampaignContacts([{ phone: "21980666452", name: longName }]);
  assert.equal(clipped.contacts[0]?.name?.endsWith(" "), false);
  assert.equal(campaignContactsMatch(clipped.contacts, previewCampaignContacts(clipped.contacts).contacts), true);
});

test("tenant_fh-imports fica de fora da função", () => {
  assert.equal(campaignFeatureEnabled("tenant_loja1"), true);
  assert.equal(campaignFeatureEnabled("tenant_fh-imports"), false);
});

test("telefone do canal aceita com e sem o 9 e mostra a forma com 9", () => {
  assert.equal(formatCampaignChannelPhone("553592119139"), "35 99211-9139");
  assert.equal(formatCampaignChannelPhone("5535992119139"), "35 99211-9139");
  assert.equal(formatCampaignChannelPhone("3592119139"), "35 99211-9139");
  assert.equal(campaignPhonesEquivalent("553592119139", "5535992119139"), true);
  assert.equal(campaignPhonesEquivalent("553592119139", "5521980666452"), false);
});
