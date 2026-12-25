import { Router, type IRouter, type Request, type Response } from "express";
import { db, orderShipmentsTable, ordersTable } from "@workspace/db";
import { and, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getAdminScope, requireAdminAuth } from "./admin-auth";
import { getCustomerSession, requireCustomerAuth } from "../middlewares/customer-auth";
import { DEFAULT_TENANT_ID, requirePublicTenantId } from "../lib/tenant-context";
import { actorFromAdminRequest, addOrderEvent } from "../lib/order-events";
import { withDeliveryCorrection } from "../lib/delivery-correction";
import { notifyOrderTrackingWhatsapp } from "../lib/whatsapp-n8n";
import { carrierDisplayName, isAllowedManualCarrier } from "../lib/carrier-loss";
import {
  attachLossAlerts,
  createUnlinkedCarrierLoss,
  getCarrierLossState,
  listCarrierLossBoard,
  lossPackageId,
  removeCarrierLoss,
  removeUnlinkedCarrierLoss,
  upsertCarrierLoss,
} from "../lib/carrier-loss-store";
import { attachDeliveryHints } from "../lib/carrier-delivery-hint-store";
import { isStandardShipping } from "../lib/order-logistics-calendar";
import { buildCallbackUrl } from "../gateway";
import { getR2MissingConfig, isR2Configured, readStoredShipmentLabelPdf, uploadShipmentLabelPdfToR2 } from "../lib/r2";
import { inlinePdfContentDisposition, shipmentLabelPdfFilename, shipmentPoolLabel } from "../lib/shipment-label-filename";
import {
  ENVIOECOM_DEFAULT_SHIPMENT_ITEM_NAME,
  ENVIOECOM_DEFAULT_SHIPMENT_ITEM_QUANTITY,
  ENVIOECOM_DEFAULT_SHIPMENT_ITEM_UNIT_COST,
  consumeEnvioEcomShipmentItem,
  loadEnvioEcomConfig,
  loadShipmentItemSettings,
  maskSecret,
  saveEnvioEcomConfig,
  saveShipmentItemSettings,
} from "../lib/envioecom-config";
import { ShipmentItemConfigError } from "../lib/envioecom-shipment-item";
import {
  createEnvioEcomClientForAccount,
  createEnvioEcomExtraAccount,
  deleteEnvioEcomAccount,
  getEnvioEcomAccountNameMap,
  hasAnyEnvioEcomAccount,
  isEnvioEcomAccountConfigured,
  listEnvioEcomAccounts,
  listEnvioEcomLoginsByStore,
  orderEnvioEcomAccountsForFallback,
  pickWriteEnvioEcomAccount,
  toAdminEnvioEcomAccount,
  toPublicEnvioEcomAccount,
  updateEnvioEcomAccount,
  type EnvioEcomAccountAuth,
} from "../lib/envioecom-accounts";
import { EnvioEcomApiError, envioEcomResponseStatus, type EnvioEcomClient } from "../lib/envioecom-client";
import {
  capEnvioEcomDeclaredValue,
  carrierDeclaredLimitFromQuote,
  fitDeclaredShipmentItems,
} from "../lib/envioecom-declared-cap";
import { assessCreatedShipment } from "../lib/envioecom-create-result";
import {
  buildConsolidatedQuotePackage,
  buildGenericShipmentItem,
  formatDimension,
  formatMoney,
  formatWeight,
} from "../lib/envioecom-package";
import { isLabelBlockedStatus, isProvisionalBarcode, isUsableLabelBarcode, classifyEnvioEcomTrackingGroup, isOpenEnvioEcomTrackingStatus, resolveStatusAfterLabelGenerated, trackingEventsNewestFirst, trackingHistoryMissingLocation } from "../lib/envioecom-status";
import {
  buildNextExternalOrderNumber,
  digitsOnly,
  findOrderForEnvioEcomWebhook,
  hasActiveEnvioEcomShipmentBinding,
  hasEnvioEcomShipmentBinding,
  isDuplicateOrderIdError,
  parseShipmentDetails,
  persistEnvioEcomShipment,
  parseEnvioEcomLinkRef,
  describeEnvioEcomRecipientIssues,
  sanitizeDocument,
  sanitizeUf,
  shipmentEventMatchesOrder,
  unlinkEnvioEcomBinding,
} from "../lib/envioecom-order";
import { bindEnvioEcomFieldsToPackage, buildPackageExternalOrderNumber, packageHasOwnEnvioEcomRef, shipmentRefBelongsToOtherPackage } from "../lib/order-shipments-logic";
import {
  findPackageForEnvioEcomWebhook,
  isSplitShipments,
  listOrderShipments,
  listOrderShipmentsByOrderIds,
  mappedPackagesForOrder,
  persistEnvioEcomPackage,
  OrderShipmentError,
  unlinkPackageEnvioEcomBinding,
} from "../lib/order-shipments";
import { markOpenReshipmentSentIfLabeled } from "../lib/reshipments";
import { parseKaInventoryExitPool, pickYuryInventoryPassword } from "../lib/yury-inventory";
import { buildControlTower, resolveTowerPeriod, type TowerCandidate } from "../lib/shipping-control-tower";

const router: IRouter = Router();

function buildOrderTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(ordersTable.tenantId, tenantId), isNull(ordersTable.tenantId), eq(ordersTable.tenantId, ""));
  }
  return eq(ordersTable.tenantId, tenantId);
}

function canManageEnvioEcom(scope: ReturnType<typeof getAdminScope>): boolean {
  return !!scope?.hasGlobalAccess;
}

function requireEnvioEcomAdmin(req: Request, res: Response): { tenantId: string; isPrimary: boolean } | null {
  const scope = getAdminScope(req);
  if (!scope) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
    return null;
  }
  if (!canManageEnvioEcom(scope)) {
    res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para gerenciar EnvioEcom." });
    return null;
  }
  return { tenantId: scope.tenantId || DEFAULT_TENANT_ID, isPrimary: !!scope.isPrimary };
}

function sendEnvioEcomError(res: Response, err: unknown, orderId?: string) {
  const send = (status: number, body: { error: string; message: string; details?: unknown }) => {
    if (!orderId) {
      res.status(status).json(body);
      return;
    }
    void withDeliveryCorrection(orderId, body).then((payload) => {
      if (!res.headersSent) res.status(status).json(payload);
    }).catch(() => {
      if (!res.headersSent) res.status(status).json(body);
    });
  };
  if (err instanceof ShipmentItemConfigError) {
    send(400, { error: "INVALID_INPUT", message: err.message });
    return;
  }
  if (err instanceof OrderShipmentError) {
    send(400, { error: err.code, message: err.message });
    return;
  }
  if (err instanceof EnvioEcomApiError) {
    console.warn("[EnvioEcom]", {
      code: err.code,
      message: err.message,
      httpStatus: err.httpStatus,
      details: err.details,
    });
    send(envioEcomResponseStatus(err.code, err.httpStatus), {
      error: err.code,
      message: err.message,
      details: err.details,
    });
    return;
  }
  console.error("[EnvioEcom]", err);
  send(500, { error: "INTERNAL_ERROR", message: "Erro na integração EnvioEcom." });
}

function rejectNoAccounts(res: Response) {
  res.status(503).json({
    error: "ENVIOECOM_NOT_CONFIGURED",
    message: "Cadastre uma API EnvioEcom em Configurações.",
  });
}

function logEnvioEcomOp(
  op: "quote" | "create" | "labels",
  fields: Record<string, unknown>,
) {
  console.log("[EnvioEcom]", { op, ...fields });
}

async function withEnvioEcomAccount(
  tenantId: string,
  accountId: string | undefined,
  res: Response,
  op: "quote" | "create",
): Promise<{ client: EnvioEcomClient; account: EnvioEcomAccountAuth } | null> {
  const picked = pickWriteEnvioEcomAccount(await listEnvioEcomAccounts(tenantId), accountId);
  if ("error" in picked && picked.error === "NONE") {
    rejectNoAccounts(res);
    return null;
  }
  if ("error" in picked && picked.error === "ACCOUNT_REQUIRED") {
    logEnvioEcomOp(op, { phase: "rejected", error: "ACCOUNT_REQUIRED" });
    res.status(400).json({
      error: "ACCOUNT_REQUIRED",
      message: "Há mais de uma conta EnvioEcom. Escolha em qual conta cotar e criar o envio.",
    });
    return null;
  }
  if ("error" in picked) {
    logEnvioEcomOp(op, { phase: "rejected", error: "NOT_FOUND", accountId: String(accountId || "").trim() || null });
    res.status(404).json({ error: "NOT_FOUND", message: "Conta EnvioEcom não encontrada." });
    return null;
  }
  return {
    client: createEnvioEcomClientForAccount(tenantId, picked.account),
    account: picked.account,
  };
}

function isFallbackMiss(err: unknown): boolean {
  if (!(err instanceof EnvioEcomApiError)) return false;
  return err.httpStatus === 404
    || err.httpStatus === 400
    || err.httpStatus === 401
    || err.httpStatus === 403
    || err.code === "SHIPMENT_NOT_FOUND";
}

async function withEnvioEcomAccountFallback<T>(
  tenantId: string,
  preferredId: string | null | undefined,
  res: Response,
  fn: (client: EnvioEcomClient, account: EnvioEcomAccountAuth) => Promise<T>,
  isFound: (result: T) => boolean,
): Promise<{ result: T; account: EnvioEcomAccountAuth } | null> {
  const ordered = orderEnvioEcomAccountsForFallback(await listEnvioEcomAccounts(tenantId), preferredId);
  if (!ordered.length) {
    rejectNoAccounts(res);
    return null;
  }
  let lastError: unknown = null;
  let lastHit: { result: T; account: EnvioEcomAccountAuth } | null = null;
  for (const account of ordered) {
    try {
      const result = await fn(createEnvioEcomClientForAccount(tenantId, account), account);
      lastHit = { result, account };
      if (isFound(result)) return lastHit;
    } catch (err) {
      lastError = err;
      if (isFallbackMiss(err)) continue;
      throw err;
    }
  }
  if (lastHit) return lastHit;
  if (lastError) throw lastError;
  return null;
}

