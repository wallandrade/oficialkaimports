import { Router, type IRouter, type Response } from "express";
import { db, pool, siteSettingsTable, tenantSettingsTable } from "@workspace/db";
import { and, eq, isNull, or } from "drizzle-orm";
import { getAdminScope, requireAdminAuth } from "./admin-auth";
import { getR2MissingConfig, isR2Configured, uploadSiteSettingImageToR2 } from "../lib/r2";
import { DEFAULT_TENANT_ID, requirePublicTenantId, resolveExplicitDomainTenant, resolvePublicTenantId } from "../lib/tenant-context";
import {
  isPharmaCompactForbidden,
  publicStoreIdentity,
  publicStoreThemePreset,
  storeThemePresetWriteError,
} from "../lib/store-theme-preset";
import {
  classifyHiddenSettingWrite,
  hideAdminSecretSettings,
  isAdminHiddenSettingKey,
} from "../lib/admin-hidden-settings";
import {
  isMaskedGatewaySecret,
  maskGatewaySecret,
  PIX_GATEWAY_SETTING_KEYS,
} from "../lib/pix-gateway-credentials";
import {
  TENANT_SUPPLY_MARGIN_FIXED_BRL_KEY,
  TENANT_SUPPLY_MARGIN_PERCENT_KEY,
  TENANT_SYNC_PRODUCTS_FROM_LOJA1_KEY,
  syncAllLoja1ProductsToTenant,
} from "../lib/tenant-product-sync";
import { MOTOBOY_SLOT_HOURS_KEY, serializeMotoboySlotHours, validateMotoboySlotHours } from "../lib/motoboy-slot-hours";
import {
  CHECKOUT_CARRIER_PRIORITY_KEY,
  parseCheckoutCarrierPriority,
  serializeCheckoutCarrierPriority,
} from "../lib/checkout-carrier-priority";
import {
  isManualShippingDeadlineEnabled,
  normalizeShippingQueueManualHours,
  SHIPPING_QUEUE_MANUAL_ENABLED_KEY,
  SHIPPING_QUEUE_MANUAL_HOURS_KEY,
} from "../lib/shipping-queue-deadline";
import {
  normalizeShopeeProductUrl,
  parseShopeeRouteMessage,
  SHOPEE_ROUTE_MESSAGE_KEY,
  SHOPEE_ROUTE_PRODUCT_URL_KEY,
} from "../lib/shopee-route-core";
import { normalizeWhatsappChannelSetting, WHATSAPP_CHANNEL_SETTING_KEYS } from "../lib/whatsapp-outbound-policy";
import {
  decideSiteProtection,
  isSiteReleaseEnabled,
  normalizeSiteReleaseAt,
  normalizeSiteReleaseMessage,
  SITE_RELEASE_AT_KEY,
  SITE_RELEASE_ENABLED_KEY,
  SITE_RELEASE_KEYS,
  SITE_RELEASE_MESSAGE_KEY,
} from "../lib/site-release";
import { mergeTenantSettingRows } from "../lib/tenant-settings-rows";
import { parseStoreCategoryGroups, STORE_CATEGORY_GROUPS_KEY } from "../lib/store-category-groups";

const router: IRouter = Router();

