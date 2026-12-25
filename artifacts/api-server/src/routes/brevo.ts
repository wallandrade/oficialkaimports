import { Router, type IRouter } from "express";
import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requirePrimaryAdmin } from "./admin-auth";
import {
  BREVO_SENDER_EMAIL_KEY,
  BREVO_SENDER_NAME_KEY,
  listActiveBrevoSenders,
  syncCustomersToBrevo,
  testBrevoConnection,
} from "../lib/brevo";
import { normalizeResetEmail } from "../lib/customer-password-reset-core";

const router: IRouter = Router();

async function getSettingValue(key: string): Promise<string> {
  const rows = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key)).limit(1);
  return String(rows[0]?.value || "").trim();
}

async function setSetting(key: string, value: string): Promise<void> {
  const existing = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key)).limit(1);
  if (existing.length > 0) {
    await db.update(siteSettingsTable).set({ value, updatedAt: new Date() }).where(eq(siteSettingsTable.key, key));
  } else {
    await db.insert(siteSettingsTable).values({
      key,
      value,
      updatedAt: new Date(),
    });
  }
}

// GET /api/admin/brevo/config — get current Brevo config
router.get("/admin/brevo/config", requirePrimaryAdmin, async (_req, res) => {
  try {
    const apiKey = await getSettingValue("brevo_api_key");
    const configured = !!apiKey;
    const senderEmail = await getSettingValue(BREVO_SENDER_EMAIL_KEY);
    const senderName = await getSettingValue(BREVO_SENDER_NAME_KEY);

    res.json({
      configured,
      apiKeySet: configured ? "***" : null,
      senderEmail: senderEmail || null,
      senderName: senderName || null,
      // "Esqueci a senha" da loja só envia com chave e remetente.
      passwordResetReady: configured && !!senderEmail,
    });
  } catch (err) {
    console.error("[BREVO] Config error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar configuração." });
  }
});

// PUT /api/admin/brevo/config — API key e remetente dos e-mails (esqueci a senha)
router.put("/admin/brevo/config", requirePrimaryAdmin, async (req, res) => {
  try {
    const body = (req.body || {}) as { apiKey?: unknown; senderEmail?: unknown; senderName?: unknown };
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const hasSenderEmail = typeof body.senderEmail === "string";
    const hasSenderName = typeof body.senderName === "string";
    const storedKey = await getSettingValue("brevo_api_key");

    if (!apiKey && !storedKey) {
      res.status(400).json({ error: "INVALID_INPUT", message: "API key é obrigatória." });
      return;
    }
    if (!apiKey && !hasSenderEmail && !hasSenderName) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Nada para salvar." });
      return;
    }

    let senderEmail = "";
    if (hasSenderEmail) {
      const raw = String(body.senderEmail).trim();
      if (raw) {
        const normalized = normalizeResetEmail(raw);
        if (!normalized) {
          res.status(400).json({ error: "INVALID_INPUT", message: "E-mail remetente inválido." });
          return;
        }
        senderEmail = normalized;
      }
    }
    const senderName = hasSenderName ? String(body.senderName).trim().slice(0, 70) : "";

    if (apiKey) {
      const test = await testBrevoConnection(apiKey);
      if (!test.ok) {
        res.status(400).json({
          error: "INVALID_API_KEY",
          message: `Conexão com Brevo falhou: ${test.error}`,
        });
        return;
      }
      await setSetting("brevo_api_key", apiKey);
    }
    if (hasSenderEmail) await setSetting(BREVO_SENDER_EMAIL_KEY, senderEmail);
    if (hasSenderName) await setSetting(BREVO_SENDER_NAME_KEY, senderName);

    let warning: string | null = null;
    if (hasSenderEmail && senderEmail) {
      const senders = await listActiveBrevoSenders(apiKey || storedKey);
      if (senders && !senders.includes(senderEmail)) {
        warning = "Esse e-mail não aparece como remetente ativo no Brevo. Cadastre e confirme em Brevo > Senders, senão o e-mail de senha não sai.";
      }
    }

    res.json({ ok: true, message: "Configuração do Brevo salva.", warning });
  } catch (err) {
    console.error("[BREVO] Config update error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar configuração." });
  }
});

// POST /api/admin/brevo/sync-customers — sync customers to Brevo
router.post("/admin/brevo/sync-customers", requirePrimaryAdmin, async (req, res) => {
  try {
    const { listId } = req.body as { listId?: number };

    console.log(`[BREVO] Starting sync of customers to Brevo${listId ? ` (listId=${listId})` : ""}`);

    const result = await syncCustomersToBrevo(listId);

    if (result.synced === 0 && result.failed === 0) {
      res.status(400).json({
        ok: false,
        ...result,
      });
      return;
    }

    res.json({
      ok: result.failed === 0,
      ...result,
    });
  } catch (err) {
    console.error("[BREVO] Sync error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao sincronizar contatos." });
  }
});

export default router;