async function loadTenantOrder(orderId: string, tenantId: string) {
  const rows = await db
    .select()
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), buildOrderTenantWhere(tenantId)))
    .limit(1);
  return rows[0] || null;
}

function publicWebhookUrl(req: Request): string {
  const envBase = String(process.env.PUBLIC_API_URL || process.env.API_PUBLIC_URL || "").trim().replace(/\/$/, "");
  if (envBase) return `${envBase}/api/webhook/envioecom`;
  return buildCallbackUrl(req as never, "/webhook/envioecom");
}

function mapEnvioEcomOrder(
  order: typeof ordersTable.$inferSelect,
  extra?: { accountName?: string | null; packages?: unknown[] },
) {
  const events = trackingEventsNewestFirst(order.envioecomStatusHistory, 80);
  const accountId = order.envioecomAccountId ?? null;
  const packages = Array.isArray(extra?.packages) ? extra!.packages : [];
  return {
    id: order.id,
    orderNumber: order.orderNumber ?? null,
    clientName: order.clientName,
    clientPhone: order.clientPhone ?? null,
    sellerCode: order.sellerCode ?? null,
    status: order.status,
    enviado: !!order.enviado,
    shippingType: order.shippingType,
    trackingCode: order.trackingCode ?? null,
    trackingLabelUrl: order.trackingLabelUrl ?? null,
    envioecomShipmentId: order.envioecomShipmentId ?? null,
    envioecomBarcode: order.envioecomBarcode ?? null,
    envioecomTrackingKey: order.envioecomTrackingKey ?? null,
    envioecomDeliveryMode: order.envioecomDeliveryMode ?? null,
    envioecomStatus: order.envioecomStatus ?? null,
    envioecomStatusUpdatedAt: order.envioecomStatusUpdatedAt?.toISOString?.() ?? order.envioecomStatusUpdatedAt ?? null,
    envioecomStatusHistory: order.envioecomStatusHistory ?? [],
    events,
    lastEvents: events.slice(0, 5),
    envioecomLabelUrl: order.envioecomLabelUrl ?? null,
    envioecomFreightCost: order.envioecomFreightCost != null ? Number(order.envioecomFreightCost) : null,
    envioecomExternalOrderNumber: order.envioecomExternalOrderNumber ?? null,
    envioecomAccountId: accountId,
    envioecomAccountName: extra?.accountName || null,
    trackingGroup: classifyEnvioEcomTrackingGroup(order.envioecomStatus),
    packages,
  };
}

async function mapEnvioEcomOrderWithPackages(
  order: typeof ordersTable.$inferSelect,
  extra?: { accountName?: string | null },
) {
  const packages = mappedPackagesForOrder(await listOrderShipments(order.id));
  return mapEnvioEcomOrder(order, { ...extra, packages });
}

function readPackageId(body: unknown): string | null {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  return String(record.packageId || "").trim() || null;
}

async function resolveEnvioEcomTarget(
  order: typeof ordersTable.$inferSelect,
  packageId: string | null,
) {
  const packages = await listOrderShipments(order.id);
  const split = isSplitShipments(packages);
  const id = String(packageId || "").trim();
  if (split && !id) {
    throw new OrderShipmentError("NEED_PACKAGE_ID", "Pedido dividido: informe packageId do pacote.");
  }
  if (!id) return { kind: "order" as const, packages, pkg: null, split };
  const pkg = packages.find((row) => row.id === id) || null;
  if (!pkg) {
    throw new OrderShipmentError("PACKAGE_NOT_FOUND", "Pacote não encontrado neste pedido.");
  }
  return { kind: "package" as const, packages, pkg, split };
}

function orderBoundFromPackage(
  order: typeof ordersTable.$inferSelect,
  pkg: Awaited<ReturnType<typeof listOrderShipments>>[number],
): typeof ordersTable.$inferSelect {
  return bindEnvioEcomFieldsToPackage(order, pkg);
}

function requireEnvioEcomBoardAdmin(req: Request, res: Response): { tenantId: string; sellerCode: string | null; hasGlobalAccess: boolean } | null {
  const scope = getAdminScope(req);
  if (!scope) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
    return null;
  }
  if (!scope.hasGlobalAccess && !scope.sellerCode) {
    res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para ver rastreios EnvioEcom." });
    return null;
  }
  return {
    tenantId: scope.tenantId || DEFAULT_TENANT_ID,
    sellerCode: scope.sellerCode,
    hasGlobalAccess: scope.hasGlobalAccess,
  };
}

function matchesTrackingQuery(order: ReturnType<typeof mapEnvioEcomOrder>, q: string): boolean {
  if (!q) return true;
  const hay = [
    order.id,
    order.orderNumber,
    order.clientName,
    order.clientPhone,
    order.envioecomBarcode,
    order.trackingCode,
    order.envioecomStatus,
    order.envioecomDeliveryMode,
    order.envioecomShipmentId,
    order.envioecomExternalOrderNumber,
    order.envioecomAccountName,
    order.envioecomAccountId,
  ].join(" ").toLowerCase();
  return hay.includes(q);
}

async function persistShipmentForAccount(
  order: typeof ordersTable.$inferSelect,
  patch: Parameters<typeof persistEnvioEcomShipment>[1],
  account?: EnvioEcomAccountAuth,
) {
  return persistEnvioEcomShipment(order, {
    ...patch,
    accountId: account?.accountId || patch.accountId || order.envioecomAccountId,
  });
}

async function refreshShipment(
  client: EnvioEcomClient,
  order: typeof ordersTable.$inferSelect,
  account?: EnvioEcomAccountAuth,
  options?: { skipTrackingWhatsapp?: boolean },
) {
  const details = await resolveLiveShipmentRefs(client, order, {});
  if (!details) return order;
  return persistShipmentForAccount(order, {
    ...parseShipmentDetails(details),
    skipTrackingWhatsapp: options?.skipTrackingWhatsapp,
  }, account);
}

async function softRefreshPackagesWithFallback(tenantId: string, order: typeof ordersTable.$inferSelect) {
  const packages = await listOrderShipments(order.id);
  if (!isSplitShipments(packages)) return null;
  let current = order;
  for (const pkg of packages) {
    current = await softRefreshOnePackageWithFallback(tenantId, current, pkg);
  }
  return current;
}

async function softRefreshOnePackageWithFallback(
  tenantId: string,
  order: typeof ordersTable.$inferSelect,
  pkg: Parameters<typeof persistEnvioEcomPackage>[1],
) {
  const bound = orderBoundFromPackage(order, pkg);
  if (!bound.envioecomShipmentId && !isUsableLabelBarcode(bound.envioecomBarcode)) return order;
  const ordered = orderEnvioEcomAccountsForFallback(await listEnvioEcomAccounts(tenantId), bound.envioecomAccountId);
  for (const account of ordered) {
    try {
      const details = await resolveLiveShipmentRefs(createEnvioEcomClientForAccount(tenantId, account), bound, {});
      if (!details) continue;
      const persisted = await persistEnvioEcomPackage(order, pkg, {
        ...parseShipmentDetails(details),
        accountId: account.accountId,
      });
      return persisted.order;
    } catch (err) {
      if (isFallbackMiss(err)) continue;
      throw err;
    }
  }
  return order;
}

async function softRefreshOrderWithFallback(tenantId: string, order: typeof ordersTable.$inferSelect) {
  const splitRefresh = await softRefreshPackagesWithFallback(tenantId, order);
  if (splitRefresh) return splitRefresh;
  const ordered = orderEnvioEcomAccountsForFallback(await listEnvioEcomAccounts(tenantId), order.envioecomAccountId);
  for (const account of ordered) {
    try {
      const details = await resolveLiveShipmentRefs(createEnvioEcomClientForAccount(tenantId, account), order, {});
      if (details) return persistShipmentForAccount(order, parseShipmentDetails(details), account);
    } catch (err) {
      if (isFallbackMiss(err)) continue;
      throw err;
    }
  }
  return order;
}

function firstShipmentFromList(payload: unknown): unknown | null {
  const root = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const nested = root.data && typeof root.data === "object" && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : root;
  const candidates = [root.data, root.shipments, root.results, root.items, nested.shipments, nested.results, nested.items, nested.data];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const active = candidate.find((row) => !isLabelBlockedStatus(parseShipmentDetails(row).status));
    if (active) return active;
  }
  if (root.id || root.shipment_id || nested.id || nested.shipment_id) {
    return isLabelBlockedStatus(parseShipmentDetails(payload).status) ? null : payload;
  }
  return null;
}

async function tryEnvioEcomLookup(fn: () => Promise<unknown>): Promise<unknown | null> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof EnvioEcomApiError && (err.httpStatus === 404 || err.httpStatus === 400)) return null;
    throw err;
  }
}

async function lookupShipmentByRecipient(client: EnvioEcomClient, order: typeof ordersTable.$inferSelect): Promise<unknown | null> {
  const document = digitsOnly(order.clientDocument);
  const cep = digitsOnly(order.addressCep);
  const name = String(order.clientName || "").trim();
  const listParams: Record<string, string> = {};
  if (document) listParams.document_number = document;
  if (cep) listParams.zipcode = cep;
  if (name) listParams.receiver_name = name;
  if (Object.keys(listParams).length === 0) return null;
  const listed = await tryEnvioEcomLookup(() => client.list(listParams));
  return firstShipmentFromList(listed);
}

async function resolveLiveShipmentRefs(
  client: EnvioEcomClient,
  order: typeof ordersTable.$inferSelect,
  input: { shipmentId?: number; barcode?: string },
): Promise<unknown | null> {
  const explicitId = input.shipmentId && input.shipmentId > 0 ? input.shipmentId : undefined;
  const explicitBarcode = String(input.barcode || "").trim();
  const shipmentId = explicitId || Number(order.envioecomShipmentId || 0) || undefined;
  const barcode = explicitBarcode || String(order.envioecomBarcode || order.trackingCode || "").trim();
  const hadExplicit = Boolean(explicitId || explicitBarcode);

  if (shipmentId) {
    const byId = await tryEnvioEcomLookup(() => client.getById(shipmentId));
    if (byId) return byId;
  }

  if (barcode && !isProvisionalBarcode(barcode)) {
    const byCode = await tryEnvioEcomLookup(() => client.getByIdentifier(barcode));
    if (byCode) return byCode;
  }

  if (hadExplicit && explicitBarcode && /^\d+$/.test(explicitBarcode)) {
    const asId = Number(explicitBarcode);
    if (Number.isFinite(asId) && asId > 0 && asId !== shipmentId) {
      const byId = await tryEnvioEcomLookup(() => client.getById(asId));
      if (byId) return byId;
    }
  }

  if (hadExplicit) {
    const listed = await lookupShipmentByRecipient(client, order);
    if (listed) return listed;
    throw new EnvioEcomApiError(
      "SHIPMENT_NOT_FOUND",
      "Não encontramos esse envio na EnvioEcom. Confira o ID ou o código de rastreio.",
      404,
    );
  }

  if (!shipmentId && !(barcode && !isProvisionalBarcode(barcode))) {
    return null;
  }

  throw new EnvioEcomApiError(
    "SHIPMENT_NOT_FOUND",
    "Não encontramos esse envio na EnvioEcom. Confira o ID ou o código de rastreio.",
    404,
  );
}