const PUBLIC_KEYS  = [
  "logo", "banner_desktop", "banner_mobile", "catalog_banner_desktop", "catalog_banner_mobile", "site_name", "site_protected", "payment_protected",
  "checkout_enable_pix", "checkout_enable_card", "checkout_enable_whatsapp", "checkout_pix_gateway", "checkout_free_shipping_min_subtotal", "checkout_free_shipping_min_motoboy", "motoboy_eligible_product_ids", "checkout_mode",
  // Motoboy: Pix só da entrega, resto pago quando o motoboy chega
  "checkout_motoboy_pix_delivery_only",
  "checkout_insurance_enabled", "checkout_insurance_full_enabled", "checkout_insurance_reduced_enabled",
  "checkout_insurance_cashback_enabled",
  "checkout_insurance_percent", "checkout_insurance_reduced_percent", "checkout_insurance_keep_percent",
  "checkout_insurance_product_percent", "checkout_insurance_product_ids",
  "checkout_insurance_full_label", "checkout_insurance_full_description",
  "checkout_insurance_reduced_label", "checkout_insurance_reduced_description",
  "logo_scale",
  "catalog_banner_product_id",
  "support_whatsapp",
  "promo_countdown_enabled", "promo_countdown_datetime", "promo_countdown_text",
  "store_primary_color",
  "store_theme_preset",
  // Grupos do menu Categorias (tema Farmácia Compacta)
  STORE_CATEGORY_GROUPS_KEY,
];
const ALLOWED_KEYS = [
  ...PUBLIC_KEYS,
  "site_password", "payment_password",
  ...SITE_RELEASE_KEYS,
  TENANT_SYNC_PRODUCTS_FROM_LOJA1_KEY,
  TENANT_SUPPLY_MARGIN_PERCENT_KEY,
  TENANT_SUPPLY_MARGIN_FIXED_BRL_KEY,
  // Pix pela chave da loja (QR próprio); a chave fica no ambiente, não aqui
  "checkout_store_pix_chave_enabled",
  // Taxas do gateway permitidas
  "gateway_fee_percent",
  "gateway_fee_fixed",
  "gateway_fee_min",
  "gateway_withdraw_percent",
  "gateway_withdraw_fixed",
  PIX_GATEWAY_SETTING_KEYS.publicKey,
  PIX_GATEWAY_SETTING_KEYS.secretKey,
  // Webhook de saída (Pushcut/automations)
  "outbound_webhook_url",
  "outbound_webhook_secret",
  "outbound_webhook_enabled",
  "outbound_webhook_event_new_order",
  "outbound_webhook_event_order_paid",
  "n8n_order_paid_webhook_url",
  "n8n_order_paid_webhook_url_poly",
  "n8n_filmagem_webhook_url",
  "n8n_filmagem_webhook_url_poly",
  "n8n_tracking_webhook_url",
  "n8n_tracking_webhook_url_poly",
  "n8n_posted_webhook_url",
  "n8n_posted_webhook_url_poly",
  "n8n_out_for_delivery_webhook_url",
  "n8n_out_for_delivery_webhook_url_poly",
  "n8n_delivered_webhook_url",
  "n8n_delivered_webhook_url_poly",
  "n8n_support_webhook_url",
  "n8n_support_webhook_url_poly",
  "n8n_support_menu_webhook_url",
  "n8n_support_menu_webhook_url_poly",
  "n8n_second_instance_seller_slugs",
  "n8n_poly_instance_id",
  "n8n_whatsapp_support_token",
  "n8n_support_attendant_phone",
  "n8n_support_ignore_phones",
  "n8n_recovery_webhook_url",
  "n8n_delivery_correction_webhook_url",
  "n8n_recovery_enabled",
  "n8n_recovery_days",
  "n8n_recovery_daily_limit",
  "n8n_recovery_start_hour",
  "n8n_recovery_end_hour",
  "n8n_recovery_message",
  "whatsapp_support_menu",
  ...WHATSAPP_CHANNEL_SETTING_KEYS,
  // Admin helpers
  "admin_saved_brands",
  // Motoboy por km (só API de lookup; não são públicas)
  "motoboy_distance_enabled",
  "motoboy_origin_cep",
  "motoboy_distance_config",
  MOTOBOY_SLOT_HOURS_KEY,
  CHECKOUT_CARRIER_PRIORITY_KEY,
  SHIPPING_QUEUE_MANUAL_ENABLED_KEY,
  SHIPPING_QUEUE_MANUAL_HOURS_KEY,
  "flash_force_first_visit",
  SHOPEE_ROUTE_PRODUCT_URL_KEY,
  SHOPEE_ROUTE_MESSAGE_KEY,
];

const IMAGE_SETTING_KEYS = new Set([
  "logo",
  "banner_desktop",
  "banner_mobile",
  "catalog_banner_desktop",
  "catalog_banner_mobile",
]);

const HIDDEN_BACKUP_SETTING_KEYS = ["backup_last_status", "backup_alert_last_date"];

