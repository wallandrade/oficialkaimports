import { Router, type IRouter } from "express";
import { db, ordersTable, sellersTable, productsTable, siteSettingsTable, tenantSettingsTable, couponsTable, motoboyDeliveryReservationsTable } from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";
import crypto from "crypto";
import { broadcastNotification } from "./notifications";
import { evaluateCouponForProducts, incrementCouponUse } from "./coupons";
import {
  createPixChargeWithProvider,
  buildCallbackUrl,
  genIdentifier,
  normalizePixGatewayProvider,
  PIX_DURATION_MS,
} from "../gateway";
import { getCustomerSession } from "../middlewares/customer-auth";
import { applyAffiliateCreditToOrder, ensureOrderCommission, normalizeAffiliateCode, registerAffiliateLead, resolveAffiliateByCode } from "../lib/affiliates";
import { syncSellerWeeklyCommission } from "../lib/seller-weekly-commission-sync";
import { sendOutboundWebhook } from "../lib/outbound-webhook";
import { scheduleOrderPaidWhatsapp } from "../lib/whatsapp-n8n";
import { lookupIpGeo } from "../lib/ip-geo";
import { parseFreeShippingMinSubtotalSetting, pickFreeShippingMinSubtotal, resolveShippingCostWithFreeThreshold } from "../lib/free-shipping";
import { MOTOBOY_NOT_AVAILABLE_MESSAGE, SHIPPING_CHANGED_MESSAGE, shippingCostMatches } from "../lib/checkout-shipping-price";
import { resolveCheckoutShippingBaseCost } from "../lib/checkout-shipping-resolve";
import { DEFAULT_TENANT_ID, requirePublicTenantId } from "../lib/tenant-context";
import { enqueueFilialOrderPurchaseRequest } from "../lib/filial-purchase-queue";
import { reserveNextOrderNumber } from "../lib/order-number";
import { allocateOrderLogistics } from "../lib/order-logistics";
import { MotoboyScheduleError, type MotoboyScheduleInput, reserveMotoboySchedule } from "../lib/motoboy-delivery-schedule";
import { isMotoboyShippingType } from "../lib/motoboy-shipping-type";
import { MOTOBOY_PIX_DELIVERY_ONLY_KEY, parseMotoboyPixDeliveryOnly, splitMotoboyPixPayment } from "../lib/motoboy-pix-split";
import { cartProductIdsFromItems, isCartEligibleForMotoboy } from "../lib/motoboy-eligible-products";
import {
  insuranceLinesFromProducts,
  insuranceSnapshotColumns,
  loadCheckoutInsuranceSettings,
  resolveCheckoutInsurance,
} from "../lib/checkout-insurance";
import { applyStoreCreditToOrder } from "../lib/customer-wallet";
import { addOrderEvent } from "../lib/order-events";
import { rememberGatewayChargeProof } from "../lib/pix-charge-proof";
import { updatedRowCount } from "../lib/pix-settlement";
import { issueChavePixForOrder, storePixChaveConfig } from "../lib/pix-chave-store";
import { assignNextOrganicSeller } from "../lib/seller-round-robin";
import { applyVariantToOrderItem, parseVariantGroups } from "../lib/product-variants";
import { consumeFlashReservation, FlashOfferError, resolveCheckoutFlash, unitPriceWithFlash } from "../lib/flash-offers";
import { loadActiveOrderBumpsForPricing, resolveBumpLinePrice } from "../lib/order-bump-pricing";

const router: IRouter = Router();

function brl(value: number): string {
  return `R$ ${value.toFixed(2).replace(".", ",")}`;
}

type BulkDiscountTierInput = {
  minQty: number;
  maxQty: number | null;
  unitPrice: number;
};

type CheckoutProductInput = {
  id: string;
  name?: string;
  quantity: number;
  price: number;
  isBump?: boolean;
  selectedVariants?: Array<{ groupName?: string; option?: string }>;
  variantLabel?: string;
};


function parseBulkDiscountTiers(raw: unknown): BulkDiscountTierInput[] {
  if (!raw) return [];

  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];

    const tiers = parsed
      .map((tier) => {
        const item = tier as Record<string, unknown>;
        const minQty = Number(item.minQty);
        const maxQtyRaw = item.maxQty;
        const maxQty = maxQtyRaw == null ? null : Number(maxQtyRaw);
        const unitPrice = Number(item.unitPrice);

        if (!Number.isFinite(minQty) || minQty < 1) return null;
        if (maxQty !== null && (!Number.isFinite(maxQty) || maxQty < minQty)) return null;
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) return null;

        return { minQty, maxQty, unitPrice };
      })
      .filter((tier): tier is BulkDiscountTierInput => Boolean(tier));

    return tiers.sort((a, b) => a.minQty - b.minQty);
  } catch {
    return [];
  }
}

function isProductUnavailable(product: {
  isActive: boolean;
  isSoldOut: boolean;
  stock: number | null;
}): boolean {
  if (product.isActive === false) return true;
  return false;
}

