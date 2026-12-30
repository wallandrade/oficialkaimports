import { Router, type IRouter, type Request, type Response } from "express";
import { getAdminScope, requireAdminAuth, requireStoreWideAdmin } from "./admin-auth";
import { zapiInstanceReady } from "../lib/zapi-send";
import { campaignChannelList, checkCampaignInstanceConnection } from "../lib/whatsapp-campaign-channel";
import { maskWhatsappPhone } from "../lib/whatsapp-outbound-policy";
import {
  CAMPAIGN_MESSAGE_MAX,
  CAMPAIGN_RECIPIENT_MAX,
  campaignBodyHasSource,
  campaignContactsMatch,
  campaignFeatureEnabled,
  campaignInstanceKey,
    canEditCampaign,
  normalizeCampaignPacing,
  normalizeCampaignPhone,
  parseCampaignSource,
  parseSaoPauloDateTime,
  previewCampaignContacts,
  renderCampaignMessage,
  type CampaignContactInput,
} from "../lib/whatsapp-campaign-core";
import { campaignXlsxErrorMessage, parseCampaignXlsx } from "../lib/whatsapp-campaign-xlsx";
import {
  cancelCampaign,
  pauseCampaign,
  resumeCampaign,
} from "../lib/whatsapp-campaign-worker";
import {
  getCampaignDetail,
  insertCampaign,
  listCampaigns,
  loadCampaignForTenant,
  mysqlCampaignStore,
  sendCampaignTest,
  updateCampaignAutoReply,
    updateCampaignDetails,
} from "../lib/whatsapp-campaign-store";
import { authorizeCampaignWebhook, campaignAutoReplySupported, normalizeCampaignAutoReply } from "../lib/whatsapp-campaign-reply-core";
import { handleCampaignInboundSafe, requeueWaitingCampaignAutoReplies } from "../lib/whatsapp-campaign-reply";

const router: IRouter = Router();

function denyIfUnavailable(req: Request, res: Response): { tenantId: string; username: string } | null {
  const scope = getAdminScope(req);
  const tenantId = String(scope?.tenantId || "").trim() || "tenant_loja1";
  if (!campaignFeatureEnabled(tenantId)) {
    res.status(404).json({ error: "NOT_FOUND", message: "Disparos agendados não estão disponíveis nesta loja." });
    return null;
  }
  return { tenantId, username: String(scope?.username || "") };
}

async function channelList() {
  try {
    return await campaignChannelList();
  } catch {
    return [
      { key: "ka_bot" as const, label: "Ka bot (21 98066-6452)", ready: zapiInstanceReady("ka_bot"), isDefault: true },
      { key: "main" as const, label: "Principal (35 99211-9139)", ready: zapiInstanceReady("main"), isDefault: false },
      { key: "poly" as const, label: "Poly", ready: zapiInstanceReady("poly"), isDefault: false },
    ];
  }
}

function submittedContacts(body: Record<string, unknown>): CampaignContactInput[] {
  if (!Array.isArray(body.contacts)) return [];
  return body.contacts.map((item) => {
    const row = item && typeof item === "object" ? item as { phone?: unknown; name?: unknown } : {};
    return { phone: String(row.phone || ""), name: row.name == null ? null : String(row.name) };
  });
}

function contactsFromBody(body: Record<string, unknown>): CampaignContactInput[] {
  if (campaignBodyHasSource(body)) return parseCampaignSource(body, parseCampaignXlsx);
  return submittedContacts(body);
}

function campaignListReadError(err: unknown): { error: string; message: string } {
  const code = err instanceof Error ? err.message : "";
  const xlsxMessage = campaignXlsxErrorMessage(code);
  if (code === "xlsx_empty" || code === "list_empty") {
    return { error: "EMPTY_LIST", message: xlsxMessage || "A lista não tem números para conferir." };
  }
  return {
    error: "INVALID_FILE",
    message: xlsxMessage || "Não foi possível ler a lista. Use CSV, XLSX ou cole os números.",
  };
}

router.get("/admin/whatsapp/campaigns", requireAdminAuth, requireStoreWideAdmin, async (req, res) => {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  try {
    const campaigns = await listCampaigns(scope.tenantId);
    res.set("Cache-Control", "no-store");
    res.json({ campaigns, channels: await channelList() });
  } catch {
    console.warn("[WhatsApp disparo] lista falhou");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível ler os disparos." });
  }
});