function stripHiddenBackupSettings(out: Record<string, string>): void {
  for (const key of HIDDEN_BACKUP_SETTING_KEYS) delete out[key];
}

function isTruthySetting(value: string | undefined): boolean {
  return ["1", "true", "on", "yes", "enabled"].includes(String(value || "").trim().toLowerCase());
}

function canManageSettings(scope: ReturnType<typeof getAdminScope>): boolean {
  if (!scope) return false;
  return scope.hasGlobalAccess;
}

function buildTenantSettingsTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(
      eq(tenantSettingsTable.tenantId, tenantId),
      isNull(tenantSettingsTable.tenantId),
      eq(tenantSettingsTable.tenantId, ""),
    );
  }

  return eq(tenantSettingsTable.tenantId, tenantId);
}

function isMissingTenantSettingsTableError(err: unknown): boolean {
  const e = err as { code?: string; message?: string; sqlMessage?: string } | null;
  const text = `${String(e?.message || "")} ${String(e?.sqlMessage || "")}`.toLowerCase();
  return String(e?.code || "") === "ER_NO_SUCH_TABLE" || text.includes("tenant_settings") && text.includes("doesn't exist");
}

async function ensureTenantSettingsTableExists(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tenant_settings (
      tenant_id VARCHAR(255) NOT NULL,
      \`key\` VARCHAR(255) NOT NULL,
      value TEXT NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (tenant_id, \`key\`),
      KEY tenant_settings_key_idx (\`key\`)
    )
  `);
}

async function getTenantSettingsMap(tenantId: string): Promise<Record<string, string>> {
  let rows: Array<typeof tenantSettingsTable.$inferSelect> = [];
  try {
    rows = await db
      .select()
      .from(tenantSettingsTable)
      .where(buildTenantSettingsTenantWhere(tenantId));
  } catch (err) {
    if (!isMissingTenantSettingsTableError(err)) throw err;
    await ensureTenantSettingsTableExists();
    rows = await db
      .select()
      .from(tenantSettingsTable)
      .where(buildTenantSettingsTenantWhere(tenantId));
  }

  const out = mergeTenantSettingRows(rows, tenantId, DEFAULT_TENANT_ID);

  if (tenantId === DEFAULT_TENANT_ID) {
    const legacyRows = await db.select().from(siteSettingsTable);
    for (const row of legacyRows) {
      if (!(row.key in out)) out[row.key] = row.value;
    }
  }

  return out;
}

async function deleteTenantSetting(tenantId: string, key: string): Promise<void> {
  try {
    await db.delete(tenantSettingsTable).where(and(buildTenantSettingsTenantWhere(tenantId), eq(tenantSettingsTable.key, key)));
  } catch (err) {
    if (!isMissingTenantSettingsTableError(err)) throw err;
    await ensureTenantSettingsTableExists();
    await db.delete(tenantSettingsTable).where(and(buildTenantSettingsTenantWhere(tenantId), eq(tenantSettingsTable.key, key)));
  }
  if (tenantId === DEFAULT_TENANT_ID) {
    await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
  }
}

async function upsertTenantSetting(tenantId: string, key: string, value: string): Promise<void> {
  try {
    await db
      .insert(tenantSettingsTable)
      .values({ tenantId, key, value, updatedAt: new Date() })
      .onDuplicateKeyUpdate({
        set: { value, updatedAt: new Date() },
      });
  } catch (err) {
    if (!isMissingTenantSettingsTableError(err)) throw err;
    await ensureTenantSettingsTableExists();
    await db
      .insert(tenantSettingsTable)
      .values({ tenantId, key, value, updatedAt: new Date() })
      .onDuplicateKeyUpdate({
        set: { value, updatedAt: new Date() },
      });
  }

  if (tenantId === DEFAULT_TENANT_ID) {
    await db
      .insert(siteSettingsTable)
      .values({ tenantId, key, value, updatedAt: new Date() })
      .onDuplicateKeyUpdate({
        set: { value, updatedAt: new Date() },
      });
    // Residual NULL ou '' da mesma chave não pode voltar a ganhar da linha tenant_loja1.
    await db.delete(tenantSettingsTable).where(and(
      eq(tenantSettingsTable.key, key),
      or(isNull(tenantSettingsTable.tenantId), eq(tenantSettingsTable.tenantId, "")),
    ));
  }
}