router.get("/admin/envioecom/status", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const config = await loadEnvioEcomConfig(admin.tenantId);
    const accounts = (await listEnvioEcomAccounts(admin.tenantId)).map(toPublicEnvioEcomAccount);
    res.json({
      configured: accounts.some((account) => account.configured),
      hasToken: !!config.token,
      tokenMasked: maskSecret(config.token),
      hasEmail: !!config.email,
      originCep: config.originCep || null,
      carriers: config.carriers,
      defaults: config.defaults,
      accounts,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.get("/admin/envioecom/config", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const config = await loadEnvioEcomConfig(admin.tenantId);
    const accounts = (await listEnvioEcomAccounts(admin.tenantId)).map(toPublicEnvioEcomAccount);
    res.json({
      configured: accounts.some((account) => account.configured),
      tokenMasked: maskSecret(config.token),
      emailMasked: accounts.find((account) => account.id === "tenant")?.emailMasked || null,
      originCep: config.originCep || "",
      carriers: config.carriers,
      defaults: config.defaults,
      accounts,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.put("/admin/envioecom/config", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const body = req.body as Record<string, unknown>;
    await saveEnvioEcomConfig(admin.tenantId, {
      token: body.token === undefined ? undefined : String(body.token ?? ""),
      email: body.email === undefined ? undefined : String(body.email ?? ""),
      password: body.password === undefined ? undefined : String(body.password ?? ""),
      originCep: body.originCep === undefined ? undefined : String(body.originCep ?? ""),
      defaultWeight: body.defaultWeight === undefined ? undefined : String(body.defaultWeight ?? ""),
      defaultLength: body.defaultLength === undefined ? undefined : String(body.defaultLength ?? ""),
      defaultHeight: body.defaultHeight === undefined ? undefined : String(body.defaultHeight ?? ""),
      defaultWidth: body.defaultWidth === undefined ? undefined : String(body.defaultWidth ?? ""),
      carriers: body.carriers === undefined ? undefined : (Array.isArray(body.carriers) ? body.carriers.map(String) : String(body.carriers ?? "")),
    });
    const config = await loadEnvioEcomConfig(admin.tenantId);
    res.json({ ok: true, configured: config.configured, originCep: config.originCep });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.get("/admin/envioecom/accounts", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const accounts = (await listEnvioEcomAccounts(admin.tenantId)).map(toAdminEnvioEcomAccount);
    const stores = admin.isPrimary && admin.tenantId === DEFAULT_TENANT_ID
      ? await listEnvioEcomLoginsByStore()
      : [];
    res.set("Cache-Control", "no-store");
    res.json({ accounts, stores, configured: accounts.some((account) => account.configured) });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/accounts", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const account = await createEnvioEcomExtraAccount(admin.tenantId, {
      name: body.name == null ? undefined : String(body.name),
      token: body.token == null ? undefined : String(body.token),
      email: body.email == null ? undefined : String(body.email),
      password: body.password == null ? undefined : String(body.password),
      originCep: body.originCep == null ? undefined : String(body.originCep),
    });
    res.status(201).json({ ok: true, account: toPublicEnvioEcomAccount(account) });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.put("/admin/envioecom/accounts/:id", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const account = await updateEnvioEcomAccount(admin.tenantId, String(req.params.id), {
      name: body.name === undefined ? undefined : String(body.name ?? ""),
      token: body.token === undefined ? undefined : String(body.token ?? ""),
      email: body.email === undefined ? undefined : String(body.email ?? ""),
      password: body.password === undefined ? undefined : String(body.password ?? ""),
      originCep: body.originCep === undefined ? undefined : String(body.originCep ?? ""),
    });
    res.json({ ok: true, account: toPublicEnvioEcomAccount(account) });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.delete("/admin/envioecom/accounts/:id", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    await deleteEnvioEcomAccount(admin.tenantId, String(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.get("/admin/envioecom/shipment-item-name", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const item = await loadShipmentItemSettings(admin.tenantId);
    res.json({
      name: item.reserveName,
      quantity: item.quantity,
      unitCost: item.reserveUnitCost,
      items: item.items,
      valueMin: item.valueMin,
      valueMax: item.valueMax,
      reserveName: item.reserveName,
      reserveUnitCost: item.reserveUnitCost,
      defaultName: ENVIOECOM_DEFAULT_SHIPMENT_ITEM_NAME,
      defaultQuantity: ENVIOECOM_DEFAULT_SHIPMENT_ITEM_QUANTITY,
      defaultUnitCost: ENVIOECOM_DEFAULT_SHIPMENT_ITEM_UNIT_COST,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.put("/admin/envioecom/shipment-item-name", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const body = (req.body || {}) as {
      quantity?: string | number;
      items?: unknown;
      valueMin?: string | number | null;
      valueMax?: string | number | null;
    };
    const item = await saveShipmentItemSettings(admin.tenantId, {
      quantity: body.quantity,
      items: body.items,
      valueMin: body.valueMin,
      valueMax: body.valueMax,
    });
    res.json({
      ok: true,
      name: item.reserveName,
      quantity: item.quantity,
      unitCost: item.reserveUnitCost,
      items: item.items,
      valueMin: item.valueMin,
      valueMax: item.valueMax,
      reserveName: item.reserveName,
      reserveUnitCost: item.reserveUnitCost,
      defaultName: ENVIOECOM_DEFAULT_SHIPMENT_ITEM_NAME,
      defaultQuantity: ENVIOECOM_DEFAULT_SHIPMENT_ITEM_QUANTITY,
      defaultUnitCost: ENVIOECOM_DEFAULT_SHIPMENT_ITEM_UNIT_COST,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.get("/admin/envioecom/webhook", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const accounts = (await listEnvioEcomAccounts(admin.tenantId)).filter(isEnvioEcomAccountConfigured);
    const suggestedUrl = publicWebhookUrl(req);
    if (!accounts.length) {
      res.json({ url: null, enabled: false, suggestedUrl, accounts: [] });
      return;
    }
    const perAccount = [];
    for (const account of accounts) {
      try {
        const current = await createEnvioEcomClientForAccount(admin.tenantId, account).getWebhook();
        perAccount.push({
          id: account.accountId,
          name: account.name,
          url: current.url ?? null,
          enabled: !!current.enabled,
        });
      } catch (err) {
        perAccount.push({
          id: account.accountId,
          name: account.name,
          url: null,
          enabled: false,
          error: err instanceof EnvioEcomApiError ? err.message : "Falha ao ler webhook.",
        });
      }
    }
    const first = perAccount.find((row) => row.url) || perAccount[0];
    res.json({
      url: first?.url ?? null,
      enabled: !!first?.enabled,
      suggestedUrl,
      accounts: perAccount,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/webhook", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const accounts = (await listEnvioEcomAccounts(admin.tenantId)).filter(isEnvioEcomAccountConfigured);
    if (!accounts.length) {
      rejectNoAccounts(res);
      return;
    }
    const url = String((req.body as { url?: string })?.url || publicWebhookUrl(req)).trim();
    const registered = [];
    let lastMessage: string | undefined;
    for (const account of accounts) {
      try {
        const saved = await createEnvioEcomClientForAccount(admin.tenantId, account).setWebhook({ url, enabled: true });
        lastMessage = saved.message;
        registered.push({
          id: account.accountId,
          name: account.name,
          ok: true,
          url: saved.url ?? url,
        });
      } catch (err) {
        registered.push({
          id: account.accountId,
          name: account.name,
          ok: false,
          error: err instanceof EnvioEcomApiError ? err.message : "Falha ao registrar webhook.",
        });
      }
    }
    const okCount = registered.filter((row) => row.ok).length;
    if (!okCount) {
      res.status(400).json({ error: "WEBHOOK_FAILED", message: "Não foi possível registrar o webhook em nenhuma conta.", accounts: registered });
      return;
    }
    res.json({
      ok: true,
      url,
      enabled: true,
      message: lastMessage,
      registered: okCount,
      accounts: registered,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/orders/:id/quote", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (!["paid", "completed"].includes(order.status)) {
      res.status(400).json({ error: "ORDER_NOT_PAID", message: "Só é possível cotar pedidos pagos." });
      return;
    }
    if (!isStandardShipping(order.shippingType)) {
      res.status(400).json({ error: "UNSUPPORTED_SHIPPING", message: "EnvioEcom não se aplica a motoboy ou retirada." });
      return;
    }
    const destination = digitsOnly(order.addressCep);
    if (destination.length !== 8) {
      res.status(400).json(await withDeliveryCorrection(order.id, { error: "INVALID_CEP", message: "CEP de destino inválido no pedido." }));
      return;
    }
    const config = await loadEnvioEcomConfig(admin.tenantId);
    const body = (req.body || {}) as { carriers?: string[]; accountId?: string; packageId?: string };
    await resolveEnvioEcomTarget(order, readPackageId(body));
    const scoped = await withEnvioEcomAccount(admin.tenantId, body.accountId, res, "quote");
    if (!scoped) return;
    const packed = buildConsolidatedQuotePackage({ products: order.products, defaults: config.defaults });
    const declared = capEnvioEcomDeclaredValue(packed.product.price);
    if (declared.capped) {
      logEnvioEcomOp("quote", {
        phase: "declared-cap",
        accountId: scoped.account.accountId,
        accountName: scoped.account.name,
        orderId: order.id,
        from: declared.from,
        to: declared.value,
        limit: declared.limit,
      });
    }
    const quoteProduct = { ...packed.product, price: declared.value };
    const carriersFilter = Array.isArray(body.carriers) ? body.carriers : config.carriers;
    const payload: Record<string, unknown> = {
      postal_code_destination: destination,
      aviso_recebimento: false,
      products: [quoteProduct],
    };
    if (scoped.account.originCep.length === 8) payload.postal_code_origin = scoped.account.originCep;
    if (carriersFilter.length) payload.carriers = carriersFilter;
    logEnvioEcomOp("quote", {
      phase: "request",
      accountId: scoped.account.accountId,
      accountName: scoped.account.name,
      orderId: order.id,
    });
    let quoted: Record<string, unknown>;
    try {
      quoted = await scoped.client.quote(payload);
    } catch (err) {
      logEnvioEcomOp("quote", {
        phase: "error",
        accountId: scoped.account.accountId,
        accountName: scoped.account.name,
        orderId: order.id,
      });
      throw err;
    }
    logEnvioEcomOp("quote", {
      phase: "ok",
      accountId: scoped.account.accountId,
      accountName: scoped.account.name,
      orderId: order.id,
      quotes: Array.isArray(quoted.quotes) ? quoted.quotes.length : 0,
    });
    const rawQuotes = Array.isArray(quoted.quotes) ? quoted.quotes as Array<Record<string, unknown>> : [];
    let quotes: Array<Record<string, unknown>> = rawQuotes;
    const quotePlace = {
      city: order.addressCity,
      state: order.addressState,
      neighborhood: order.addressNeighborhood,
      cep: order.addressCep,
    };
    try {
      quotes = await attachLossAlerts(admin.tenantId, quotePlace, rawQuotes);
    } catch (err) {
      console.warn("[CarrierLoss] Falha ao montar aviso da cotação:", err);
    }
    try {
      quotes = await attachDeliveryHints(admin.tenantId, order.id, quotePlace, quotes);
    } catch (err) {
      console.warn("[CarrierDelivery] Falha ao montar o sinal de entrega:", err);
      quotes = quotes.map((quote) => ({ ...quote, deliveryHint: null }));
    }
    res.json({
      originZipcode: quoted.origin_zipcode || quoted.origin_zip || scoped.account.originCep,
      destinationZipcode: quoted.destination_zipcode || destination,
      quotes: quotes.map((quote) => ({
        ...quote,
        declaredValueLimit: carrierDeclaredLimitFromQuote(quote),
      })),
      unavailableCarriers: quoted.unavailable_carriers || [],
      package: quoteProduct,
      accountId: scoped.account.accountId,
      accountName: scoped.account.name,
    });
  } catch (err) {
    sendEnvioEcomError(res, err, String(req.params.id || ""));
  }
});

function lossRequestPackageId(req: Request): string | null {
  return readPackageId(req.body) || String(req.query.packageId || "").trim() || null;
}

router.get("/admin/envioecom/loss-blacklist", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const query = req.query as { q?: string; includeRemoved?: string };
    const board = await listCarrierLossBoard({
      tenantId: admin.tenantId,
      q: query.q,
      includeRemoved: String(query.includeRemoved || "") === "1",
    });
    res.json(board);
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/loss-blacklist", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const result = await createUnlinkedCarrierLoss({ tenantId: admin.tenantId, body: req.body });
    if (!result.ok) {
      res.status(400).json({ error: result.error, message: result.message });
      return;
    }
    res.json({
      ok: true,
      id: result.id,
      active: true,
      reopened: result.result === "reopened",
      orderId: null,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.delete("/admin/envioecom/loss-blacklist/:id", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const result = await removeUnlinkedCarrierLoss(String(req.params.id || ""), admin.tenantId);
    if (result.result === "missing") {
      res.status(404).json({ error: "NOT_FOUND", message: "Este caso não está na lista negra." });
      return;
    }
    res.json({ ok: true, active: false });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.get("/admin/envioecom/orders/:id/loss-blacklist", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    await resolveEnvioEcomTarget(order, lossRequestPackageId(req));
    const state = await getCarrierLossState(order.id, lossPackageId(lossRequestPackageId(req)));
    res.json(state);
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/orders/:id/loss-blacklist", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (!isStandardShipping(order.shippingType)) {
      res.status(400).json({ error: "UNSUPPORTED_SHIPPING", message: "Lista negra não se aplica a motoboy ou retirada." });
      return;
    }
    const target = await resolveEnvioEcomTarget(order, lossRequestPackageId(req));
    const body = (req.body || {}) as { carrier?: string };
    const bound = target.pkg ? orderBoundFromPackage(order, target.pkg) : order;
    const requestedCarrier = String(body.carrier || "").trim();
    if (requestedCarrier && !isAllowedManualCarrier(requestedCarrier)) {
      res.status(400).json({ error: "INVALID_CARRIER", message: "Transportadora não aceita." });
      return;
    }
    const carrierRaw = requestedCarrier || String(bound.envioecomDeliveryMode || "").trim();
    if (!carrierRaw) {
      res.status(400).json({ error: "CARRIER_REQUIRED", message: "Escolha a transportadora." });
      return;
    }
    const result = await upsertCarrierLoss({
      orderId: order.id,
      packageId: target.pkg?.id || "",
      tenantId: admin.tenantId,
      carrierRaw,
      cityName: order.addressCity,
      state: order.addressState,
      neighborhoodName: order.addressNeighborhood,
      cep: order.addressCep,
      incidentType: "manual",
      source: "manual",
      rawStatus: "Lista negra de extravio",
      orderNumber: order.orderNumber,
    });
    if (result === "skipped") {
      res.status(400).json({ error: "INVALID_ADDRESS", message: "Pedido sem cidade, UF ou CEP de 8 dígitos para a lista." });
      return;
    }
    await addOrderEvent({
      orderId: order.id,
      tenantId: admin.tenantId,
      action: "loss_blacklist_added",
      ...actorFromAdminRequest(req),
      payload: {
        carrier: carrierDisplayName(carrierRaw),
        packageId: target.pkg?.id || null,
        type: "manual",
      },
    });
    res.json({ ok: true, active: true, reopened: result === "reopened" });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.delete("/admin/envioecom/orders/:id/loss-blacklist", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const target = await resolveEnvioEcomTarget(order, lossRequestPackageId(req));
    const result = await removeCarrierLoss(order.id, target.pkg?.id || "");
    if (result.result === "missing") {
      res.status(404).json({ error: "NOT_FOUND", message: "Este envio não está na lista negra." });
      return;
    }
    if (result.result === "removed") {
      await addOrderEvent({
        orderId: order.id,
        tenantId: admin.tenantId,
        action: "loss_blacklist_removed",
        ...actorFromAdminRequest(req),
        payload: {
          carrier: result.carrierName,
          packageId: target.pkg?.id || null,
        },
      });
    }
    res.json({ ok: true, active: false });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/orders/:id/create", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (!["paid", "completed"].includes(order.status)) {
      res.status(400).json({ error: "ORDER_NOT_PAID", message: "Só é possível criar envio de pedidos pagos." });
      return;
    }
    if (!isStandardShipping(order.shippingType)) {
      res.status(400).json({ error: "UNSUPPORTED_SHIPPING", message: "EnvioEcom não se aplica a motoboy ou retirada." });
      return;
    }
    const body = req.body as {
      shippingCompany?: string;
      freightCost?: string | number;
      deliveryTime?: string | number;
      originCep?: string;
      height?: string | number;
      width?: string | number;
      length?: string | number;
      weight?: string | number;
      accountId?: string;
      packageId?: string;
      declaredValueLimit?: number | string | null;
    };
    const target = await resolveEnvioEcomTarget(order, readPackageId(body));
    const shippingCompany = String(body.shippingCompany || "").trim();
    if (!shippingCompany) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe a transportadora exatamente como na cotação." });
      return;
    }
    const scoped = await withEnvioEcomAccount(admin.tenantId, body.accountId, res, "create");
    if (!scoped) return;
    const config = await loadEnvioEcomConfig(admin.tenantId);
    const originCep = digitsOnly(body.originCep || scoped.account.originCep);
    if (originCep.length !== 8) {
      res.status(400).json({ error: "ORIGIN_CEP_REQUIRED", message: "CEP de origem obrigatório. Configure na conta EnvioEcom." });
      return;
    }
    const destination = digitsOnly(order.addressCep);
    if (destination.length !== 8) {
      res.status(400).json(await withDeliveryCorrection(order.id, { error: "INVALID_CEP", message: "CEP de destino inválido no pedido." }));
      return;
    }
    const recipientIssue = describeEnvioEcomRecipientIssues(order);
    if (recipientIssue) {
      res.status(400).json(await withDeliveryCorrection(order.id, { error: "INVALID_RECIPIENT", message: recipientIssue }));
      return;
    }
    let workingOrder = order;
    let workingPkg = target.pkg;
    const boundForCreate = workingPkg ? orderBoundFromPackage(workingOrder, workingPkg) : workingOrder;
    if (hasActiveEnvioEcomShipmentBinding(boundForCreate)) {
      res.status(409).json({
        error: "SHIPMENT_EXISTS",
        message: "Já existe envio EnvioEcom. Desvincule ou cancele antes de criar outro.",
      });
      return;
    }
    if (target.kind === "package" && workingPkg && isLabelBlockedStatus(workingPkg.envioecomStatus)) {
      const detached = await unlinkPackageEnvioEcomBinding(order, workingPkg);
      workingOrder = detached.order;
      workingPkg = detached.pkg;
    } else if (target.kind === "order" && isLabelBlockedStatus(order.envioecomStatus)) {
      workingOrder = await unlinkEnvioEcomBinding(order);
    }
    const packed = buildConsolidatedQuotePackage({ products: workingOrder.products, defaults: config.defaults });
    const drawnItem = await consumeEnvioEcomShipmentItem(admin.tenantId);
    const labelItem = buildGenericShipmentItem({
      name: drawnItem.name,
      quantity: drawnItem.quantity,
      unitCost: drawnItem.unitCost,
      fallbackUnitCost: packed.declaredValue,
    });
    const fitted = fitDeclaredShipmentItems(labelItem.items, labelItem.declaredCost, body.declaredValueLimit);
    if (fitted.capped) {
      logEnvioEcomOp("create", {
        phase: "declared-cap",
        accountId: scoped.account.accountId,
        accountName: scoped.account.name,
        orderId: order.id,
        carrier: shippingCompany,
        from: fitted.from,
        to: fitted.declaredCost,
        limit: fitted.limit,
      });
    }
    const shipmentFields = {
        shipping_company: shippingCompany,
        cep_origem: originCep,
        cep_destino: destination,
        freight_cost: formatMoney(Number(body.freightCost || 0)),
        delivery_time: String(body.deliveryTime || "1"),
        height: formatDimension(Number(body.height || packed.product.height)),
        width: formatDimension(Number(body.width || packed.product.width)),
        length: formatDimension(Number(body.length || packed.product.length)),
        weight: formatWeight(Number(body.weight || packed.product.weight)),
        cost: formatMoney(fitted.declaredCost),
        name: String(order.clientName || "Cliente").slice(0, 120),
        document_number: sanitizeDocument(order.clientDocument),
        phone_number: digitsOnly(order.clientPhone).slice(-11),
        email: String(order.clientEmail || "").trim(),
        logradouro: String(order.addressStreet || "").trim() || "Não informado",
        number: String(order.addressNumber || "S/N").trim() || "S/N",
        complemento: String(order.addressComplement || "").trim(),
        bairro: String(order.addressNeighborhood || "").trim() || "Centro",
        localidade: String(order.addressCity || "").trim() || "Cidade",
        uf: sanitizeUf(order.addressState),
        items: fitted.items,
    };
    const orderIdSource = workingPkg
      ? {
          envioecomShipmentId: workingPkg.envioecomShipmentId,
          envioecomBarcode: workingPkg.envioecomBarcode,
          envioecomExternalOrderNumber: workingPkg.envioecomExternalOrderNumber || boundForCreate.envioecomExternalOrderNumber,
          envioecomStatus: workingPkg.envioecomStatus || boundForCreate.envioecomStatus,
        }
      : {
          ...workingOrder,
          envioecomExternalOrderNumber: workingOrder.envioecomExternalOrderNumber || boundForCreate.envioecomExternalOrderNumber,
          envioecomStatus: workingOrder.envioecomStatus || boundForCreate.envioecomStatus,
        };
    const pool = workingPkg ? parseKaInventoryExitPool(workingPkg.inventoryPool) : null;
    let externalOrderNumber = pool
      ? buildPackageExternalOrderNumber(workingOrder, pool, orderIdSource)
      : buildNextExternalOrderNumber(orderIdSource);
    let created: Awaited<ReturnType<typeof scoped.client.create>> | undefined;
    logEnvioEcomOp("create", {
      phase: "request",
      accountId: scoped.account.accountId,
      accountName: scoped.account.name,
      orderId: order.id,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        created = await scoped.client.create({
          defer_payment: false,
          shipments: [{ orderId: externalOrderNumber, ...shipmentFields }],
        });
        break;
      } catch (err) {
        if (err instanceof EnvioEcomApiError && isDuplicateOrderIdError(err) && attempt < 2) {
          externalOrderNumber = pool
            ? buildPackageExternalOrderNumber(workingOrder, pool, {
                envioecomShipmentId: null,
                envioecomBarcode: null,
                envioecomExternalOrderNumber: externalOrderNumber,
                envioecomStatus: null,
              })
            : buildNextExternalOrderNumber({
                ...workingOrder,
                envioecomShipmentId: null,
                envioecomBarcode: null,
                envioecomExternalOrderNumber: externalOrderNumber,
                envioecomStatus: null,
              });
          continue;
        }
        logEnvioEcomOp("create", {
          phase: "error",
          accountId: scoped.account.accountId,
          accountName: scoped.account.name,
          orderId: order.id,
        });
        throw err;
      }
    }
    if (!created) {
      throw new EnvioEcomApiError("CREATE_FAILED", "Não foi possível criar o envio na EnvioEcom.", 502);
    }

    const assessed = assessCreatedShipment(created);
    logEnvioEcomOp("create", {
      phase: assessed.ok ? "ok" : "rejected",
      accountId: scoped.account.accountId,
      accountName: scoped.account.name,
      orderId: order.id,
      outcome: assessed.summary.outcome,
      resultsCount: assessed.summary.resultsCount,
      errorCode: assessed.summary.errorCode,
      hasShipmentId: assessed.summary.hasShipmentId,
      hasBarcode: assessed.summary.hasBarcode,
      keys: assessed.summary.keys,
      ...(assessed.ok ? {} : { message: assessed.message }),
    });
    if (!assessed.ok) {
      throw new EnvioEcomApiError("CREATE_REJECTED", assessed.message, 422, {
        outcome: assessed.summary.outcome,
        resultsCount: assessed.summary.resultsCount,
        errorCode: assessed.summary.errorCode,
      });
    }

    const createdPatch = {
      ...assessed.patch,
      deliveryMode: shippingCompany,
      externalOrderNumber,
      skipTrackingWhatsapp: true,
    };
    let persistedOrder = workingOrder;
    let trackingCodeForWhatsapp = "";
    if (workingPkg) {
      const persisted = await persistEnvioEcomPackage(workingOrder, workingPkg, {
        ...createdPatch,
        accountId: scoped.account.accountId,
      });
      persistedOrder = persisted.order;
      trackingCodeForWhatsapp = String(persisted.pkg.envioecomBarcode || "").trim();
      try {
        const live = await resolveLiveShipmentRefs(scoped.client, orderBoundFromPackage(persisted.order, persisted.pkg), {});
        if (live) {
          const refreshed = await persistEnvioEcomPackage(persisted.order, persisted.pkg, {
            ...parseShipmentDetails(live),
            skipTrackingWhatsapp: true,
          });
          persistedOrder = refreshed.order;
          trackingCodeForWhatsapp = String(refreshed.pkg.envioecomBarcode || trackingCodeForWhatsapp).trim();
        }
      } catch (err) {
        console.warn("[EnvioEcom] Sync pós-create falhou:", err);
      }
    } else {
      persistedOrder = await persistShipmentForAccount(workingOrder, createdPatch, scoped.account);
      try {
        persistedOrder = await refreshShipment(scoped.client, persistedOrder, scoped.account, { skipTrackingWhatsapp: true });
      } catch (err) {
        console.warn("[EnvioEcom] Sync pós-create falhou:", err);
      }
      trackingCodeForWhatsapp = String(persistedOrder.envioecomBarcode || persistedOrder.trackingCode || "").trim();
    }
    notifyOrderTrackingWhatsapp({
      orderId: order.id,
      packageKey: workingPkg?.id || null,
      code: trackingCodeForWhatsapp,
    });
    await addOrderEvent({
      orderId: order.id,
      tenantId: admin.tenantId,
      action: "ee_created",
      ...actorFromAdminRequest(req),
      payload: {
        barcode: persistedOrder.envioecomBarcode || persistedOrder.trackingCode || null,
        carrier: persistedOrder.envioecomDeliveryMode || shippingCompany,
        shipmentId: persistedOrder.envioecomShipmentId ?? null,
        packageId: workingPkg?.id || null,
      },
    });
    res.json({
      ok: true,
      order: await mapEnvioEcomOrderWithPackages(persistedOrder, { accountName: scoped.account.name }),
      accountId: scoped.account.accountId,
      accountName: scoped.account.name,
      shipmentId: Number(createdPatch.shipmentId || persistedOrder.envioecomShipmentId || 0) || null,
    });
  } catch (err) {
    sendEnvioEcomError(res, err, String(req.params.id || ""));
  }
});

router.post("/admin/envioecom/orders/:id/bind-id", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const body = (req.body || {}) as { shipmentId?: number; accountId?: string; packageId?: string };
    const shipmentId = Number(body.shipmentId);
    if (!Number.isFinite(shipmentId) || shipmentId <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe o ID numérico do envio no painel EnvioEcom." });
      return;
    }
    const target = await resolveEnvioEcomTarget(order, readPackageId(body));
    const preferred = String(body.accountId || (target.pkg?.envioecomAccountId || order.envioecomAccountId) || "").trim() || undefined;
    const found = await withEnvioEcomAccountFallback(
      admin.tenantId,
      preferred,
      res,
      async (client) => tryEnvioEcomLookup(() => client.getById(shipmentId)),
      (details) => !!details,
    );
    if (!found) return;
    if (!found.result) {
      res.status(404).json({ error: "SHIPMENT_NOT_FOUND", message: "Não encontramos esse envio na EnvioEcom." });
      return;
    }
    const persisted = target.pkg
      ? (await persistEnvioEcomPackage(order, target.pkg, {
          ...parseShipmentDetails(found.result),
          accountId: found.account.accountId,
        })).order
      : await persistShipmentForAccount(order, parseShipmentDetails(found.result), found.account);
    await addOrderEvent({
      orderId: order.id,
      tenantId: admin.tenantId,
      action: "ee_bound",
      ...actorFromAdminRequest(req),
      payload: {
        barcode: persisted.envioecomBarcode || persisted.trackingCode || null,
        carrier: persisted.envioecomDeliveryMode || null,
        shipmentId: persisted.envioecomShipmentId ?? shipmentId,
        packageId: target.pkg?.id || null,
      },
    });
    res.json({ ok: true, order: await mapEnvioEcomOrderWithPackages(persisted, { accountName: found.account.name }), accountId: found.account.accountId });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.get("/admin/envioecom/orders/:id/label-pdf", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const queryPackage = req.query.packageId;
    const packageId = String(Array.isArray(queryPackage) ? queryPackage[0] : queryPackage || "").trim() || null;
    const target = await resolveEnvioEcomTarget(order, packageId);
    const bound = target.pkg ? orderBoundFromPackage(order, target.pkg) : order;
    const labelUrl = String(bound.envioecomLabelUrl || (!target.pkg ? bound.trackingLabelUrl : "") || "").trim();
    if (!labelUrl) {
      res.status(404).json({ error: "LABEL_NOT_FOUND", message: "Este pedido ainda não tem etiqueta." });
      return;
    }
    const pdf = await readStoredShipmentLabelPdf(labelUrl);
    if (!pdf) {
      res.status(404).json({ error: "LABEL_NOT_FOUND", message: "Não foi possível ler o PDF da etiqueta." });
      return;
    }
    const filename = shipmentLabelPdfFilename({
      clientName: order.clientName,
      orderNumber: order.orderNumber,
      poolLabel: target.pkg ? shipmentPoolLabel(target.pkg.inventoryPool) : null,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", inlinePdfContentDisposition(filename));
    res.setHeader("Cache-Control", "private, no-store");
    res.send(pdf);
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/orders/:id/labels", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const target = await resolveEnvioEcomTarget(order, readPackageId(req.body));
    const bound = target.pkg ? orderBoundFromPackage(order, target.pkg) : order;
    if (isLabelBlockedStatus(bound.envioecomStatus)) {
      res.status(400).json({
        error: "LABEL_BLOCKED",
        message: `Não é possível gerar etiqueta com status "${bound.envioecomStatus}". Cote e crie um envio novo.`,
      });
      return;
    }
    const requestedId = Number((req.body as { shipmentId?: number; accountId?: string })?.shipmentId);
    const ownShipmentId = Number(bound.envioecomShipmentId || 0);
    const shipmentId = ownShipmentId > 0
      ? ownShipmentId
      : (!target.pkg && Number.isFinite(requestedId) && requestedId > 0 ? requestedId : undefined);
    if (target.pkg && !packageHasOwnEnvioEcomRef(target.pkg) && !shipmentId) {
      res.status(400).json({
        error: "SHIPMENT_ID_REQUIRED",
        message: "Este pacote ainda não tem envio EnvioEcom. Cote e crie o envio deste pacote.",
      });
      return;
    }
    if (!shipmentId) {
      const barcode = String(bound.envioecomBarcode || bound.trackingCode || "").trim();
      if (isProvisionalBarcode(barcode) || !barcode) {
        res.status(400).json({
          error: "SHIPMENT_ID_REQUIRED",
          message: "Não use o código EC provisório. Informe o ID numérico do envio no painel EnvioEcom.",
        });
        return;
      }
    }
    if (!isR2Configured()) {
      res.status(503).json({
        error: "R2_NOT_CONFIGURED",
        message: "Cloudflare R2 não está configurado no servidor.",
        missing: getR2MissingConfig(),
      });
      return;
    }
    const ownBarcode = String(bound.envioecomBarcode || "").trim()
      || (target.pkg ? "" : String(bound.trackingCode || "").trim());
    const payload = shipmentId
      ? { ids: [Number(shipmentId)] }
      : { barcodes: [ownBarcode] };
    const preferred = String((req.body as { accountId?: string })?.accountId || bound.envioecomAccountId || "").trim() || undefined;
    logEnvioEcomOp("labels", {
      phase: "request",
      orderId: order.id,
      preferredAccountId: preferred || null,
      shipmentId: shipmentId || null,
    });
    const found = await withEnvioEcomAccountFallback(
      admin.tenantId,
      preferred,
      res,
      async (client) => client.generateLabels(payload),
      (result) => result.kind === "pdf",
    );
    if (!found) return;
    const result = found.result;
    logEnvioEcomOp("labels", {
      phase: result.kind === "pdf" ? "ok" : "pending",
      orderId: order.id,
      accountId: found.account.accountId,
      accountName: found.account.name,
      shipmentId: shipmentId || null,
    });
    if (result.kind !== "pdf") {
      const code = String((result.json as { error?: { code?: string } } | null)?.error?.code || "LABEL_PROCESSING");
      res.status(202).json({
        error: code,
        message: "Etiqueta ainda em processamento. Tente novamente em instantes.",
        accountId: found.account.accountId,
      });
      return;
    }
    const labelFilename = shipmentLabelPdfFilename({
      clientName: order.clientName,
      orderNumber: order.orderNumber,
      poolLabel: target.pkg ? shipmentPoolLabel(target.pkg.inventoryPool) : null,
    });
    const labelUrl = await uploadShipmentLabelPdfToR2({
      buffer: result.buffer,
      orderId: target.pkg ? `${order.id}-${target.pkg.id}` : order.id,
      downloadFilename: labelFilename,
    });
    const yuryPassword = pickYuryInventoryPassword(req.body) || undefined;
    const labelPatch = {
      shipmentId: shipmentId || bound.envioecomShipmentId,
      barcode: isUsableLabelBarcode(bound.envioecomBarcode)
        ? bound.envioecomBarcode
        : (target.pkg ? bound.envioecomBarcode : bound.trackingCode),
      labelUrl,
      status: resolveStatusAfterLabelGenerated(bound.envioecomStatus),
      skipReshipmentClose: true,
    };
    const persisted = target.pkg
      ? (await persistEnvioEcomPackage(order, target.pkg, { ...labelPatch, accountId: found.account.accountId })).order
      : await persistShipmentForAccount(order, labelPatch, found.account);
    const reshipmentClose = await markOpenReshipmentSentIfLabeled(order.id, yuryPassword);
    await addOrderEvent({
      orderId: order.id,
      tenantId: admin.tenantId,
      action: "ee_label",
      ...actorFromAdminRequest(req),
      payload: {
        barcode: persisted.envioecomBarcode || persisted.trackingCode || null,
        carrier: persisted.envioecomDeliveryMode || null,
        shipmentId: persisted.envioecomShipmentId ?? shipmentId ?? null,
        packageId: target.pkg?.id || null,
      },
    });
    res.json({
      ok: true,
      labelUrl,
      order: await mapEnvioEcomOrderWithPackages(persisted, { accountName: found.account.name }),
      accountId: found.account.accountId,
      reshipmentClose: reshipmentClose.marked || reshipmentClose.passwordRequired || reshipmentClose.invalidPassword
        ? reshipmentClose
        : undefined,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/orders/:id/sync", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const body = (req.body || {}) as {
      shipment_id?: number | string;
      shipmentId?: number | string;
      barcode?: string;
      ref?: string;
      accountId?: string;
      packageId?: string;
    };
    const target = await resolveEnvioEcomTarget(order, readPackageId(body));
    const bound = target.pkg ? orderBoundFromPackage(order, target.pkg) : order;
    const parsed = parseEnvioEcomLinkRef(body.ref);
    const shipmentIdRaw = Number(body.shipment_id || body.shipmentId || parsed.shipmentId);
    const bodyShipmentId = Number.isFinite(shipmentIdRaw) && shipmentIdRaw > 0 ? Math.trunc(shipmentIdRaw) : undefined;
    const bodyBarcode = String(body.barcode || parsed.barcode || "").trim() || undefined;
    const foreignRef = target.pkg
      ? shipmentRefBelongsToOtherPackage(target.packages, target.pkg.id, {
        shipmentId: bodyShipmentId,
        barcode: bodyBarcode,
      })
      : false;
    const shipmentId = foreignRef ? undefined : bodyShipmentId;
    const barcode = foreignRef ? undefined : bodyBarcode;
    const hasExplicitRef = Boolean(shipmentId || barcode);
    if (target.pkg && !hasExplicitRef && !packageHasOwnEnvioEcomRef(target.pkg)) {
      res.status(400).json({
        error: "NO_SHIPMENT",
        message: "Este pacote ainda não tem envio EnvioEcom. Cote e crie o envio deste pacote.",
      });
      return;
    }
    const preferred = String((foreignRef ? "" : body.accountId) || bound.envioecomAccountId || "").trim() || undefined;

    const found = await withEnvioEcomAccountFallback(
      admin.tenantId,
      preferred,
      res,
      async (client) => resolveLiveShipmentRefs(client, bound, { shipmentId, barcode }),
      (details) => !!details,
    );
    if (!found) return;
    if (!found.result) {
      res.json({ ok: true, order: await mapEnvioEcomOrderWithPackages(order), resolved: false });
      return;
    }
    const persisted = target.pkg
      ? (await persistEnvioEcomPackage(order, target.pkg, {
          ...parseShipmentDetails(found.result),
          accountId: found.account.accountId,
        })).order
      : await persistShipmentForAccount(order, parseShipmentDetails(found.result), found.account);
    res.json({
      ok: true,
      order: await mapEnvioEcomOrderWithPackages(persisted, { accountName: found.account.name }),
      resolved: true,
      accountId: found.account.accountId,
      tracking: {
        shipmentId: persisted.envioecomShipmentId ?? null,
        barcode: persisted.envioecomBarcode ?? persisted.trackingCode ?? null,
        status: persisted.envioecomStatus ?? null,
      },
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/orders/:id/cancel", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const target = await resolveEnvioEcomTarget(order, readPackageId(req.body));
    const bound = target.pkg ? orderBoundFromPackage(order, target.pkg) : order;
    const identifier = String(
      bound.envioecomShipmentId
      || bound.envioecomBarcode
      || (target.pkg ? "" : bound.trackingCode)
      || "",
    ).trim();
    if (!hasEnvioEcomShipmentBinding(bound)) {
      res.status(400).json({
        error: "NO_SHIPMENT",
        message: target.pkg
          ? "Este pacote ainda não tem envio EnvioEcom. Cote e crie o envio deste pacote."
          : "Este pedido ainda não tem envio EnvioEcom.",
      });
      return;
    }
    const reason = String((req.body as { reason?: string; accountId?: string })?.reason || "").trim();
    const preferred = String((req.body as { accountId?: string })?.accountId || bound.envioecomAccountId || "").trim() || undefined;
    let cancelResult: { status?: unknown; message?: unknown; auto_cancelled?: unknown } = {};
    let cancelAccountName: string | null = null;
    let cancelAccountId: string | null = null;
    if (identifier) {
      try {
        const found = await withEnvioEcomAccountFallback(
          admin.tenantId,
          preferred,
          res,
          async (client) => client.cancel(identifier, reason || undefined),
          () => true,
        );
        if (!found) return;
        cancelResult = found.result as { status?: unknown; message?: unknown; auto_cancelled?: unknown };
        cancelAccountName = found.account.name;
        cancelAccountId = found.account.accountId;
      } catch (err) {
        console.warn("[EnvioEcom] Cancel na API falhou; pedido será desvinculado mesmo assim:", err);
      }
    }
    const cancelStatus = String(cancelResult.status || "").trim() || null;
    const persisted = target.pkg
      ? (await unlinkPackageEnvioEcomBinding(order, target.pkg)).order
      : await unlinkEnvioEcomBinding(order);
    await addOrderEvent({
      orderId: order.id,
      tenantId: admin.tenantId,
      action: "ee_cancelled",
      ...actorFromAdminRequest(req),
      payload: {
        barcode: bound.envioecomBarcode || bound.trackingCode || null,
        shipmentId: bound.envioecomShipmentId ?? null,
        cancelStatus,
        packageId: target.pkg?.id || null,
      },
    });
    res.json({
      ok: true,
      detached: true,
      autoCancelled: !!cancelResult.auto_cancelled,
      message: String(cancelResult.message || "Cancelamento pedido na EnvioEcom. Pedido liberado para cotar de novo."),
      order: await mapEnvioEcomOrderWithPackages(persisted, { accountName: cancelAccountName }),
      accountId: cancelAccountId,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/orders/:id/unlink", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomAdmin(req, res);
    if (!admin) return;
    const order = await loadTenantOrder(String(req.params.id), admin.tenantId);
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const target = await resolveEnvioEcomTarget(order, readPackageId(req.body));
    const bound = target.pkg ? orderBoundFromPackage(order, target.pkg) : order;
    if (!hasEnvioEcomShipmentBinding(bound)) {
      res.status(400).json({
        error: "NO_SHIPMENT",
        message: target.pkg
          ? "Este pacote ainda não tem envio EnvioEcom para desvincular."
          : "Este pedido ainda não tem envio EnvioEcom para desvincular.",
      });
      return;
    }
    const persisted = target.pkg
      ? (await unlinkPackageEnvioEcomBinding(order, target.pkg)).order
      : await unlinkEnvioEcomBinding(order);
    await addOrderEvent({
      orderId: order.id,
      tenantId: admin.tenantId,
      action: "ee_unlinked",
      ...actorFromAdminRequest(req),
      payload: {
        barcode: bound.envioecomBarcode || bound.trackingCode || null,
        shipmentId: bound.envioecomShipmentId ?? null,
        packageId: target.pkg?.id || null,
      },
    });
    res.json({
      ok: true,
      unlinked: true,
      message: target.pkg
        ? "Etiqueta solta neste pacote. A EnvioEcom não foi cancelada."
        : "Etiqueta solta neste pedido. A EnvioEcom não foi cancelada.",
      order: await mapEnvioEcomOrderWithPackages(persisted),
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

function requireControlTowerAdmin(req: Request, res: Response): { tenantId: string; sellerCode: string | null; hasGlobalAccess: boolean } | null {
  const scope = getAdminScope(req);
  if (!scope) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Não autenticado." });
    return null;
  }
  if (!scope.hasGlobalAccess && !scope.sellerCode) {
    res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão." });
    return null;
  }
  return {
    tenantId: scope.tenantId || DEFAULT_TENANT_ID,
    sellerCode: scope.sellerCode,
    hasGlobalAccess: scope.hasGlobalAccess,
  };
}

function towerBindingSql(
  barcode: typeof ordersTable.envioecomBarcode | typeof orderShipmentsTable.envioecomBarcode,
  shipmentId: typeof ordersTable.envioecomShipmentId | typeof orderShipmentsTable.envioecomShipmentId,
  status: typeof ordersTable.envioecomStatus | typeof orderShipmentsTable.envioecomStatus,
) {
  return or(
    sql`trim(coalesce(${barcode}, '')) <> ''`,
    sql`coalesce(${shipmentId}, 0) > 0`,
    sql`trim(coalesce(${status}, '')) <> ''`,
  );
}

function towerOpenStatusSql(status: typeof ordersTable.envioecomStatus | typeof orderShipmentsTable.envioecomStatus) {
  return or(
    isNull(status),
    and(
      sql`lower(${status}) not like '%entregue%'`,
      sql`lower(${status}) not like '%cancelad%'`,
      sql`lower(${status}) not like '%cancelamento%'`,
    ),
  );
}

async function countPackagesForTower(orderIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (let index = 0; index < orderIds.length; index += 400) {
    const batch = orderIds.slice(index, index + 400);
    if (!batch.length) continue;
    const rows = await db
      .select({
        orderId: orderShipmentsTable.orderId,
        total: sql<number>`count(*)`,
      })
      .from(orderShipmentsTable)
      .where(inArray(orderShipmentsTable.orderId, batch))
      .groupBy(orderShipmentsTable.orderId);
    for (const row of rows) counts.set(row.orderId, Number(row.total) || 0);
  }
  return counts;
}

router.get("/admin/envioecom/control-tower", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireControlTowerAdmin(req, res);
    if (!admin) return;
    const query = req.query as { period?: string; carrier?: string; kind?: string };
    const now = new Date();
    const { since } = resolveTowerPeriod(query.period, now);
    const sellerFilter = !admin.hasGlobalAccess && admin.sellerCode
      ? eq(ordersTable.sellerCode, admin.sellerCode)
      : undefined;
    const orderWhere = and(
      buildOrderTenantWhere(admin.tenantId),
      sellerFilter,
      towerBindingSql(ordersTable.envioecomBarcode, ordersTable.envioecomShipmentId, ordersTable.envioecomStatus),
      isNotNull(ordersTable.envioecomStatusUpdatedAt),
      gte(ordersTable.envioecomStatusUpdatedAt, since),
      towerOpenStatusSql(ordersTable.envioecomStatus),
    );
    const packageWhere = and(
      buildOrderTenantWhere(admin.tenantId),
      sellerFilter,
      towerBindingSql(orderShipmentsTable.envioecomBarcode, orderShipmentsTable.envioecomShipmentId, orderShipmentsTable.envioecomStatus),
      isNotNull(orderShipmentsTable.envioecomStatusUpdatedAt),
      gte(orderShipmentsTable.envioecomStatusUpdatedAt, since),
      towerOpenStatusSql(orderShipmentsTable.envioecomStatus),
    );
    const [orderRows, packageRows] = await Promise.all([
      db.select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        clientName: ordersTable.clientName,
        clientPhone: ordersTable.clientPhone,
        trackingCode: ordersTable.trackingCode,
        barcode: ordersTable.envioecomBarcode,
        shipmentId: ordersTable.envioecomShipmentId,
        carrierRaw: ordersTable.envioecomDeliveryMode,
        status: ordersTable.envioecomStatus,
        statusUpdatedAt: ordersTable.envioecomStatusUpdatedAt,
        history: ordersTable.envioecomStatusHistory,
      }).from(ordersTable).where(orderWhere),
      db.select({
        packageId: orderShipmentsTable.id,
        orderId: orderShipmentsTable.orderId,
        orderNumber: ordersTable.orderNumber,
        clientName: ordersTable.clientName,
        clientPhone: ordersTable.clientPhone,
        barcode: orderShipmentsTable.envioecomBarcode,
        shipmentId: orderShipmentsTable.envioecomShipmentId,
        carrierRaw: orderShipmentsTable.envioecomDeliveryMode,
        status: orderShipmentsTable.envioecomStatus,
        statusUpdatedAt: orderShipmentsTable.envioecomStatusUpdatedAt,
        history: orderShipmentsTable.envioecomStatusHistory,
      }).from(orderShipmentsTable)
        .innerJoin(ordersTable, eq(orderShipmentsTable.orderId, ordersTable.id))
        .where(packageWhere),
    ]);
    const orders: TowerCandidate[] = orderRows.map((row) => ({
      orderId: row.id,
      orderNumber: row.orderNumber,
      clientName: row.clientName,
      clientPhone: row.clientPhone,
      trackingCode: row.trackingCode,
      barcode: row.barcode,
      shipmentId: row.shipmentId,
      carrierRaw: row.carrierRaw,
      status: row.status,
      statusUpdatedAt: row.statusUpdatedAt,
      history: row.history,
    }));
    const packages: TowerCandidate[] = packageRows.map((row) => ({
      orderId: row.orderId,
      packageId: row.packageId,
      orderNumber: row.orderNumber,
      clientName: row.clientName,
      clientPhone: row.clientPhone,
      barcode: row.barcode,
      shipmentId: row.shipmentId,
      carrierRaw: row.carrierRaw,
      status: row.status,
      statusUpdatedAt: row.statusUpdatedAt,
      history: row.history,
    }));
    const orderIds = [...new Set([...orders.map((row) => row.orderId), ...packages.map((row) => row.orderId)])];
    let packageCounts = new Map<string, number>();
    try {
      packageCounts = await countPackagesForTower(orderIds);
    } catch (err) {
      console.warn("[EnvioEcom] contagem de pacotes da torre", err);
    }
    res.json(buildControlTower({
      periodRaw: query.period,
      carrierRaw: query.carrier,
      kindRaw: query.kind,
      now,
      orders,
      packages,
      packageCounts,
    }));
  } catch (err) {
    console.error("[EnvioEcom] torre", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao montar a torre de ocorrências." });
  }
});

router.get("/admin/envioecom/tracking-board", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomBoardAdmin(req, res);
    if (!admin) return;
    const q = String((req.query as { q?: string }).q || "").trim().toLowerCase();
    const group = String((req.query as { group?: string }).group || "all").trim().toLowerCase();
    const limit = Math.min(200, Math.max(1, Number((req.query as { limit?: string }).limit) || 200));
    const conditions = [
      buildOrderTenantWhere(admin.tenantId),
      or(
        isNotNull(ordersTable.envioecomShipmentId),
        isNotNull(ordersTable.envioecomBarcode),
        isNotNull(ordersTable.envioecomStatus),
      ),
    ];
    if (!admin.hasGlobalAccess && admin.sellerCode) {
      conditions.push(eq(ordersTable.sellerCode, admin.sellerCode));
    }
    const rows = await db
      .select()
      .from(ordersTable)
      .where(and(...conditions))
      .orderBy(desc(ordersTable.envioecomStatusUpdatedAt), desc(ordersTable.updatedAt))
      .limit(500);
    const names = await getEnvioEcomAccountNameMap(admin.tenantId);
    const mapped = rows.map((order) => mapEnvioEcomOrder(order, {
      accountName: order.envioecomAccountId ? names[order.envioecomAccountId] || null : null,
    })).filter((order) => matchesTrackingQuery(order, q));
    const summary = {
      total: mapped.length,
      in_transit: mapped.filter((order) => order.trackingGroup === "in_transit").length,
      awaiting: mapped.filter((order) => order.trackingGroup === "awaiting").length,
      delivered: mapped.filter((order) => order.trackingGroup === "delivered").length,
      cancelled: mapped.filter((order) => order.trackingGroup === "cancelled").length,
      other: mapped.filter((order) => order.trackingGroup === "other").length,
    };
    const items = (group && group !== "all" ? mapped.filter((order) => order.trackingGroup === group) : mapped).slice(0, limit);
    res.json({ summary, items, configured: await hasAnyEnvioEcomAccount(admin.tenantId) });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/admin/envioecom/tracking-board/sync", requireAdminAuth, async (req, res) => {
  try {
    const admin = requireEnvioEcomBoardAdmin(req, res);
    if (!admin) return;
    const body = req.body as { orderIds?: string[]; limit?: number };
    const requestedIds = Array.isArray(body?.orderIds) ? body.orderIds.map(String).filter(Boolean) : [];
    const limit = Math.min(30, Math.max(1, Number(body?.limit) || 20));
    const scopeConditions = [buildOrderTenantWhere(admin.tenantId)];
    if (!admin.hasGlobalAccess && admin.sellerCode) {
      scopeConditions.push(eq(ordersTable.sellerCode, admin.sellerCode));
    }
    if (!(await hasAnyEnvioEcomAccount(admin.tenantId))) {
      rejectNoAccounts(res);
      return;
    }
    const rows = requestedIds.length
      ? await db.select().from(ordersTable).where(and(...scopeConditions, inArray(ordersTable.id, requestedIds.slice(0, limit))))
      : await db
          .select()
          .from(ordersTable)
          .where(and(
            ...scopeConditions,
            or(isNotNull(ordersTable.envioecomShipmentId), isNotNull(ordersTable.envioecomBarcode)),
          ))
          .orderBy(desc(ordersTable.envioecomStatusUpdatedAt), desc(ordersTable.updatedAt))
          .limit(80);

    const targets = rows.filter((order) => (
      isOpenEnvioEcomTrackingStatus(order.envioecomStatus)
      || trackingHistoryMissingLocation(order.envioecomStatusHistory)
    )).slice(0, limit);
    const names = await getEnvioEcomAccountNameMap(admin.tenantId);
    const synced = [];
    for (const order of targets) {
      try {
        const updated = await softRefreshOrderWithFallback(admin.tenantId, order);
        synced.push(mapEnvioEcomOrder(updated, {
          accountName: updated.envioecomAccountId ? names[updated.envioecomAccountId] || null : null,
        }));
      } catch (err) {
        console.warn("[EnvioEcom] sync lote falhou", order.id, err);
      }
    }
    res.json({ ok: true, synced: synced.length, orders: synced });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.get("/me/orders/:id/tracking", requireCustomerAuth, async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as never, res);
    if (!tenantId) return;
    const session = getCustomerSession(req);
    if (!session) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }
    const orderId = String(req.params.id);
    const rows = await db
      .select()
      .from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), buildOrderTenantWhere(tenantId), eq(ordersTable.userId, session.userId)))
      .limit(1);
    const order = rows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const existingPackages = await listOrderShipments(order.id);
    const packageHasTracking = existingPackages.some((pkg) => (
      Boolean(pkg.envioecomShipmentId) || isUsableLabelBarcode(pkg.envioecomBarcode)
    ));

    let current = order;
    if (order.envioecomShipmentId || isUsableLabelBarcode(order.envioecomBarcode || order.trackingCode) || packageHasTracking) {
      try {
        current = await softRefreshOrderWithFallback(tenantId, order);
      } catch (err) {
        console.warn("[EnvioEcom] soft-sync cliente falhou:", err);
      }
    }

    res.json({
      orderId: current.id,
      enviado: !!current.enviado,
      status: current.status,
      envioecomStatus: current.envioecomStatus ?? null,
      deliveryMode: current.envioecomDeliveryMode ?? null,
      barcode: current.envioecomBarcode || current.trackingCode || null,
      history: current.envioecomStatusHistory ?? [],
      packages: mappedPackagesForOrder(await listOrderShipments(current.id)),
      updatedAt: current.envioecomStatusUpdatedAt?.toISOString?.() ?? null,
    });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

router.post("/me/orders/tracking-sync", requireCustomerAuth, async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as never, res);
    if (!tenantId) return;
    const session = getCustomerSession(req);
    if (!session) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    const limit = Math.min(10, Math.max(1, Number((req.body as { limit?: number })?.limit) || 8));
    const configured = await hasAnyEnvioEcomAccount(tenantId);
    const rows = await db
      .select()
      .from(ordersTable)
      .where(and(
        buildOrderTenantWhere(tenantId),
        eq(ordersTable.userId, session.userId),
      ))
      .orderBy(desc(ordersTable.envioecomStatusUpdatedAt), desc(ordersTable.updatedAt))
      .limit(40);

    const packagesByOrder = await listOrderShipmentsByOrderIds(rows.map((order) => order.id));

    function orderNeedsLiveSync(order: typeof rows[number]): boolean {
      const packages = packagesByOrder.get(order.id) || [];
      if (isSplitShipments(packages)) {
        return packages.some((pkg) => {
          const hasTrack = Boolean(pkg.envioecomShipmentId) || isUsableLabelBarcode(pkg.envioecomBarcode);
          if (!hasTrack) return false;
          return isOpenEnvioEcomTrackingStatus(pkg.envioecomStatus)
            || trackingHistoryMissingLocation(pkg.envioecomStatusHistory);
        });
      }
      const hasTrack = Boolean(order.envioecomShipmentId) || isUsableLabelBarcode(order.envioecomBarcode || order.trackingCode);
      if (!hasTrack) return false;
      return isOpenEnvioEcomTrackingStatus(order.envioecomStatus)
        || trackingHistoryMissingLocation(order.envioecomStatusHistory);
    }

    const targets = rows.filter(orderNeedsLiveSync).slice(0, limit);

    async function withPackages<T extends { id: string }>(items: T[]) {
      const packagesByOrder = await listOrderShipmentsByOrderIds(items.map((item) => item.id));
      return items.map((item) => ({
        ...item,
        packages: packagesByOrder.get(item.id) || [],
      }));
    }

    if (!configured || !targets.length) {
      res.json({
        ok: true,
        synced: 0,
        orders: await withPackages(targets.map((order) => ({
          id: order.id,
          enviado: !!order.enviado,
          status: order.status,
          envioecomStatus: order.envioecomStatus ?? null,
          envioecomDeliveryMode: order.envioecomDeliveryMode ?? null,
          envioecomBarcode: order.envioecomBarcode || order.trackingCode || null,
          trackingCode: order.trackingCode ?? null,
          envioecomStatusHistory: order.envioecomStatusHistory ?? [],
        }))),
      });
      return;
    }

    const synced = [];
    for (const order of targets) {
      try {
        const current = await softRefreshOrderWithFallback(tenantId, order);
        synced.push({
          id: current.id,
          enviado: !!current.enviado,
          status: current.status,
          envioecomStatus: current.envioecomStatus ?? null,
          envioecomDeliveryMode: current.envioecomDeliveryMode ?? null,
          envioecomBarcode: current.envioecomBarcode || current.trackingCode || null,
          trackingCode: current.trackingCode ?? null,
          envioecomStatusHistory: current.envioecomStatusHistory ?? [],
        });
      } catch (err) {
        console.warn("[EnvioEcom] tracking-sync cliente falhou", order.id, err);
      }
    }
    res.json({ ok: true, synced: synced.length, orders: await withPackages(synced) });
  } catch (err) {
    sendEnvioEcomError(res, err);
  }
});

function asWebhookRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const ENVIOECOM_WEBHOOK_REFRESH_COOLDOWN_MS = 60_000;
const envioEcomWebhookLastRefresh = new Map<string, number>();

function shouldRefreshOrderFromWebhook(orderId: string, now = Date.now()): boolean {
  for (const [id, at] of envioEcomWebhookLastRefresh) {
    if (now - at > ENVIOECOM_WEBHOOK_REFRESH_COOLDOWN_MS) envioEcomWebhookLastRefresh.delete(id);
  }
  const last = envioEcomWebhookLastRefresh.get(orderId);
  if (last != null && now - last < ENVIOECOM_WEBHOOK_REFRESH_COOLDOWN_MS) return false;
  envioEcomWebhookLastRefresh.set(orderId, now);
  return true;
}

/**
 * O aviso da EnvioEcom só diz qual envio mudou. O status gravado vem sempre da
 * consulta à própria API da EnvioEcom, com as credenciais da loja.
 */
export async function applyEnvioEcomWebhook(body: Record<string, unknown>): Promise<{ matched: boolean; orderId?: string }> {
  const nested = { ...asWebhookRecord(body.shipment), ...asWebhookRecord(body.data) };
  const merged = { ...body, ...nested };
  const patch = parseShipmentDetails(merged);
  const barcode = patch.barcode || String(merged.barcode || "").trim() || null;
  const externalOrderNumber = patch.externalOrderNumber || String(merged.external_order_number || merged.orderId || "").trim() || null;
  const shipmentId = patch.shipmentId || Number(merged.shipment_id || merged.id);
  const lookup = {
    barcode,
    externalOrderNumber,
    shipmentId: Number.isFinite(shipmentId) && shipmentId > 0 ? shipmentId : null,
  };

  const packaged = await findPackageForEnvioEcomWebhook(lookup);
  let order = packaged?.order ?? null;
  if (!order) {
    const found = await findOrderForEnvioEcomWebhook(lookup);
    if (found && shipmentEventMatchesOrder(found, lookup)) order = found;
  }
  if (!order) return { matched: false };

  if (shouldRefreshOrderFromWebhook(packaged ? `${order.id}:${packaged.pkg.id}` : order.id)) {
    const tenantId = String(order.tenantId || "").trim() || "tenant_loja1";
    if (packaged) await softRefreshOnePackageWithFallback(tenantId, order, packaged.pkg);
    else await softRefreshOrderWithFallback(tenantId, order);
  }
  return { matched: true, orderId: order.id };
}

export default router;