router.post("/admin/whatsapp/campaigns/preview", requireAdminAuth, requireStoreWideAdmin, async (req, res) => {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  try {
    const contacts = contactsFromBody((req.body || {}) as Record<string, unknown>);
    if (contacts.length === 0) {
      res.status(400).json({
        error: "EMPTY_LIST",
        message: "A lista não tem números para conferir. Confira a planilha ou cole os telefones.",
      });
      return;
    }
    const preview = previewCampaignContacts(contacts);
    res.json({
      total: preview.total,
      valid: preview.valid,
      invalid: preview.invalid,
      duplicates: preview.duplicates,
      rows: preview.rows.slice(0, 200),
      contacts: preview.contacts,
    });
  } catch (err) {
    res.status(400).json(campaignListReadError(err));
  }
});

router.post("/admin/whatsapp/campaigns/test", requireAdminAuth, requireStoreWideAdmin, async (req, res) => {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  const body = (req.body || {}) as Record<string, unknown>;
  const instance = campaignInstanceKey(body.instanceKey) || "ka_bot";
  const phone = normalizeCampaignPhone(body.phone);
  const message = String(body.message || "").trim();
  if (!phone.ok) {
    res.status(400).json({ error: "INVALID_PHONE", message: `Número inválido: ${phone.reason}.` });
    return;
  }
  if (!message) {
    res.status(400).json({ error: "INVALID_MESSAGE", message: "Escreva a mensagem de texto." });
    return;
  }
  if (message.length > CAMPAIGN_MESSAGE_MAX) {
    res.status(400).json({ error: "INVALID_MESSAGE", message: "A mensagem passou de 4096 caracteres." });
    return;
  }
  if (!zapiInstanceReady(instance)) {
    res.status(503).json({ error: "ZAPI_NOT_CONFIGURED", message: "O canal escolhido ainda não tem credencial da Z-API." });
    return;
  }
  const connection = await checkCampaignInstanceConnection(instance);
  if (connection.state === "disconnected") {
    res.status(503).json({
      error: "WHATSAPP_DISCONNECTED",
      message: "O WhatsApp deste canal está desconectado na Z-API. Reconecte o número e tente de novo.",
    });
    return;
  }
  if (connection.state !== "connected") {
    res.status(503).json({
      error: "ZAPI_STATUS_UNAVAILABLE",
      message: "Não foi possível confirmar se o WhatsApp deste canal está conectado. Tente de novo em instantes.",
    });
    return;
  }
  const rendered = renderCampaignMessage(message, String(body.name || ""));
  const sent = await sendCampaignTest({ instance, phone: phone.phone, message: rendered });
  if (!sent.ok) {
    console.warn("[WhatsApp disparo] teste falhou", { instance, phoneMask: maskWhatsappPhone(phone.phone), error: sent.error });
    const disconnected = sent.error === "whatsapp_desconectado";
    res.status(disconnected ? 503 : 502).json({
      error: disconnected ? "WHATSAPP_DISCONNECTED" : "SEND_FAILED",
      message: disconnected
        ? "O WhatsApp deste canal está desconectado na Z-API. Reconecte o número e tente de novo."
        : "A Z-API não aceitou o envio de teste.",
    });
    return;
  }
  res.json({ ok: true });
});