function respondSettingsStoreNotConfigured(res: Response): void {
  res.set("Cache-Control", "no-store");
  res.status(404).json({ store_not_configured: true, error: "store_not_configured" });
}

/** GET /api/settings — public, returns only safe display keys */
router.get("/settings", async (_req, res) => {
  try {
    const domainOverride = String(_req.query?.domain || "").trim();
    const tenantId = domainOverride
      ? await resolveExplicitDomainTenant(domainOverride)
      : await resolvePublicTenantId(_req as any);
    if (!tenantId) {
      respondSettingsStoreNotConfigured(res);
      return;
    }
    const allSettings = await getTenantSettingsMap(tenantId);
    const out: Record<string, string> = {};
    for (const key of PUBLIC_KEYS) {
      if (!(key in allSettings)) continue;
      if (key === "store_theme_preset") continue;
      out[key] = allSettings[key]!;
    }
    const themePreset = publicStoreThemePreset(tenantId, allSettings.store_theme_preset);
    if (themePreset) out.store_theme_preset = themePreset;
    Object.assign(out, publicStoreIdentity(tenantId));
    stripHiddenBackupSettings(out);
    res.json(out);
  } catch {
    res.json({});
  }
});

/** GET /api/admin/settings — admin only, returns all allowed keys */
router.get("/admin/settings", requireAdminAuth, async (req, res) => {
  try {
    const scope = getAdminScope(req);
    if (!canManageSettings(scope)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para gerenciar configurações." });
      return;
    }

    const tenantId = scope?.tenantId || DEFAULT_TENANT_ID;
    const allSettings = await getTenantSettingsMap(tenantId);
    const out: Record<string, string> = {};
    for (const key of ALLOWED_KEYS) {
      if (!(key in allSettings)) continue;
      if (key === "store_theme_preset" && isPharmaCompactForbidden(tenantId, allSettings[key])) continue;
      out[key] = allSettings[key]!;
    }
    for (const secretKey of [PIX_GATEWAY_SETTING_KEYS.publicKey, PIX_GATEWAY_SETTING_KEYS.secretKey]) {
      if (out[secretKey]) out[secretKey] = maskGatewaySecret(out[secretKey]!);
    }
    hideAdminSecretSettings(out);
    stripHiddenBackupSettings(out);
    res.set("Cache-Control", "no-store");
    res.json(out);
  } catch {
    res.status(500).json({});
  }
});

