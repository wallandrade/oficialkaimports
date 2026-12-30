import assert from "node:assert/strict";
import test from "node:test";
import {
  campaignContactsMatch,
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

test("a lista agendada precisa ser a mesma da prévia", () => {
  const preview = [{ phone: "5521980666452", name: "Ka" }];
  assert.equal(campaignContactsMatch(preview, [{ phone: "5521980666452", name: "Ka" }]), true);
  assert.equal(campaignContactsMatch(preview, [{ phone: "5511988887777", name: "Ka" }]), false);
});