function resolveBaseUnitPrice(product: {
  price: string;
  promoPrice: string | null;
  promoEndsAt: Date | null;
}): number {
  const regularPrice = Number(product.price || 0);
  const promoPrice = product.promoPrice == null ? null : Number(product.promoPrice);
  if (!Number.isFinite(promoPrice) || promoPrice == null || promoPrice <= 0) return regularPrice;
  if (product.promoEndsAt && new Date() > product.promoEndsAt) return regularPrice;
  return promoPrice;
}

function resolveUnitPriceForQuantity(product: {
  price: string;
  promoPrice: string | null;
  promoEndsAt: Date | null;
  bulkDiscountEnabled: boolean;
  bulkDiscountTiers: string | null;
}, quantity: number): number {
  const base = resolveBaseUnitPrice(product);
  if (!product.bulkDiscountEnabled) return base;
  const tiers = parseBulkDiscountTiers(product.bulkDiscountTiers);
  if (tiers.length === 0) return base;
  const tier = tiers.find((item) => quantity >= item.minQty && (item.maxQty == null || quantity <= item.maxQty));
  return tier?.unitPrice ?? base;
}

function normalizeIp(raw?: string | null): string {
  return String(raw || "")
    .trim()
    .replace(/^::ffff:/, "")
    .replace(/^\[|\]$/g, "");
}

function getHeaderValue(value: unknown): string {
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = String(item || "").trim();
      if (text) return text;
    }
    return "";
  }
  return String(value || "").trim();
}

function pickFirstForwardedIp(value: unknown): string {
  const raw = getHeaderValue(value);
  if (!raw) return "";
  return raw.split(",")[0]?.trim() || "";
}

function getPurchaseIp(req: { ip?: string; headers?: Record<string, unknown> }): string | null {
  const headers = req.headers || {};
  const candidates = [
    pickFirstForwardedIp(headers["cf-connecting-ip"]),
    pickFirstForwardedIp(headers["x-real-ip"]),
    pickFirstForwardedIp(headers["x-forwarded-for"]),
    pickFirstForwardedIp(headers["x-client-ip"]),
    pickFirstForwardedIp(headers["x-original-forwarded-for"]),
    pickFirstForwardedIp(headers["fastly-client-ip"]),
    String(req.ip || "").trim(),
  ];

  const ip = candidates.find((candidate) => candidate && candidate.toLowerCase() !== "unknown") || "";
  return ip ? normalizeIp(ip) : null;
}

function parseEnabledSetting(value?: string | null): boolean {
  if (value == null || value === "") return true;
  const normalized = String(value).trim().toLowerCase();
  return !["0", "false", "off", "no", "disabled"].includes(normalized);
}

async function isPaymentMethodEnabled(key: "checkout_enable_pix" | "checkout_enable_card", tenantId: string): Promise<boolean> {
  const value = await getSettingValue(key, tenantId);
  return parseEnabledSetting(value ?? null);
}

async function getActivePixGateway(tenantId: string): Promise<"appcnpay" | "dentpeg"> {
  const value = await getSettingValue("checkout_pix_gateway", tenantId);
  return normalizePixGatewayProvider(value ?? null);
}

async function getFreeShippingMinSubtotal(
  tenantId: string,
  shippingType?: unknown,
  neighborhoodId?: unknown,
): Promise<number | null> {
  const [standardRaw, motoboyRaw, motoboyPixDeliveryOnlyRaw] = await Promise.all([
    getSettingValue("checkout_free_shipping_min_subtotal", tenantId),
    getSettingValue("checkout_free_shipping_min_motoboy", tenantId),
    getSettingValue(MOTOBOY_PIX_DELIVERY_ONLY_KEY, tenantId),
  ]);
  return pickFreeShippingMinSubtotal({
    shippingType,
    neighborhoodId,
    standardMin: parseFreeShippingMinSubtotalSetting(standardRaw ?? ""),
    motoboyMin: parseFreeShippingMinSubtotalSetting(motoboyRaw ?? ""),
    motoboyNeverFree: parseMotoboyPixDeliveryOnly(motoboyPixDeliveryOnlyRaw ?? ""),
  });
}

async function getSettingValue(key: string, tenantId = DEFAULT_TENANT_ID): Promise<string | null> {
  const tenantRows = await db
    .select({ value: tenantSettingsTable.value })
    .from(tenantSettingsTable)
    .where(and(eq(tenantSettingsTable.tenantId, tenantId), eq(tenantSettingsTable.key, key)))
    .limit(1);

  if (tenantRows[0]?.value != null) return tenantRows[0].value;

  if (tenantId !== DEFAULT_TENANT_ID) return null;

  const legacyRows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, key))
    .limit(1);

  return legacyRows[0]?.value ?? null;
}