/** PUT /api/admin/settings/:key — admin only, upsert a setting value */
router.put("/admin/settings/:key", requireAdminAuth, async (req, res) => {
  try {
    const scope = getAdminScope(req);
    if (!canManageSettings(scope)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para gerenciar configurações." });
      return;
    }

    const tenantId = scope?.tenantId || DEFAULT_TENANT_ID;
    const key = String(req.params.key);
    if (!ALLOWED_KEYS.includes(key)) {
      res.status(400).json({ error: "INVALID_KEY" });
      return;
    }
    const { value } = req.body as { value?: string };
    if (isAdminHiddenSettingKey(key)) {
      const write = classifyHiddenSettingWrite(value);
      if (write === "keep") {
        res.json({ ok: true, unchanged: true });
        return;
      }
      if (write === "invalid") {
        res.status(400).json({ error: "INVALID_INPUT", message: "Apague o campo e digite o valor novo inteiro." });
        return;
      }
    }
    if (WHATSAPP_CHANNEL_SETTING_KEYS.includes(key as (typeof WHATSAPP_CHANNEL_SETTING_KEYS)[number])) {
      const trimmed = String(value || "").trim();
      if (!trimmed) {
        await deleteTenantSetting(tenantId, key);
        res.json({ ok: true });
        return;
      }
      const channel = normalizeWhatsappChannelSetting(key, trimmed);
      if (!channel) {
        res.status(400).json({ error: "INVALID_INPUT", message: "Escolha direto ou n8n." });
        return;
      }
      await upsertTenantSetting(tenantId, key, channel);
      res.json({ ok: true, value: channel });
      return;
    }
    if (key === "flash_force_first_visit") {
      if (!scope?.isPrimary) {
        res.status(403).json({ error: "FORBIDDEN", message: "Só o admin principal grava essa opção." });
        return;
      }
      const stored = String(value || "").trim() === "1" ? "1" : "0";
      await upsertTenantSetting(tenantId, key, stored);
      res.json({ ok: true, value: stored });
      return;
    }
    const themeWriteError = key === "store_theme_preset" ? storeThemePresetWriteError(tenantId, value) : null;
    if (themeWriteError) {
      res.status(400).json({ error: "INVALID_INPUT", message: themeWriteError });
      return;
    }
    if (
      (key === PIX_GATEWAY_SETTING_KEYS.publicKey || key === PIX_GATEWAY_SETTING_KEYS.secretKey)
      && isMaskedGatewaySecret(value)
    ) {
      res.json({ ok: true, unchanged: true });
      return;
    }
    if (key === STORE_CATEGORY_GROUPS_KEY) {
      const parsed = parseStoreCategoryGroups(value);
      if (!parsed.ok) {
        res.status(400).json({ error: "INVALID_INPUT", message: parsed.message });
        return;
      }
      if (parsed.groups.length === 0) {
        await deleteTenantSetting(tenantId, key);
        res.json({ ok: true });
        return;
      }
      const stored = JSON.stringify(parsed.groups);
      await upsertTenantSetting(tenantId, key, stored);
      res.json({ ok: true, value: stored });
      return;
    }
    if (key === SHOPEE_ROUTE_PRODUCT_URL_KEY || key === SHOPEE_ROUTE_MESSAGE_KEY) {
      const trimmed = String(value || "").trim();
      if (!trimmed) {
        await deleteTenantSetting(tenantId, key);
        res.json({ ok: true });
        return;
      }
      if (key === SHOPEE_ROUTE_PRODUCT_URL_KEY) {
        const url = normalizeShopeeProductUrl(trimmed);
        if (!url) {
          res.status(400).json({ error: "INVALID_INPUT", message: "O link da Shopee precisa ser https." });
          return;
        }
        await upsertTenantSetting(tenantId, key, url);
        res.json({ ok: true, value: url });
        return;
      }
      const parsed = parseShopeeRouteMessage(trimmed);
      if (!parsed.ok || !parsed.value) {
        res.status(400).json({
          error: "INVALID_INPUT",
          message: parsed.ok ? "Informe a mensagem da Rota Shopee." : parsed.message,
        });
        return;
      }
      await upsertTenantSetting(tenantId, key, parsed.value);
      res.json({ ok: true, value: parsed.value });
      return;
    }
    if (!value) {
      await deleteTenantSetting(tenantId, key);
      if (tenantId !== DEFAULT_TENANT_ID && (key === TENANT_SUPPLY_MARGIN_PERCENT_KEY || key === TENANT_SUPPLY_MARGIN_FIXED_BRL_KEY)) {
        const settings = await getTenantSettingsMap(tenantId);
        if (isTruthySetting(settings[TENANT_SYNC_PRODUCTS_FROM_LOJA1_KEY])) {
          await syncAllLoja1ProductsToTenant(tenantId);
        }
      }
    } else {
      let storedValue = value;
      if (key === "store_theme_preset") {
        storedValue = String(value).trim().toLowerCase();
      }
      if (key === MOTOBOY_SLOT_HOURS_KEY) {
        const parsed = validateMotoboySlotHours(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_INPUT", message: parsed.message });
          return;
        }
        storedValue = serializeMotoboySlotHours(parsed.periods);
      }
      if (key === CHECKOUT_CARRIER_PRIORITY_KEY) {
        const parsed = parseCheckoutCarrierPriority(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_INPUT", message: parsed.message });
          return;
        }
        storedValue = serializeCheckoutCarrierPriority(parsed.carriers);
      }
      if (key === SHIPPING_QUEUE_MANUAL_HOURS_KEY) {
        const parsed = normalizeShippingQueueManualHours(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_INPUT", message: parsed.message });
          return;
        }
        storedValue = parsed.value;
      }
      if (key === SHIPPING_QUEUE_MANUAL_ENABLED_KEY) {
        storedValue = isManualShippingDeadlineEnabled(value) ? "1" : "0";
      }
      if (key === SITE_RELEASE_ENABLED_KEY) {
        storedValue = isSiteReleaseEnabled(value) ? "1" : "0";
      }
      if (key === SITE_RELEASE_AT_KEY) {
        const parsed = normalizeSiteReleaseAt(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_INPUT", message: parsed.message });
          return;
        }
        storedValue = parsed.value;
      }
      if (key === SITE_RELEASE_MESSAGE_KEY) {
        const parsed = normalizeSiteReleaseMessage(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_INPUT", message: parsed.message });
          return;
        }
        if (!parsed.value) {
          await deleteTenantSetting(tenantId, key);
          res.json({ ok: true });
          return;
        }
        storedValue = parsed.value;
      }
      if (IMAGE_SETTING_KEYS.has(key) && value.startsWith("data:image/")) {
        if (!isR2Configured()) {
          res.status(503).json({
            error: "R2_NOT_CONFIGURED",
            message: "Cloudflare R2 não está configurado no servidor.",
            missing: getR2MissingConfig(),
          });
          return;
        }
        storedValue = await uploadSiteSettingImageToR2({ dataUrl: value, settingKey: key });
      }
      await upsertTenantSetting(tenantId, key, storedValue);

      if (tenantId !== DEFAULT_TENANT_ID && (
        key === TENANT_SYNC_PRODUCTS_FROM_LOJA1_KEY ||
        key === TENANT_SUPPLY_MARGIN_PERCENT_KEY ||
        key === TENANT_SUPPLY_MARGIN_FIXED_BRL_KEY
      )) {
        const settings = await getTenantSettingsMap(tenantId);
        const enabled = key === TENANT_SYNC_PRODUCTS_FROM_LOJA1_KEY
          ? isTruthySetting(storedValue)
          : isTruthySetting(settings[TENANT_SYNC_PRODUCTS_FROM_LOJA1_KEY]);
        if (enabled) {
          await syncAllLoja1ProductsToTenant(tenantId);
        }
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("[Settings] Error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** POST /api/verify-password — public endpoint to verify site or payment password */
router.post("/verify-password", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req, res);
    if (!tenantId) return;
    const { type, password } = req.body as { type?: string; password?: string };
    if (!type || !password) { res.status(400).json({ ok: false }); return; }
    const key = type === "payment" ? "payment_password" : "site_password";
    const settings = await getTenantSettingsMap(tenantId);
    const stored = settings[key];
    if (!stored) { res.json({ ok: true, protected: false }); return; }
    res.json({ ok: password === stored, protected: true });
  } catch {
    res.status(500).json({ ok: false });
  }
});

/** GET /api/is-protected — check if site/payment is password protected */
router.get("/is-protected", async (_req, res) => {
  try {
    const tenantId = await requirePublicTenantId(_req as any, res);
    if (!tenantId) return;
    const settings = await getTenantSettingsMap(tenantId);
    const decision = decideSiteProtection(settings, new Date());
    res.set("Cache-Control", "no-store");
    res.json(decision);
  } catch {
    res.set("Cache-Control", "no-store");
    res.json({ site: false, payment: false, release: null });
  }
});

/** DELETE /api/admin/settings/:key — remove a setting (restore default) */
router.delete("/admin/settings/:key", requireAdminAuth, async (req, res) => {
  try {
    const scope = getAdminScope(req);
    if (!canManageSettings(scope)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para gerenciar configurações." });
      return;
    }

    const tenantId = scope?.tenantId || DEFAULT_TENANT_ID;
    const key = String(req.params.key);
    if (!ALLOWED_KEYS.includes(key)) {
      res.status(400).json({ error: "INVALID_KEY" });
      return;
    }
    await deleteTenantSetting(tenantId, key);
    res.json({ ok: true });
  } catch (err) {
    console.error("[Settings] Delete error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