router.post("/admin/whatsapp/campaigns", requireAdminAuth, requireStoreWideAdmin, async (req, res) => {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  const body = (req.body || {}) as Record<string, unknown>;
  const message = String(body.message || "").trim();
  const instance = campaignInstanceKey(body.instanceKey) || "ka_bot";
  const scheduledAt = parseSaoPauloDateTime(body.scheduledAtLocal || body.scheduledAt);
  if (!message) {
    res.status(400).json({ error: "INVALID_MESSAGE", message: "Escreva a mensagem de texto." });
    return;
  }
  if (message.length > CAMPAIGN_MESSAGE_MAX) {
    res.status(400).json({ error: "INVALID_MESSAGE", message: "A mensagem passou de 4096 caracteres." });
    return;
  }
  if (!scheduledAt) {
    res.status(400).json({ error: "INVALID_SCHEDULE", message: "Informe a data e a hora de início no horário de Brasília." });
    return;
  }
  if (!zapiInstanceReady(instance)) {
    res.status(503).json({ error: "ZAPI_NOT_CONFIGURED", message: "O canal escolhido ainda não tem credencial da Z-API." });
    return;
  }
  if (!campaignBodyHasSource(body)) {
    res.status(400).json({ error: "NEED_SOURCE", message: "Confira a lista de novo antes de agendar." });
    return;
  }
  let preview;
  try {
    preview = previewCampaignContacts(parseCampaignSource(body, parseCampaignXlsx));
  } catch (err) {
    res.status(400).json(campaignListReadError(err));
    return;
  }
  if (Array.isArray(body.contacts) && body.contacts.length > 0) {
    const submitted = previewCampaignContacts(submittedContacts(body));
    if (!campaignContactsMatch(preview.contacts, submitted.contacts)) {
      res.status(409).json({ error: "PREVIEW_STALE", message: "A lista mudou. Confira os números de novo antes de agendar." });
      return;
    }
  }
  if (preview.valid < 1) {
    res.status(400).json({ error: "NO_RECIPIENTS", message: "Inclua pelo menos um número válido." });
    return;
  }
  if (preview.valid > CAMPAIGN_RECIPIENT_MAX) {
    res.status(400).json({ error: "TOO_MANY", message: "A lista passou de 5000 números válidos." });
    return;
  }
  try {
    const id = await insertCampaign({
      tenantId: scope.tenantId,
      name: String(body.name || "").trim().slice(0, 120) || null,
      message,
      instanceKey: instance,
      scheduledAt,
      pacing: normalizeCampaignPacing({
        batchSize: body.batchSize as number,
        batchIntervalMinutes: body.batchIntervalMinutes as number,
        delayMinSeconds: body.delayMinSeconds as number,
        delayMaxSeconds: body.delayMaxSeconds as number,
        windowStart: body.windowStart as string,
        windowEnd: body.windowEnd as string,
        consecutiveFailureThreshold: body.consecutiveFailureThreshold as number,
      }),
      createdBy: scope.username || null,
      contacts: preview.contacts,
      autoReply: normalizeCampaignAutoReply({
        enabled: campaignAutoReplySupported(instance) ? body.autoReplyEnabled : false,
        message: body.autoReplyMessage,
        keywords: body.autoReplyKeywords,
      }),
    });
    res.status(201).json({ id });
  } catch {
    console.warn("[WhatsApp disparo] gravação falhou");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível agendar o disparo." });
  }
});

router.get("/admin/whatsapp/campaigns/:id", requireAdminAuth, requireStoreWideAdmin, async (req, res) => {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  try {
    const detail = await getCampaignDetail(scope.tenantId, String(req.params.id || ""));
    if (!detail) {
      res.status(404).json({ error: "NOT_FOUND", message: "Disparo não encontrado." });
      return;
    }
    res.set("Cache-Control", "no-store");
    res.json(detail);
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível ler o disparo." });
  }
});

async function mutateCampaign(
  req: Request,
  res: Response,
  action: "pause" | "resume" | "cancel",
): Promise<void> {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  const id = String(req.params.id || "");
  const current = await loadCampaignForTenant(scope.tenantId, id);
  if (!current) {
    res.status(404).json({ error: "NOT_FOUND", message: "Disparo não encontrado." });
    return;
  }
  const locked = await mysqlCampaignStore.lockCampaign(id);
  if (!locked) {
    res.status(409).json({ error: "BUSY", message: "Este disparo está sendo processado. Tente de novo." });
    return;
  }
  try {
    if (action === "pause") await pauseCampaign(mysqlCampaignStore, id, "Pausado pelo admin.");
    if (action === "resume") await resumeCampaign(mysqlCampaignStore, id, Date.now());
    if (action === "cancel") await cancelCampaign(mysqlCampaignStore, id);
    const detail = await getCampaignDetail(scope.tenantId, id);
    res.json(detail);
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível atualizar o disparo." });
  } finally {
    await mysqlCampaignStore.unlockCampaign(id);
  }
}

router.post("/admin/whatsapp/campaigns/:id/pause", requireAdminAuth, requireStoreWideAdmin, (req, res) => {
  void mutateCampaign(req, res, "pause");
});
router.post("/admin/whatsapp/campaigns/:id/resume", requireAdminAuth, requireStoreWideAdmin, (req, res) => {
  void mutateCampaign(req, res, "resume");
});
router.post("/admin/whatsapp/campaigns/:id/cancel", requireAdminAuth, requireStoreWideAdmin, (req, res) => {
  void mutateCampaign(req, res, "cancel");
});