// ---------------------------------------------------------------------------
// POST /api/checkout/pix
// Atomically creates an order and generates a PIX charge.
// Replaces the two-step POST /api/orders + POST /api/pix/generate flow to
// eliminate the gap where the client might disconnect between the two calls.
// ---------------------------------------------------------------------------
router.post("/checkout/pix", async (req, res) => {
  const requestId = crypto.randomBytes(4).toString("hex");
  const tenantId = await requirePublicTenantId(req as any, res);
  if (!tenantId) return;
  const purchaseIp = getPurchaseIp(req) || "IP_NAO_ENCONTRADO";

  // Flags only. The checkout body (client, address, document) must not be logged.
  console.log(`[CHECKOUT/PIX:${requestId}] Request received`, JSON.stringify({
    hasClient: Boolean(req.body?.client?.name && req.body?.client?.email),
    shippingType: req.body?.shippingType,
    hasSeller: Boolean(req.body?.sellerCode),
    hasAddress: !!req.body?.address,
    hasProducts: Array.isArray(req.body?.products) ? req.body.products.length : 0,
  }));

  try {
    const pixEnabled = await isPaymentMethodEnabled("checkout_enable_pix", tenantId);
    if (!pixEnabled) {
      res.status(403).json({
        error: "PAYMENT_METHOD_DISABLED",
        message: "Pagamento via PIX está temporariamente indisponível.",
      });
      return;
    }

    const customerSession = getCustomerSession(req);
    const guestAccessToken = customerSession ? null : crypto.randomBytes(24).toString("hex");

    const {
      client, address, products, shippingType, includeInsurance,
      insurancePlan,
      shippingCost,
      sellerCode, couponCode,
      useAffiliateCredit,
      useStoreCredit,
      motoboySchedule,
    } = req.body as {
      client: { name: string; email: string; phone: string; document: string };
      address?: {
        cep?: string; street?: string; number?: string; complement?: string;
        neighborhood?: string; city?: string; state?: string;
      };
      products?: CheckoutProductInput[];
      shippingType?: string;
      includeInsurance?: boolean;
      insurancePlan?: string;
      shippingCost?: number;
      insuranceAmount?: number;
      sellerCode?: string;
      couponCode?: string;
      useAffiliateCredit?: boolean;
      useStoreCredit?: boolean;
      motoboySchedule?: MotoboyScheduleInput;
    };

    const normalizedAffiliateCode = normalizeAffiliateCode(req.body?.affiliateCode);
    const affiliate = normalizedAffiliateCode
      ? await resolveAffiliateByCode(normalizedAffiliateCode)
      : null;
    const affiliateUserId = affiliate?.userId && affiliate.userId !== customerSession?.userId
      ? affiliate.userId
      : null;

    const explicitSellerCode = String(sellerCode || "").trim().toLowerCase();
    let sellerCommissionRateSnapshot = 0;
    if (explicitSellerCode) {
      const [seller] = await db
        .select({
          hasCommission: sellersTable.hasCommission,
          commissionRate: sellersTable.commissionRate,
        })
        .from(sellersTable)
        .where(and(eq(sellersTable.tenantId, tenantId), eq(sellersTable.slug, explicitSellerCode)));
      if (seller?.hasCommission) {
        sellerCommissionRateSnapshot = Number(seller.commissionRate ?? 0);
      }
    }
    let resolvedSellerCode: string | null = explicitSellerCode || null;
    let resolvedCommissionRate = sellerCommissionRateSnapshot;
    let sellerSource: "link" | "organic" | null = explicitSellerCode ? "link" : null;

    // ── Validate client fields ────────────────────────────────────────────
    if (!client?.name || !client?.email || !client?.phone || !client?.document) {
      console.warn(`[CHECKOUT/PIX:${requestId}] Validation failed — missing client fields:`, {
        name: !client?.name, email: !client?.email,
        phone: !client?.phone, document: !client?.document,
      });
      res.status(400).json({ error: "INVALID_INPUT", message: "Nome, e-mail, telefone e CPF são obrigatórios." });
      return;
    }

    // ── Create the order record ───────────────────────────────────────────
    const orderId = crypto.randomBytes(8).toString("hex");

    const productItems = Array.isArray(products) ? products : [];
    if (productItems.length === 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Carrinho vazio." });
      return;
    }

    const productIds = Array.from(new Set(productItems.map((p) => String(p?.id || "")).filter(Boolean)));
    let productRows = new Map<string, typeof productsTable.$inferSelect>();
    if (productIds.length > 0) {
      const rows = await db.select().from(productsTable).where(and(eq(productsTable.tenantId, tenantId), inArray(productsTable.id, productIds)));
      productRows = new Map(rows.map((row) => [row.id, row]));
    }

    for (const item of productItems) {
      if (item.isBump === true) continue;
      const productId = String(item.id || "").trim();
      const current = productRows.get(productId);
      if (!current) continue;
      const applied = applyVariantToOrderItem({
        groups: parseVariantGroups(current.variantGroups),
        isBump: false,
        selectedRaw: item.selectedVariants,
        variantLabel: item.variantLabel,
        rawName: String(item.name || current.name || "Produto"),
        productImage: current.image ?? null,
      });
      if (!applied.ok) {
        res.status(400).json({ error: "INVALID_VARIANT", message: applied.message });
        return;
      }
    }

    const flashDecision = await resolveCheckoutFlash({
      tenantId,
      reservationId: req.body?.flashReservationId,
      reservationIds: req.body?.flashReservationIds,
      visitorKey: req.body?.flashVisitorId,
      customerUserId: customerSession?.userId ?? null,
      paymentMethod: "pix",
      couponCode,
      lines: productItems,
    });
    if (!flashDecision.ok) {
      res.status(flashDecision.status).json({ error: flashDecision.error, message: flashDecision.message });
      return;
    }
    const flashHits = flashDecision.hits;

    const invalidQuantity = productItems.some((item) => {
      const quantity = Number(item?.quantity);
      return !Number.isInteger(quantity) || quantity <= 0;
    });
    if (invalidQuantity) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Quantidade inválida no carrinho." });
      return;
    }

    const hasBumpLines = productItems.some((item) => item?.isBump === true);
    const activeOrderBumps = hasBumpLines ? await loadActiveOrderBumpsForPricing(tenantId) : [];
    const cartRegularProductIds = new Set(
      productItems
        .filter((item) => item?.isBump !== true)
        .map((item) => String(item?.id || "").trim())
        .filter(Boolean),
    );

    const unavailableProducts: string[] = [];
    const priceChanges: Array<{ id: string; name: string; sentPrice: number; currentPrice: number }> = [];
    const orderProducts = productItems
      .map((item) => {
        const productId = String(item.id || "").trim();
        const quantity = Number(item.quantity) || 0;
        if (!productId || quantity <= 0) return null;

        const current = productRows.get(productId);
        if (!current || isProductUnavailable(current)) {
          unavailableProducts.push(productId);
          return null;
        }

        const sentUnitPrice = Number(item.price) || 0;
        const isBump = item.isBump === true;
        let catalogUnitPrice: number;
        if (isBump) {
          // Preço do bump sai da configuração no banco, nunca do navegador.
          const bumpDecision = resolveBumpLinePrice({
            bumps: activeOrderBumps,
            offerProductId: productId,
            offerCatalogPrice: Number(current.price || 0),
            quantity,
            sentUnitPrice,
            cartProductIds: cartRegularProductIds,
          });
          if (bumpDecision.ok) {
            catalogUnitPrice = bumpDecision.unitPrice;
          } else {
            catalogUnitPrice = bumpDecision.expectedUnitPrice ?? resolveUnitPriceForQuantity(current, quantity);
            priceChanges.push({
              id: productId,
              name: current.name,
              sentPrice: sentUnitPrice,
              currentPrice: catalogUnitPrice,
            });
          }
        } else {
          catalogUnitPrice = resolveUnitPriceForQuantity(current, quantity);
        }
        const serverUnitPrice = unitPriceWithFlash({
          catalogUnitPrice,
          flash: flashHits,
          productId,
          isBump,
        });
        const applied = applyVariantToOrderItem({
          groups: parseVariantGroups(current.variantGroups),
          isBump,
          selectedRaw: item.selectedVariants,
          variantLabel: item.variantLabel,
          rawName: String(item.name || current.name || "Produto"),
          productImage: current.image ?? null,
        });
        if (!applied.ok) return null;

        if (!isBump && Math.abs(sentUnitPrice - serverUnitPrice) > 0.001) {
          priceChanges.push({
            id: productId,
            name: current.name,
            sentPrice: sentUnitPrice,
            currentPrice: serverUnitPrice,
          });
        }

        return {
          id: productId,
          name: applied.name,
          quantity,
          price: serverUnitPrice,
          costPrice: Number(current.costPrice || 0),
          ...(flashHits.some((hit) => !isBump && hit.productId === productId) ? { flashOffer: true } : {}),
          ...(applied.selectedVariants && applied.selectedVariants.length > 0
            ? {
                selectedVariants: applied.selectedVariants,
                variantLabel: applied.variantLabel,
                image: applied.image,
              }
            : {}),
        };
      })
      .filter((item): item is {
        id: string;
        name: string;
        quantity: number;
        price: number;
        costPrice: number;
        flashOffer?: boolean;
        image?: string | null;
        selectedVariants?: Array<{ groupName: string; option: string }>;
        variantLabel?: string;
      } => Boolean(item));

    if (unavailableProducts.length > 0) {
      res.status(400).json({
        error: "UNAVAILABLE_PRODUCT",
        message: "Um ou mais produtos não estão mais disponíveis.",
      });
      return;
    }

    if (priceChanges.length > 0) {
      res.status(409).json({
        error: "PRICE_CHANGED",
        message: "Os preços do carrinho foram atualizados. Revise e tente novamente.",
        items: priceChanges,
      });
      return;
    }

    if (isMotoboyShippingType(shippingType)) {
      const eligibleRaw = await getSettingValue("motoboy_eligible_product_ids", tenantId);
      if (!isCartEligibleForMotoboy(cartProductIdsFromItems(orderProducts), eligibleRaw)) {
        res.status(400).json({
          error: "MOTOBOY_NOT_ELIGIBLE",
          message: "Este carrinho não é elegível para entrega por motoboy.",
        });
        return;
      }
    }

    const computedSubtotal = orderProducts.reduce((acc, p) => acc + (Number(p.quantity) || 0) * (Number(p.price) || 0), 0);
    const resolvedShipping = await resolveCheckoutShippingBaseCost({
      tenantId,
      shippingOptionId: req.body?.shippingOptionId,
      shippingType,
      clientShippingCost: shippingCost,
      address: req.body?.address,
    });
    if (!resolvedShipping.ok) {
      if (resolvedShipping.reason === "MOTOBOY_NOT_AVAILABLE") {
        res.status(400).json({ error: "MOTOBOY_NOT_AVAILABLE", message: MOTOBOY_NOT_AVAILABLE_MESSAGE });
      } else {
        res.status(409).json({ error: "SHIPPING_CHANGED", message: SHIPPING_CHANGED_MESSAGE });
      }
      return;
    }
    const shippingBaseCost = resolvedShipping.baseCost;
    const freeShippingMinSubtotal = await getFreeShippingMinSubtotal(
      tenantId,
      shippingType,
      resolvedShipping.motoboyAreaId ?? motoboySchedule?.neighborhoodId,
    );
    const computedShippingCost = resolveShippingCostWithFreeThreshold({
      subtotal: computedSubtotal,
      shippingBaseCost,
      freeShippingMinSubtotal,
    });
    if (!shippingCostMatches(shippingCost, computedShippingCost)) {
      res.status(409).json({ error: "SHIPPING_CHANGED", message: SHIPPING_CHANGED_MESSAGE, shippingCost: computedShippingCost });
      return;
    }
    const couponOrderValue = computedSubtotal + computedShippingCost;

    let normalizedCouponCode: string | null = null;
    let computedDiscountAmount = 0;

    if (couponCode?.trim()) {
      const cleanCouponCode = String(couponCode).trim().toUpperCase();
      const [coupon] = await db.select().from(couponsTable).where(and(eq(couponsTable.tenantId, tenantId), eq(couponsTable.code, cleanCouponCode)));
      if (!coupon) {
        res.status(400).json({ error: "INVALID_COUPON", message: "Cupom não encontrado." });
        return;
      }
      const evaluation = evaluateCouponForProducts(coupon, orderProducts, couponOrderValue);
      if (!evaluation.valid) {
        res.status(400).json({
          error: evaluation.error || "INVALID_COUPON",
          message: evaluation.message || "Cupom inválido para este carrinho.",
        });
        return;
      }
      normalizedCouponCode = cleanCouponCode;
      computedDiscountAmount = evaluation.discountAmount;

      console.warn(`[CHECKOUT/PIX:${requestId}] Coupon applied`, {
        code: cleanCouponCode,
        orderValue: couponOrderValue,
        eligibleSubtotal: evaluation.eligibleSubtotal,
        discountAmount: evaluation.discountAmount,
        productsCount: orderProducts.length,
        purchaseIp,
        customerEmail: client?.email || null,
      });
    }

    const insuranceSettings = await loadCheckoutInsuranceSettings((key) => getSettingValue(key, tenantId));
    const insurance = resolveCheckoutInsurance({
      includeInsurance,
      insurancePlan,
      subtotal: computedSubtotal,
      shippingCost: computedShippingCost,
      discountAmount: computedDiscountAmount,
      lines: insuranceLinesFromProducts(orderProducts),
      settings: insuranceSettings,
    });
    const computedInsuranceAmount = insurance.insuranceAmount;
    const amount = insurance.total;
    if (!amount || amount <= 0) {
      console.warn(`[CHECKOUT/PIX:${requestId}] Validation failed — invalid computed amount: ${amount}`);
      res.status(400).json({ error: "INVALID_INPUT", message: "Valor inválido. Deve ser maior que zero." });
      return;
    }

    let assignedOrderNumber = 0;
    await db.transaction(async (tx) => {
      if (!resolvedSellerCode) {
        const organicSeller = await assignNextOrganicSeller(tx, tenantId);
        if (organicSeller) {
          resolvedSellerCode = organicSeller.slug;
          resolvedCommissionRate = organicSeller.commissionRate;
          sellerSource = "organic";
        }
      }
      assignedOrderNumber = await reserveNextOrderNumber(tx, tenantId);
      for (const hit of flashHits) {
        const consumed = await consumeFlashReservation(tx, hit.reservationId, orderId);
        if (!consumed) {
          throw new FlashOfferError("FLASH_EXPIRED", "A promoção relâmpago expirou. O preço voltou ao normal.");
        }
      }
      const reservedMotoboySchedule = isMotoboyShippingType(shippingType)
        ? await reserveMotoboySchedule(tx, tenantId, orderId, motoboySchedule || {})
        : null;

      await tx.insert(ordersTable).values({
        id:                  orderId,
        orderNumber:         assignedOrderNumber,
        tenantId,
        userId:              customerSession?.userId ?? null,
        guestAccessToken,
        affiliateUserId,
        affiliateCode:       affiliateUserId ? normalizedAffiliateCode : null,
        clientName:          client.name,
        clientEmail:         client.email,
        clientPhone:         client.phone,
        clientDocument:      client.document,
        purchaseIp,
        addressCep:          address?.cep          || null,
        addressStreet:       address?.street       || null,
        addressNumber:       address?.number       || null,
        addressComplement:   address?.complement   || null,
        addressNeighborhood: address?.neighborhood || null,
        addressCity:         address?.city         || null,
        addressState:        address?.state        || null,
        products:            orderProducts,
        shippingType:        shippingType || "Frete",
        motoboyDeliveryDate: reservedMotoboySchedule?.date || null,
        motoboyDeliveryTime: reservedMotoboySchedule?.time || null,
        motoboyDeliveryDurationHours: reservedMotoboySchedule?.durationHours || null,
        ...insuranceSnapshotColumns(insurance),
        subtotal:            String(computedSubtotal),
        shippingCost:        String(computedShippingCost),
        total:               String(amount),
        status:              "pending",
        paymentMethod:       "pix",
        sellerCode:          resolvedSellerCode,
        sellerSource,
        sellerCommissionRateSnapshot: String(resolvedCommissionRate),
        couponCode:          normalizedCouponCode,
        discountAmount:      computedDiscountAmount > 0 ? String(computedDiscountAmount) : null,
      });
    });

    let storeCreditUsed = 0;
    if (useStoreCredit === true && customerSession?.userId) {
      storeCreditUsed = await applyStoreCreditToOrder({
        tenantId,
        userId: customerSession.userId,
        orderId,
        requestedAmount: amount,
      });
      if (storeCreditUsed > 0) {
        const payableAfterStore = Math.max(0, amount - storeCreditUsed);
        await db
          .update(ordersTable)
          .set({
            total: String(payableAfterStore),
            storeCreditUsed: String(storeCreditUsed),
            paymentMethod: payableAfterStore <= 0 ? "store_credit" : "pix",
            status: payableAfterStore <= 0 ? "paid" : "pending",
            updatedAt: new Date(),
          })
          .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId)));
      }
    }

    let affiliateCreditUsed = 0;
    const remainingAfterStore = Math.max(0, amount - storeCreditUsed);
    if (useAffiliateCredit === true && customerSession?.userId && remainingAfterStore > 0) {
      affiliateCreditUsed = await applyAffiliateCreditToOrder({
        userId: customerSession.userId,
        orderId,
        requestedAmount: remainingAfterStore,
      });

      if (affiliateCreditUsed > 0) {
        const payableAmount = Math.max(0, remainingAfterStore - affiliateCreditUsed);
        await db
          .update(ordersTable)
          .set({
            total: String(payableAmount),
            affiliateCreditUsed: String(affiliateCreditUsed),
            paymentMethod: payableAmount <= 0 ? "affiliate_credit" : "pix",
            status: payableAmount <= 0 ? "paid" : "pending",
            updatedAt: new Date(),
          })
          .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId)));
      }
    }

    if (affiliateUserId) {
      await registerAffiliateLead({
        tenantId,
        affiliateUserId,
        referredUserId: customerSession?.userId ?? null,
        referredEmail: client?.email ?? null,
      });
    }

    console.log(`[CHECKOUT/PIX:${requestId}] Order created: ${orderId} (sellerCode=${resolvedSellerCode || "none"})`);

    // Geo lookup — fire and forget, não bloqueia a resposta
    lookupIpGeo(purchaseIp).then((geo) => {
      if (!geo) return;
      db.update(ordersTable)
        .set({ ipCity: geo.city, ipRegion: geo.region, ipIsp: geo.isp, ipIsProxy: geo.isProxy })
        .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId)))
        .catch(() => {});
    }).catch(() => {});

    broadcastNotification({
      type: "new_order",
      data: {
        id:            orderId,
        clientName:    client.name,
        total:         amount,
        paymentMethod: "pix",
        sellerCode:    resolvedSellerCode,
        tenantId,
        createdAt:     new Date().toISOString(),
      },
    });
    void sendOutboundWebhook("new_order", {
      id: orderId,
      clientName: client.name,
      total: amount,
      paymentMethod: "pix",
      sellerCode: resolvedSellerCode,
      createdAt: new Date().toISOString(),
    }, { tenantId });

    await addOrderEvent({
      orderId,
      tenantId,
      action: "created",
      actorType: "customer",
      actorUsername: client.name,
      payload: { paymentMethod: "pix", total: amount, orderNumber: assignedOrderNumber },
    });

    // Increment coupon usage if applicable
    if (normalizedCouponCode) {
      try { await incrementCouponUse(normalizedCouponCode, tenantId); } catch { /* non-fatal */ }
    }

    let payableAmount = Math.max(0, amount - storeCreditUsed - affiliateCreditUsed);

    // ── Motoboy: Pix só da entrega (ligado no admin) ─────────────────────
    // O Pix cobra a taxa do motoboy; o resto fica para pagar quando o
    // motoboy chega. O total do pedido passa a ser o valor do Pix (como a
    // carteira já faz) e o saldo fica em amount_due_on_delivery. Motoboy
    // grátis ou carrinho que não passa da taxa: o Pix cobra tudo.
    let amountDueOnDelivery = 0;
    if (payableAmount > 0 && isMotoboyShippingType(shippingType)) {
      const splitEnabled = parseMotoboyPixDeliveryOnly(await getSettingValue(MOTOBOY_PIX_DELIVERY_ONLY_KEY, tenantId));
      const split = splitMotoboyPixPayment({
        enabled: splitEnabled,
        isMotoboy: true,
        shippingCost: computedShippingCost,
        payable: payableAmount,
      });
      if (split) {
        const splitResult = await db
          .update(ordersTable)
          .set({
            total: String(split.pixAmount),
            amountDueOnDelivery: String(split.dueOnDelivery),
            updatedAt: new Date(),
          })
          .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId), eq(ordersTable.status, "pending")));
        // Só cobra a taxa se o pedido foi mesmo gravado assim; senão o Pix
        // cobra o pedido inteiro, como antes.
        const splitApplied = updatedRowCount(splitResult) === 1;
        if (splitApplied) {
          payableAmount = split.pixAmount;
          amountDueOnDelivery = split.dueOnDelivery;
        } else {
          console.warn(`[CHECKOUT/PIX:${requestId}] Motoboy split not applied for order ${orderId}`);
        }
      }
      if (split && amountDueOnDelivery > 0) {
        await addOrderEvent({
          orderId,
          tenantId,
          action: "motoboy_pix_split",
          actorType: "system",
          actorUsername: "Checkout",
          payload: {
            summary: `Pix de ${brl(split.pixAmount)} (entrega) · ${brl(split.dueOnDelivery)} na entrega`,
            pixAmount: split.pixAmount,
            amountDueOnDelivery: split.dueOnDelivery,
          },
        });
      }
    }

    if (payableAmount <= 0) {
      await syncSellerWeeklyCommission(orderId);
      await ensureOrderCommission(orderId);
      await allocateOrderLogistics(orderId);
      await enqueueFilialOrderPurchaseRequest(orderId);
      await addOrderEvent({
        orderId,
        tenantId,
        action: "marked_paid",
        actorType: "system",
        actorUsername: storeCreditUsed > 0 ? "Carteira" : "Crédito afiliado",
        payload: {
          fromStatus: "pending",
          toStatus: "paid",
          source: storeCreditUsed > 0 ? "store_credit" : "affiliate_credit",
        },
      });
      broadcastNotification({ type: "order_paid", data: { id: orderId, status: "paid", tenantId } });
      void sendOutboundWebhook("order_paid", {
        id: orderId,
        status: "paid",
        coveredByAffiliateCredit: affiliateCreditUsed > 0,
        coveredByStoreCredit: storeCreditUsed > 0,
      }, { tenantId });
      scheduleOrderPaidWhatsapp(orderId);
      res.json({
        orderId,
        orderNumber: assignedOrderNumber || null,
        sellerCode: resolvedSellerCode || null,
        affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
        guestAccessToken,
        isGuestOrder: !customerSession,
        status: "paid",
        coveredByAffiliateCredit: affiliateCreditUsed > 0,
        coveredByStoreCredit: storeCreditUsed > 0,
        affiliateCreditUsed,
        storeCreditUsed,
        remainingToPay: 0,
      });
      return;
    }

    // ── Pix pela chave da loja (QR próprio, sem gateway) ───────────────────
    // Ligado no painel desta loja e com a chave no ambiente: valor exato com
    // desconto de identificação (centavos únicos, ímpares na Ka), pra o Pix
    // achar o pedido no extrato lido pelo Banco MCP. Desligado: o gateway de
    // sempre, sem nenhuma mudança.
    const chaveConfig = await storePixChaveConfig(tenantId).catch((err) => {
      console.error(`[CHECKOUT/PIX:${requestId}] Pix chave config error:`, err instanceof Error ? err.message : err);
      return null;
    });
    if (chaveConfig) {
      let issued;
      try {
        issued = await issueChavePixForOrder({
          config: chaveConfig,
          orderId,
          tenantId,
          baseCents: Math.round(payableAmount * 100),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Erro ao gerar pagamento PIX.";
        console.error(`[CHECKOUT/PIX:${requestId}] Pix chave error for order ${orderId}:`, msg);
        await db.update(ordersTable)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId)))
          .catch(() => {});
        await db.delete(motoboyDeliveryReservationsTable)
          .where(and(
            eq(motoboyDeliveryReservationsTable.orderId, orderId),
            eq(motoboyDeliveryReservationsTable.tenantId, tenantId),
          ))
          .catch(() => {});
        res.status(400).json({ error: "GATEWAY_ERROR", message: "Não foi possível gerar o PIX. Tente novamente." });
        return;
      }
      const chargedAmount = issued.amountCents / 100;
      console.log(`[CHECKOUT/PIX:${requestId}] Pix chave for order ${orderId} amount=${chargedAmount} uniqueCents=${issued.uniqueCents ?? "none"}`);
      res.json({
        orderId,
        orderNumber: assignedOrderNumber || null,
        sellerCode: resolvedSellerCode || null,
        affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
        guestAccessToken,
        isGuestOrder: !customerSession,
        gatewayProvider: "chave",
        transactionId: issued.transactionId,
        status: "PENDING",
        affiliateCreditUsed,
        storeCreditUsed,
        remainingToPay: chargedAmount,
        amountDueOnDelivery: amountDueOnDelivery > 0 ? amountDueOnDelivery : null,
        pixAmount: chargedAmount,
        pixUniqueCents: issued.uniqueCents,
        pixCode: issued.pixCode,
        pixBase64: issued.qrDataUrl,
        pixImage: "",
        expiresAt: new Date(Date.now() + PIX_DURATION_MS).toISOString(),
      });
      return;
    }

    // ── Generate PIX charge ───────────────────────────────────────────────
    const gatewayProvider = await getActivePixGateway(tenantId);
    const identifier  = genIdentifier();
    const webhookSecret = String(process.env.WEBHOOK_SHARED_SECRET || "").trim();
    const callbackBase = buildCallbackUrl(req as never, "/webhook/pix");
    const callbackUrl = webhookSecret
      ? `${callbackBase}${callbackBase.includes("?") ? "&" : "?"}whsec=${encodeURIComponent(webhookSecret)}`
      : callbackBase;
    console.log(`[CHECKOUT/PIX:${requestId}] Generating PIX for order ${orderId} via ${gatewayProvider} amount=${payableAmount} hasCallback=${Boolean(callbackUrl)}`);

    let gatewayData;
    try {
      gatewayData = await createPixChargeWithProvider({
        identifier,
        amount: payableAmount,
        provider: gatewayProvider,
        tenantId,
        client: {
          name:     client.name,
          email:    client.email,
          phone:    client.phone,
          document: client.document,
        },
        metadata: {
          orderId,
          shippingType:     shippingType || "normal",
          includeInsurance: String(insurance.includeInsurance),
          insurancePlan: insurance.plan,
        },
        callbackUrl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Erro ao gerar pagamento PIX.";
      console.error(`[CHECKOUT/PIX:${requestId}] Gateway error for order ${orderId}:`, msg);
      // Order was created but PIX failed — mark as failed so admin knows
      await db.update(ordersTable)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId)))
        .catch(() => {});
      await db.delete(motoboyDeliveryReservationsTable)
        .where(and(
          eq(motoboyDeliveryReservationsTable.orderId, orderId),
          eq(motoboyDeliveryReservationsTable.tenantId, tenantId),
        ))
        .catch(() => {});
      res.status(400).json({ error: "GATEWAY_ERROR", message: msg });
      return;
    }

    const expiresAt = new Date(Date.now() + PIX_DURATION_MS).toISOString();

    try {
      await rememberGatewayChargeProof({
        transactionId: gatewayData.transactionId,
        tenantId,
        webhookToken: gatewayData.webhookToken,
      });
    } catch {
      console.error(`[CHECKOUT/PIX:${requestId}] proof not stored`);
      res.status(500).json({ error: "PIX_PROOF_NOT_STORED", message: "Não foi possível guardar a confirmação do PIX." });
      return;
    }
    delete gatewayData.webhookToken;

    // Link PIX transaction to the order
    await db.update(ordersTable)
      .set({
        transactionId: gatewayData.transactionId,
        status: "awaiting_payment",
        updatedAt: new Date(),
      })
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId)));

    console.log(`[CHECKOUT/PIX:${requestId}] PIX generated — transactionId: ${gatewayData.transactionId}`);

    res.json({
      orderId,
      orderNumber: assignedOrderNumber || null,
      sellerCode: resolvedSellerCode || null,
      affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
      guestAccessToken,
      isGuestOrder: !customerSession,
      gatewayProvider: gatewayData.gatewayProvider || gatewayProvider,
      transactionId: gatewayData.transactionId,
      status:        gatewayData.status,
      affiliateCreditUsed,
      storeCreditUsed,
      remainingToPay: payableAmount,
      amountDueOnDelivery: amountDueOnDelivery > 0 ? amountDueOnDelivery : null,
      pixCode:       gatewayData.pix?.code   || "",
      pixBase64:     gatewayData.pix?.base64 || "",
      pixImage:      gatewayData.pix?.image  || "",
      expiresAt,
    });
  } catch (err) {
    if (err instanceof MotoboyScheduleError) {
      res.status(err.code === "DELIVERY_SLOT_UNAVAILABLE" ? 409 : 400).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof FlashOfferError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    console.error(`[CHECKOUT/PIX:${requestId}] Unexpected error:`, err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro interno ao processar pedido. Tente novamente." });
  }
});

export default router;
