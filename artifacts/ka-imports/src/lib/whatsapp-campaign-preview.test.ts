import assert from "node:assert/strict";
import test from "node:test";
import {
  campaignAutoReplyChannelReady,
  campaignContactsMatch,
  campaignPreviewPayload,
  campaignScheduleBlocked,
  isCurrentPreviewRequest,
} from "./whatsapp-campaign-preview.ts";

test("só a conferência mais nova pode gravar a prévia", () => {
  assert.equal(isCurrentPreviewRequest(2, 2), true);
  assert.equal(isCurrentPreviewRequest(1, 2), false);
});

test("agendar fica bloqueado sem prévia válida", () => {
  assert.equal(campaignScheduleBlocked(null), true);
  assert.equal(campaignScheduleBlocked({ valid: 0 }), true);
  assert.equal(campaignScheduleBlocked({ valid: 2 }), false);
});

test("conferir lista reusa o arquivo carregado", () => {
  assert.deepEqual(
    campaignPreviewPayload("21980666452", { fileName: "lista.xlsx", fileBase64: "abc" }),
    { fileName: "lista.xlsx", fileBase64: "abc" },
  );
  assert.deepEqual(campaignPreviewPayload("21980666452", null), { text: "21980666452" });
});

test("resposta automática vale no Ka bot e no Principal", () => {
  assert.equal(campaignAutoReplyChannelReady("ka_bot"), true);
  assert.equal(campaignAutoReplyChannelReady("main"), true);
  assert.equal(campaignAutoReplyChannelReady("poly"), false);
});

test("a lista agendada precisa ser a mesma da prévia", () => {
  const preview = [{ phone: "5521980666452", name: "Ka" }];
  assert.equal(campaignContactsMatch(preview, [{ phone: "5521980666452", name: "Ka" }]), true);
  assert.equal(campaignContactsMatch(preview, [{ phone: "5511988887777", name: "Ka" }]), false);
});