router.patch("/admin/whatsapp/campaigns/:id", requireAdminAuth, requireStoreWideAdmin, async (req, res) => {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  const id = String(req.params.id || "");
  const current = await loadCampaignForTenant(scope.tenantId, id);
  if (!current) {
    res.status(404).json({ error: "NOT_FOUND", message: "Disparo não encontrado." });
    return;
  }
  if (!canEditCampaign(current.status)) {
    res.status(409).json({ error: "NOT_EDITABLE", message: "Disparo encerrado não pode ser editado." });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const message = String(body.message || "").trim();
  if (!message) {
    res.status(400).json({ error: "INVALID_MESSAGE", message: "Escreva a mensagem de texto." });
    return;
  }
  if (message.length > CAMPAIGN_MESSAGE_MAX) {
    res.status(400).json({ error: "INVALID_MESSAGE", message: "A mensagem passou de 4096 caracteres." });
    return;
  }
  const pacing = normalizeCampaignPacing({
    batchSize: body.batchSize as number,
    batchIntervalMinutes: body.batchIntervalMinutes as number,
    delayMinSeconds: body.delayMinSeconds as number,
    delayMaxSeconds: body.delayMaxSeconds as number,
    windowStart: body.windowStart as string,
    windowEnd: body.windowEnd as string,
    consecutiveFailureThreshold: body.consecutiveFailureThreshold as number,
  });
  const name = String(body.name || "").trim().slice(0, 120) || null;
  const locked = await mysqlCampaignStore.lockCampaign(id);
  if (!locked) {
    res.status(409).json({ error: "BUSY", message: "Este disparo está sendo processado. Tente de novo." });
    return;
  }
  try {
    const saved = await updateCampaignDetails(scope.tenantId, id, { name, message, pacing });
    if (!saved) {
      res.status(409).json({ error: "NOT_EDITABLE", message: "Disparo encerrado não pode ser editado." });
      return;
    }
    const detail = await getCampaignDetail(scope.tenantId, id);
    res.json(detail);
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível salvar as alterações." });
  } finally {
    await mysqlCampaignStore.unlockCampaign(id);
  }
});

router.patch("/admin/whatsapp/campaigns/:id/auto-reply", requireAdminAuth, requireStoreWideAdmin, async (req, res) => {
  const scope = denyIfUnavailable(req, res);
  if (!scope) return;
  const id = String(req.params.id || "");
  const current = await loadCampaignForTenant(scope.tenantId, id);
  if (!current) {
    res.status(404).json({ error: "NOT_FOUND", message: "Disparo não encontrado." });
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const autoReply = normalizeCampaignAutoReply({
    enabled: body.autoReplyEnabled ?? body.enabled,
    message: body.autoReplyMessage ?? body.message,
    keywords: body.autoReplyKeywords ?? body.keywords,
  });
  if (autoReply.message.length > CAMPAIGN_MESSAGE_MAX) {
    res.status(400).json({ error: "INVALID_MESSAGE", message: "A resposta automática passou de 4096 caracteres." });
    return;
  }
  if (autoReply.enabled && !campaignAutoReplySupported(current.instanceKey)) {
    res.status(400).json({
      error: "AUTO_REPLY_CHANNEL",
      message: "A resposta automática funciona no Ka bot e no canal Principal.",
    });
    return;
  }
  try {
    const saved = await updateCampaignAutoReply(scope.tenantId, id, autoReply);
    if (!saved) {
      res.status(404).json({ error: "NOT_FOUND", message: "Disparo não encontrado." });
      return;
    }
    await requeueWaitingCampaignAutoReplies({
      campaignId: id,
      enabled: autoReply.enabled,
      message: autoReply.message,
    });
    const detail = await getCampaignDetail(scope.tenantId, id);
    res.json(detail);
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível salvar a resposta automática." });
  }
});

async function receiveCampaignWebhook(req: Request, res: Response): Promise<void> {
  const auth = authorizeCampaignWebhook({
    pathSecret: req.params.secret,
    headerSecret: req.get("x-zapi-campaign-webhook-secret"),
  });
  if (!auth.ok) {
    console.warn("[WhatsApp disparo] inbound", { outcome: "auth", status: auth.status, error: auth.error });
    res.status(auth.status).json({ error: auth.error });
    return;
  }
  await handleCampaignInboundSafe(req.body);
  res.status(200).json({ ok: true });
}

router.post("/whatsapp/campaigns/inbound", (req, res) => {
  void receiveCampaignWebhook(req, res);
});
router.post("/whatsapp/campaigns/inbound/:secret", (req, res) => {
  void receiveCampaignWebhook(req, res);
});

export default router;
