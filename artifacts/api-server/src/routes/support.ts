import { Router, type IRouter } from "express";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import crypto from "crypto";
import { db, ordersTable, productsTable, supportTicketsTable } from "@workspace/db";
import { getAdminScope, requireAdminAuth } from "./admin-auth";
import { broadcastNotification } from "./notifications";
import { createOrRefreshReshipment } from "../lib/reshipments";
import { DEFAULT_TENANT_ID, requirePublicTenantId } from "../lib/tenant-context";
import { reserveNextOrderNumber } from "../lib/order-number";
import { readCheckoutTokenSecret } from "../lib/checkout-token-secret";
import { buildSupportOrderRef, isSupportOrderRef, supportOrderRefMatches } from "../lib/support-order-ref";
import {
  evaluateCanReship,
  evaluateOpenInsuranceClaim,
  evaluateResolveInsuranceClaim,
  orderInsurancePlan,
  parseInsuranceClaimChoice,
  parseInsuranceClaimStatus,
  parseInsuranceProblem,
} from "../lib/insurance-claims-policy";
import { creditProductRefund } from "../lib/customer-wallet";
import { actorFromAdminRequest, addOrderEvent } from "../lib/order-events";

const router: IRouter = Router();

function buildOrdersTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(ordersTable.tenantId, tenantId), isNull(ordersTable.tenantId), eq(ordersTable.tenantId, ""));
  }

  return eq(ordersTable.tenantId, tenantId);
}

function buildSupportTicketsTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(
      eq(supportTicketsTable.tenantId, tenantId),
      isNull(supportTicketsTable.tenantId),
      eq(supportTicketsTable.tenantId, ""),
    );
  }

  return eq(supportTicketsTable.tenantId, tenantId);
}

function buildProductsTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(productsTable.tenantId, tenantId), isNull(productsTable.tenantId), eq(productsTable.tenantId, ""));
  }

  return eq(productsTable.tenantId, tenantId);
}

function normalizeSellerCode(value: unknown): string | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized || null;
}

function getSupportAdminScope(req: Parameters<typeof router.get>[1] extends (req: infer R, _res: infer _S) => unknown ? R : never, res: Parameters<typeof router.get>[1] extends (_req: infer _R, res: infer S) => unknown ? S : never) {
  const scope = getAdminScope(req as never);
  if (!scope) {
    (res as any).status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
    return null;
  }
  if (!scope.hasGlobalAccess && !scope.sellerCode) {
    (res as any).status(403).json({ error: "FORBIDDEN", message: "Usuário sem seller vinculado." });
    return null;
  }
  return { hasGlobalAccess: scope.hasGlobalAccess, sellerCode: normalizeSellerCode(scope.sellerCode), tenantId: scope.tenantId || DEFAULT_TENANT_ID };
}

async function ticketBelongsToScope(orderId: string, scope: { hasGlobalAccess: boolean; sellerCode: string | null; tenantId: string }): Promise<boolean> {
  if (scope.hasGlobalAccess) return true;
  const rows = await db
    .select({ id: ordersTable.id })
    .from(ordersTable)
    .where(and(buildOrdersTenantWhere(scope.tenantId), eq(ordersTable.id, orderId), eq(ordersTable.sellerCode, scope.sellerCode!)))
    .limit(1);
  return !!rows[0];
}

type AddressChangePayload = {
  cep: string;
  street: string;
  number: string;
  complement?: string;
  neighborhood: string;
  city: string;
  state: string;
};

function onlyDigits(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "");
}

function normalizedDocumentSql(column: typeof ordersTable.clientDocument) {
  return sql<string>`REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${column}, '.', ''), '-', ''), '/', ''), ' ', ''), '\t', '')`;
}

function maskName(raw: string | null | undefined): string {
  const source = String(raw ?? "").trim();
  if (!source) return "Cliente";
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    if (parts[0].length <= 2) return parts[0][0] + "*";
    return parts[0].slice(0, 2) + "*".repeat(Math.max(1, parts[0].length - 2));
  }
  const first = parts[0];
  const last = parts[parts.length - 1];
  const firstMasked = first.length <= 2 ? first[0] + "*" : first.slice(0, 2) + "*".repeat(Math.max(1, first.length - 2));
  const lastMasked = last.length <= 1 ? "*" : "*" + last.slice(1);
  return `${firstMasked} ${lastMasked}`;
}

function getOrderProducts(raw: unknown): Array<{ id?: string; name?: string; quantity?: number; image?: string | null }> {
  if (Array.isArray(raw)) return raw as Array<{ id?: string; name?: string; quantity?: number; image?: string | null }>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as Array<{ id?: string; name?: string; quantity?: number; image?: string | null }>) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function publicProductImage(raw: unknown, catalogImage?: string): string | null {
  const snapshot = String(raw ?? "").trim();
  if (snapshot) return snapshot;
  const catalog = String(catalogImage ?? "").trim();
  return catalog || null;
}

type AdminOrderProduct = {
  id: string;
  name: string;
  quantity: number;
  price: number;
  costPrice?: number;
  image?: string | null;
};

function parseAdminOrderProducts(raw: unknown): AdminOrderProduct[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })()
      : [];

  return list
    .map((item) => {
      const row = item as Record<string, unknown>;
      const id = String(row.id || row.productId || "").trim();
      const name = String(row.name || "Produto").trim() || "Produto";
      const quantity = Number(row.quantity || 0);
      const price = Number(row.price || 0);
      const costPrice = row.costPrice == null ? undefined : Number(row.costPrice);
      const image = row.image == null ? null : String(row.image || "").trim() || null;
      return {
        id,
        name,
        quantity: Number.isFinite(quantity) ? quantity : 0,
        price: Number.isFinite(price) ? price : 0,
        costPrice: costPrice != null && Number.isFinite(costPrice) ? costPrice : undefined,
        image,
      };
    })
    .filter((item) => item.id && item.quantity > 0);
}

function normalizeAddressChange(raw: unknown): AddressChangePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;

  const cepDigits = String(source.cep ?? "").replace(/\D/g, "");
  const street = String(source.street ?? "").trim();
  const number = String(source.number ?? "").trim();
  const complement = String(source.complement ?? "").trim();
  const neighborhood = String(source.neighborhood ?? "").trim();
  const city = String(source.city ?? "").trim();
  const state = String(source.state ?? "").trim().toUpperCase();

  if (!cepDigits && !street && !number && !neighborhood && !city && !state && !complement) {
    return null;
  }

  if (!street || !number || !neighborhood || !city || cepDigits.length !== 8 || state.length !== 2) {
    throw new Error("Endereco incompleto. Preencha CEP, rua, numero, bairro, cidade e UF.");
  }

  return {
    cep: cepDigits,
    street,
    number,
    complement: complement || "",
    neighborhood,
    city,
    state,
  };
}

function parseAddressChangeJson(raw: string | null | undefined): AddressChangePayload | null {
  if (!raw) return null;
  try {
    return normalizeAddressChange(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function isLatestTicketForOrder(orderId: string, ticketId: string): Promise<boolean> {
  const latestRows = await db
    .select({ id: supportTicketsTable.id })
    .from(supportTicketsTable)
    .where(eq(supportTicketsTable.orderId, orderId))
    .orderBy(desc(supportTicketsTable.createdAt), desc(supportTicketsTable.id))
    .limit(1);

  return latestRows[0]?.id === ticketId;
}

async function applyAddressChangeToOrder(params: {
  orderId: string;
  addressChange: AddressChangePayload;
  scope: { hasGlobalAccess: boolean; sellerCode: string | null; tenantId: string };
}): Promise<void> {
  await db
    .update(ordersTable)
    .set({
      addressCep: params.addressChange.cep,
      addressStreet: params.addressChange.street,
      addressNumber: params.addressChange.number,
      addressComplement: params.addressChange.complement || null,
      addressNeighborhood: params.addressChange.neighborhood,
      addressCity: params.addressChange.city,
      addressState: params.addressChange.state,
      updatedAt: new Date(),
    })
    .where(params.scope.hasGlobalAccess
      ? and(buildOrdersTenantWhere(params.scope.tenantId), eq(ordersTable.id, params.orderId))
      : and(buildOrdersTenantWhere(params.scope.tenantId), eq(ordersTable.id, params.orderId), eq(ordersTable.sellerCode, params.scope.sellerCode!)));
}

// ---------------------------------------------------------------------------
// POST /api/support/orders-by-cpf
// ---------------------------------------------------------------------------
router.post("/support/orders-by-cpf", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as any, res);
    if (!tenantId) return;
    const cpf = onlyDigits(req.body?.cpf);
    if (cpf.length !== 11) {
      res.status(400).json({ error: "INVALID_INPUT", message: "CPF invalido." });
      return;
    }

    const rows = await db
      .select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        clientName: ordersTable.clientName,
        total: ordersTable.total,
        status: ordersTable.status,
        createdAt: ordersTable.createdAt,
        products: ordersTable.products,
        includeInsurance: ordersTable.includeInsurance,
        insurancePlan: ordersTable.insurancePlan,
        insuranceClaimStatus: ordersTable.insuranceClaimStatus,
        insuranceReshipCount: ordersTable.insuranceReshipCount,
        parentOrderId: ordersTable.parentOrderId,
      })
      .from(ordersTable)
      .where(
        and(
          buildOrdersTenantWhere(tenantId),
          inArray(ordersTable.status, ["paid", "completed"]),
          sql`${normalizedDocumentSql(ordersTable.clientDocument)} = ${cpf}`,
        ),
      )
      .orderBy(desc(ordersTable.createdAt))
      .limit(10);

    const parsedProducts = rows.map((row) => getOrderProducts(row.products));
    const productIds = [...new Set(
      parsedProducts.flatMap((items) => items.map((item) => String(item?.id ?? "").trim()).filter(Boolean)),
    )];
    const imageByProductId = new Map<string, string>();
    if (productIds.length > 0) {
      const catalogRows = await db
        .select({ id: productsTable.id, image: productsTable.image })
        .from(productsTable)
        .where(and(buildProductsTenantWhere(tenantId), inArray(productsTable.id, productIds)));
      for (const catalog of catalogRows) {
        const image = String(catalog.image || "").trim();
        if (image) imageByProductId.set(catalog.id, image);
      }
    }

    // O id real do pedido não sai na busca pública: o cliente recebe uma referência
    // que só abre chamado junto com o mesmo CPF.
    const refSecret = readCheckoutTokenSecret();
    const orders = rows.map((row, index) => ({
      id: buildSupportOrderRef(refSecret, { tenantId, orderId: row.id, cpf }),
      orderNumber: row.orderNumber ?? null,
      clientName: maskName(row.clientName),
      total: Number(row.total),
      status: row.status,
      createdAt: row.createdAt?.toISOString() ?? new Date().toISOString(),
      isReshipChild: Boolean(row.parentOrderId),
      includeInsurance: Boolean(row.includeInsurance),
      insurancePlan: row.insurancePlan || null,
      insuranceClaimStatus: row.insuranceClaimStatus || "none",
      insuranceReshipCount: Number(row.insuranceReshipCount || 0),
      products: parsedProducts[index].map((p) => {
        const id = String(p?.id ?? "").trim();
        return {
          name: String(p?.name ?? "Produto"),
          quantity: Number(p?.quantity) || 0,
          image: publicProductImage(p?.image, id ? imageByProductId.get(id) : undefined),
        };
      }),
    }));

    res.json({ orders });
  } catch (err) {
    console.error("Support cpf lookup error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao localizar pedidos." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/support/tickets
// ---------------------------------------------------------------------------
router.post("/support/tickets", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as any, res);
    if (!tenantId) return;
    const cpf = onlyDigits(req.body?.cpf);
    const orderRef = String(req.body?.orderId ?? "").trim();
    let orderId = orderRef;
    const description = String(req.body?.description ?? "").trim();
    const trackingCode = String(req.body?.trackingCode ?? "").trim();
    const imageData = req.body?.imageData == null ? null : String(req.body.imageData);
    let addressChange: AddressChangePayload | null = null;

    if (cpf.length !== 11 || !orderId || description.length < 10) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Dados invalidos para abertura do chamado." });
      return;
    }

    if (description.length > 3000) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Descricao muito longa." });
      return;
    }

    if (!trackingCode || trackingCode.length < 6) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe o numero de rastreio (minimo 6 caracteres)." });
      return;
    }

    if (imageData && (!imageData.startsWith("data:image/") || imageData.length > 8 * 1024 * 1024)) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Imagem invalida. Envie PNG/JPG ate 5MB." });
      return;
    }

    try {
      addressChange = normalizeAddressChange(req.body?.addressChange);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Endereco invalido.";
      res.status(400).json({ error: "INVALID_INPUT", message });
      return;
    }

    if (isSupportOrderRef(orderRef)) {
      const refSecret = readCheckoutTokenSecret();
      const cpfOrders = await db
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .where(
          and(
            buildOrdersTenantWhere(tenantId),
            sql`${normalizedDocumentSql(ordersTable.clientDocument)} = ${cpf}`,
          ),
        );
      const match = cpfOrders.find((row) => supportOrderRefMatches(refSecret, orderRef, { tenantId, orderId: row.id, cpf }));
      if (!match) {
        res.status(404).json({ error: "NOT_FOUND", message: "Pedido nao encontrado para este CPF." });
        return;
      }
      orderId = match.id;
    }

    const problemType = parseInsuranceProblem(req.body?.problemType) || "missing_items";
    const insuranceChoice = parseInsuranceClaimChoice(req.body?.insuranceChoice);

    const orderRows = await db
      .select()
      .from(ordersTable)
      .where(
        and(
          buildOrdersTenantWhere(tenantId),
          eq(ordersTable.id, orderId),
          sql`${normalizedDocumentSql(ordersTable.clientDocument)} = ${cpf}`,
        ),
      )
      .limit(1);

    const order = orderRows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido nao encontrado para este CPF." });
      return;
    }

    const claimOrder = order.parentOrderId
      ? (await db.select().from(ordersTable).where(and(buildOrdersTenantWhere(tenantId), eq(ordersTable.id, order.parentOrderId))).limit(1))[0] || order
      : order;
    const isChildOrder = Boolean(claimOrder.parentOrderId);
    const plan = orderInsurancePlan(claimOrder);
    const claimStatus = parseInsuranceClaimStatus(claimOrder.insuranceClaimStatus);
    const reshipCount = Number(claimOrder.insuranceReshipCount || 0);

    if (problemType !== "missing_items") {
      if (plan === "reduced" && insuranceChoice === "choose_refund") {
        res.status(400).json({ error: "REDUCED_NO_REFUND", message: "Plano reduzido não devolve o produto. Só 1 reenvio." });
        return;
      }
      const opened = evaluateOpenInsuranceClaim({
        plan,
        problem: problemType,
        claimStatus,
        reshipCount,
        isChildOrder,
      });
      if (!opened.ok) {
        res.status(400).json({ error: opened.error, message: opened.message });
        return;
      }
      if (opened.nextStatus === "first_lost" && claimStatus === "none") {
        await db.update(ordersTable).set({
          insuranceClaimStatus: "first_lost",
          updatedAt: new Date(),
        }).where(eq(ordersTable.id, claimOrder.id));
      }
    }

    const id = crypto.randomBytes(8).toString("hex");
    await db.insert(supportTicketsTable).values({
      id,
      tenantId,
      orderId: claimOrder.id,
      clientDocument: cpf,
      clientName: order.clientName,
      trackingCode,
      description,
      imageUrl: imageData,
      addressChangeJson: addressChange ? JSON.stringify(addressChange) : null,
      problemType,
      insuranceChoice: insuranceChoice,
      status: "open",
      resolutionReason: null,
      orderTotal: String(order.total),
      orderCreatedAt: order.createdAt,
      updatedAt: new Date(),
    });

    broadcastNotification({
      type: "support_ticket_created",
      data: { id, orderId: order.id, clientName: order.clientName, tenantId },
    });

    res.status(201).json({ ok: true, ticketId: id });
  } catch (err) {
    console.error("Support ticket create error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao abrir chamado de suporte." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/support-tickets
// ---------------------------------------------------------------------------
router.get("/admin/support-tickets", requireAdminAuth, async (req, res) => {
  try {
    const scope = getSupportAdminScope(req, res);
    if (!scope) return;

    const status = String(req.query?.status ?? "all");
    const whereClause = status === "all" ? undefined : eq(supportTicketsTable.status, status);

    if (!scope.hasGlobalAccess) {
      const scopedOrders = await db
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .where(and(buildOrdersTenantWhere(scope.tenantId), eq(ordersTable.sellerCode, scope.sellerCode!)));

      const scopedOrderIds = scopedOrders.map((row) => row.id).filter(Boolean);
      if (scopedOrderIds.length === 0) {
        res.json({ tickets: [] });
        return;
      }

      const rows = await db
        .select()
        .from(supportTicketsTable)
        .where(whereClause ? and(buildSupportTicketsTenantWhere(scope.tenantId), whereClause, inArray(supportTicketsTable.orderId, scopedOrderIds)) : and(buildSupportTicketsTenantWhere(scope.tenantId), inArray(supportTicketsTable.orderId, scopedOrderIds)))
        .orderBy(desc(supportTicketsTable.createdAt));

      const ticketOrderIds = Array.from(new Set(rows.map((row) => row.orderId).filter(Boolean)));
      const orderRows = ticketOrderIds.length > 0
        ? await db
            .select({
              id: ordersTable.id,
              products: ordersTable.products,
              includeInsurance: ordersTable.includeInsurance,
              insurancePlan: ordersTable.insurancePlan,
            })
            .from(ordersTable)
            .where(and(buildOrdersTenantWhere(scope.tenantId), inArray(ordersTable.id, ticketOrderIds)))
        : [];
      const productsByOrderId = new Map(orderRows.map((row) => [row.id, parseAdminOrderProducts(row.products)]));
      const insuranceByOrderId = new Map(orderRows.map((row) => [row.id, {
        includeInsurance: Boolean(row.includeInsurance),
        insurancePlan: row.insurancePlan || null,
      }]));

      const tickets = rows.map((row) => {
        let addressChange: AddressChangePayload | null = null;
        if (row.addressChangeJson) {
          try {
            const parsed = JSON.parse(row.addressChangeJson);
            addressChange = normalizeAddressChange(parsed);
          } catch {
            addressChange = null;
          }
        }

        return {
          id: row.id,
          orderId: row.orderId,
          clientDocument: row.clientDocument,
          clientName: row.clientName,
          trackingCode: row.trackingCode,
          description: row.description,
          imageUrl: row.imageUrl,
          problemType: row.problemType || null,
          insuranceChoice: row.insuranceChoice || null,
          addressChange,
          status: row.status,
          resolutionReason: row.resolutionReason,
          orderTotal: row.orderTotal == null ? null : Number(row.orderTotal),
          orderProducts: productsByOrderId.get(row.orderId) || [],
          includeInsurance: insuranceByOrderId.get(row.orderId)?.includeInsurance ?? false,
          insurancePlan: insuranceByOrderId.get(row.orderId)?.insurancePlan ?? null,
          orderCreatedAt: row.orderCreatedAt?.toISOString() ?? null,
          resolvedAt: row.resolvedAt?.toISOString() ?? null,
          createdAt: row.createdAt?.toISOString() ?? new Date().toISOString(),
          updatedAt: row.updatedAt?.toISOString() ?? new Date().toISOString(),
        };
      });

      res.json({ tickets });
      return;
    }

    const rows = await db
      .select()
      .from(supportTicketsTable)
      .where(whereClause ? and(buildSupportTicketsTenantWhere(scope.tenantId), whereClause) : buildSupportTicketsTenantWhere(scope.tenantId))
      .orderBy(desc(supportTicketsTable.createdAt));

    const ticketOrderIds = Array.from(new Set(rows.map((row) => row.orderId).filter(Boolean)));
    const orderRows = ticketOrderIds.length > 0
      ? await db
          .select({
            id: ordersTable.id,
            products: ordersTable.products,
            includeInsurance: ordersTable.includeInsurance,
            insurancePlan: ordersTable.insurancePlan,
          })
          .from(ordersTable)
          .where(and(buildOrdersTenantWhere(scope.tenantId), inArray(ordersTable.id, ticketOrderIds)))
      : [];
    const productsByOrderId = new Map(orderRows.map((row) => [row.id, parseAdminOrderProducts(row.products)]));
    const insuranceByOrderId = new Map(orderRows.map((row) => [row.id, {
      includeInsurance: Boolean(row.includeInsurance),
      insurancePlan: row.insurancePlan || null,
    }]));

    const tickets = rows.map((row) => {
      let addressChange: AddressChangePayload | null = null;
      if (row.addressChangeJson) {
        try {
          const parsed = JSON.parse(row.addressChangeJson);
          addressChange = normalizeAddressChange(parsed);
        } catch {
          addressChange = null;
        }
      }

      return {
        id: row.id,
        orderId: row.orderId,
        clientDocument: row.clientDocument,
        clientName: row.clientName,
        trackingCode: row.trackingCode,
        description: row.description,
        imageUrl: row.imageUrl,
        problemType: row.problemType || null,
        insuranceChoice: row.insuranceChoice || null,
        addressChange,
        status: row.status,
        resolutionReason: row.resolutionReason,
        orderTotal: row.orderTotal == null ? null : Number(row.orderTotal),
        orderProducts: productsByOrderId.get(row.orderId) || [],
        includeInsurance: insuranceByOrderId.get(row.orderId)?.includeInsurance ?? false,
        insurancePlan: insuranceByOrderId.get(row.orderId)?.insurancePlan ?? null,
        orderCreatedAt: row.orderCreatedAt?.toISOString() ?? null,
        resolvedAt: row.resolvedAt?.toISOString() ?? null,
        createdAt: row.createdAt?.toISOString() ?? new Date().toISOString(),
        updatedAt: row.updatedAt?.toISOString() ?? new Date().toISOString(),
      };
    });

    res.json({ tickets });
  } catch (err) {
    console.error("Support tickets list error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar chamados." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/support-tickets/:id/reenviar
// ---------------------------------------------------------------------------
router.post("/admin/support-tickets/:id/reenviar", requireAdminAuth, async (req, res) => {
  try {
    const scope = getSupportAdminScope(req, res);
    if (!scope) return;

    const id = String(req.params.id ?? "").trim();
    if (!id) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Chamado invalido." });
      return;
    }

    const ticketRows = await db
      .select()
      .from(supportTicketsTable)
      .where(and(buildSupportTicketsTenantWhere(scope.tenantId), eq(supportTicketsTable.id, id)))
      .limit(1);

    const ticket = ticketRows[0];
    if (!ticket) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }
    if (!(await ticketBelongsToScope(ticket.orderId, scope))) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }

    const parsedAddress = parseAddressChangeJson(ticket.addressChangeJson);
    const canApplyAddress = parsedAddress ? await isLatestTicketForOrder(ticket.orderId, ticket.id) : false;

    const orderRows = await db
      .select()
      .from(ordersTable)
      .where(scope.hasGlobalAccess
        ? and(buildOrdersTenantWhere(scope.tenantId), eq(ordersTable.id, ticket.orderId))
        : and(buildOrdersTenantWhere(scope.tenantId), eq(ordersTable.id, ticket.orderId), eq(ordersTable.sellerCode, scope.sellerCode!)))
      .limit(1);

    const order = orderRows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido do chamado nao encontrado." });
      return;
    }

    const problemType = parseInsuranceProblem(ticket.problemType);
    const plan = orderInsurancePlan(order);
    const forceRaw = (req.body as { force?: unknown } | undefined)?.force;
    const forceReship = forceRaw === true || forceRaw === "true" || forceRaw === 1 || forceRaw === "1";
    const reshipGate = evaluateCanReship(plan, problemType);
    if (!reshipGate.ok && !forceReship) {
      res.status(400).json({ error: reshipGate.error, message: reshipGate.message });
      return;
    }
    if (!forceReship && (problemType === "extravio" || problemType === "apreensao")) {
      const choice = parseInsuranceClaimChoice(req.body?.insuranceChoice) || parseInsuranceClaimChoice(ticket.insuranceChoice) || "choose_reship";
      const resolved = evaluateResolveInsuranceClaim({
        plan,
        problem: problemType,
        choice,
        claimStatus: parseInsuranceClaimStatus(order.insuranceClaimStatus),
        reshipCount: Number(order.insuranceReshipCount || 0),
        isChildOrder: Boolean(order.parentOrderId),
      });
      if (!resolved.ok) {
        res.status(400).json({ error: resolved.error, message: resolved.message });
        return;
      }
      if (resolved.action === "refund") {
        res.status(400).json({ error: "USE_REFUND_ENDPOINT", message: "Use o estorno do seguro para devolver o subtotal." });
        return;
      }
    }

    const originalProducts = parseAdminOrderProducts(order.products);
    const overrideProductsRaw = Array.isArray((req.body as { products?: unknown[] } | undefined)?.products)
      ? ((req.body as { products?: unknown[] }).products || [])
      : [];

    const overrideProducts = overrideProductsRaw
      .map((item) => {
        const row = item as Record<string, unknown>;
        return {
          id: String(row.id || "").trim(),
          name: String(row.name || "").trim(),
          quantity: Number(row.quantity || 0),
        };
      })
      .filter((item) => item.id && item.quantity > 0);

    const productIds = Array.from(new Set((overrideProducts.length > 0 ? overrideProducts : originalProducts).map((item) => item.id).filter(Boolean)));
    const catalogProducts = productIds.length > 0
      ? await db
        .select({
          id: productsTable.id,
          name: productsTable.name,
          price: productsTable.price,
          costPrice: productsTable.costPrice,
          image: productsTable.image,
        })
        .from(productsTable)
        .where(and(buildProductsTenantWhere(scope.tenantId), inArray(productsTable.id, productIds)))
      : [];

    const byCatalogId = new Map(catalogProducts.map((item) => [item.id, item]));
    const byOriginalId = new Map(originalProducts.map((item) => [item.id, item]));
    const selectedProducts = (overrideProducts.length > 0 ? overrideProducts : originalProducts)
      .map((item) => {
        const base = byOriginalId.get(item.id);
        const catalog = byCatalogId.get(item.id);
        const resolvedPrice = Number(base?.price ?? catalog?.price ?? 0) || 0;
        const resolvedCostPrice = base?.costPrice != null
          ? base.costPrice
          : (catalog?.costPrice != null ? Number(catalog.costPrice) : undefined);
        const resolvedImage = base?.image ?? (catalog?.image == null ? null : String(catalog.image || "").trim() || null);
        return {
          id: item.id,
          name: item.name || base?.name || catalog?.name || "Produto",
          quantity: Number(item.quantity) || 0,
          price: resolvedPrice,
          costPrice: resolvedCostPrice,
          image: resolvedImage,
        };
      })
      .filter((item) => item.id && item.quantity > 0);

    if (selectedProducts.length === 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe ao menos um produto para o reenvio." });
      return;
    }

    let saleSubtotal = 0;
    for (const item of selectedProducts) {
      const qty = Number(item.quantity || 0);
      const unitPrice = Number(item.price || 0);
      saleSubtotal += qty * unitPrice;
    }
    saleSubtotal = Math.round(saleSubtotal * 100) / 100;
    const saleSubtotalStr = saleSubtotal.toFixed(2);

    const childOrderId = crypto.randomBytes(8).toString("hex");
    let childOrderNumber = 0;

    await db.transaction(async (tx) => {
      childOrderNumber = await reserveNextOrderNumber(tx, scope.tenantId);

      await tx.insert(ordersTable).values({
        id: childOrderId,
        orderNumber: childOrderNumber,
        tenantId: scope.tenantId,
        userId: order.userId,
        guestAccessToken: null,
        affiliateUserId: null,
        affiliateCode: null,
        clientName: order.clientName,
        clientEmail: order.clientEmail,
        clientPhone: order.clientPhone,
        clientDocument: order.clientDocument,
        purchaseIp: order.purchaseIp,
        addressCep: (parsedAddress && canApplyAddress) ? parsedAddress.cep : order.addressCep,
        addressStreet: (parsedAddress && canApplyAddress) ? parsedAddress.street : order.addressStreet,
        addressNumber: (parsedAddress && canApplyAddress) ? parsedAddress.number : order.addressNumber,
        addressComplement: (parsedAddress && canApplyAddress) ? (parsedAddress.complement || null) : order.addressComplement,
        addressNeighborhood: (parsedAddress && canApplyAddress) ? parsedAddress.neighborhood : order.addressNeighborhood,
        addressCity: (parsedAddress && canApplyAddress) ? parsedAddress.city : order.addressCity,
        addressState: (parsedAddress && canApplyAddress) ? parsedAddress.state : order.addressState,
        products: selectedProducts,
        shippingType: "Reenvio",
        parentOrderId: order.id,
        includeInsurance: false,
        insurancePlan: null,
        insuranceKeepAmount: "0.00",
        insuranceCashbackAmount: "0.00",
        insuranceClaimStatus: "none",
        insuranceReshipCount: 0,
        insuranceCashbackGranted: false,
        subtotal: saleSubtotalStr,
        shippingCost: "0.00",
        insuranceAmount: "0.00",
        total: saleSubtotalStr,
        reshipmentCoveredAmount: saleSubtotalStr,
        status: "awaiting_payment",
        paymentMethod: "whatsapp_pix",
        sellerCode: order.sellerCode,
        sellerCommissionRateSnapshot: "0",
        couponCode: null,
        discountAmount: null,
        affiliateCreditUsed: null,
        observation: `REENVIO DO PEDIDO ${order.id} · TICKET ${ticket.id}`,
        cardInstallments: null,
        cardInstallmentsActual: null,
        cardInstallmentValue: null,
        cardTotalActual: null,
        paidAmount: "0.00",
        transactionId: null,
        pixCode: null,
        pixBase64: null,
        enviado: false,
        trackingCode: null,
        trackingLabelUrl: null,
        trackingLabelText: null,
        trackingDetectedName: null,
        trackingDetectedAddress: null,
      });

      try {
        await tx.execute(sql`UPDATE orders SET is_prioridade = 1, updated_at = NOW() WHERE id = ${childOrderId}`);
      } catch {
        // Some environments may not have is_prioridade yet; reenvio order still gets created.
      }
    });

    const reshipProblem = parseInsuranceProblem(ticket.problemType);
    if (reshipGate.ok && (reshipProblem === "extravio" || reshipProblem === "apreensao")) {
      await db.update(ordersTable).set({
        insuranceClaimStatus: "reship_sent",
        insuranceReshipCount: Number(order.insuranceReshipCount || 0) + 1,
        updatedAt: new Date(),
      }).where(eq(ordersTable.id, order.id));
    }

    const actor = actorFromAdminRequest(req);
    await addOrderEvent({
      orderId: childOrderId,
      tenantId: scope.tenantId,
      action: "created",
      ...actor,
      payload: { paymentMethod: "whatsapp_pix", parentOrderId: order.id, source: "support_reshipment", forced: forceReship },
    });
    await addOrderEvent({
      orderId: order.id,
      tenantId: scope.tenantId,
      action: "reshipment",
      ...actor,
      payload: { childOrderId, ticketId: id, forced: forceReship },
    });

    const reshipment = await createOrRefreshReshipment({
      tenantId: scope.tenantId,
      orderId: childOrderId,
      supportTicketId: ticket.id,
      productsRaw: selectedProducts,
      resolvedReason: "reenvio_autorizado",
    });

    await db
      .update(supportTicketsTable)
      .set({
        status: "resolved",
        resolutionReason: "reenvio_autorizado",
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(buildSupportTicketsTenantWhere(scope.tenantId), eq(supportTicketsTable.id, id)));

    broadcastNotification({
      type: "support_ticket_reshipment_authorized",
      data: {
        ticketId: id,
        orderId: childOrderId,
        originalOrderId: order.id,
        reshipmentId: reshipment.id,
        reshipmentStatus: reshipment.status,
        tenantId: scope.tenantId,
      },
    });

    res.json({
      ok: true,
      ticketId: id,
      orderId: childOrderId,
      originalOrderId: order.id,
      orderNumber: childOrderNumber,
      addressApplied: Boolean(parsedAddress && canApplyAddress),
      reshipment,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro ao criar reenvio.";
    console.error("Support reenviar error:", err);
    res.status(400).json({ error: "INTERNAL_ERROR", message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/support-tickets/:id/insurance-refund
// ---------------------------------------------------------------------------
router.post("/admin/support-tickets/:id/insurance-refund", requireAdminAuth, async (req, res) => {
  try {
    const scope = getSupportAdminScope(req, res);
    if (!scope) return;

    const id = String(req.params.id ?? "").trim();
    if (!id) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Chamado invalido." });
      return;
    }

    const ticketRows = await db
      .select()
      .from(supportTicketsTable)
      .where(and(buildSupportTicketsTenantWhere(scope.tenantId), eq(supportTicketsTable.id, id)))
      .limit(1);
    const ticket = ticketRows[0];
    if (!ticket) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }
    if (!(await ticketBelongsToScope(ticket.orderId, scope))) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }

    const problemType = parseInsuranceProblem(ticket.problemType);
    if (problemType !== "extravio" && problemType !== "apreensao") {
      res.status(400).json({ error: "NOT_INSURANCE", message: "Este chamado não é de seguro." });
      return;
    }

    const orderRows = await db
      .select()
      .from(ordersTable)
      .where(and(buildOrdersTenantWhere(scope.tenantId), eq(ordersTable.id, ticket.orderId)))
      .limit(1);
    const order = orderRows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido do chamado nao encontrado." });
      return;
    }

    const resolved = evaluateResolveInsuranceClaim({
      plan: orderInsurancePlan(order),
      problem: problemType,
      choice: "choose_refund",
      claimStatus: parseInsuranceClaimStatus(order.insuranceClaimStatus),
      reshipCount: Number(order.insuranceReshipCount || 0),
      isChildOrder: Boolean(order.parentOrderId),
    });
    if (!resolved.ok) {
      res.status(400).json({ error: resolved.error, message: resolved.message });
      return;
    }

    const credited = await creditProductRefund({
      tenantId: scope.tenantId,
      userId: order.userId,
      orderId: order.id,
      subtotal: Number(order.subtotal || 0),
    });

    await db.update(ordersTable).set({
      insuranceClaimStatus: "refund_product",
      updatedAt: new Date(),
    }).where(eq(ordersTable.id, order.id));

    await db.update(supportTicketsTable).set({
      status: "resolved",
      resolutionReason: "insurance_refund_product",
      resolvedAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(supportTicketsTable.id, id));

    res.json({
      ok: true,
      credited,
      creditedToWallet: credited > 0,
      subtotal: Number(order.subtotal || 0),
    });
  } catch (err) {
    console.error("Insurance refund error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao estornar o subtotal." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/support-tickets/:id/status
// ---------------------------------------------------------------------------
router.patch("/admin/support-tickets/:id/status", requireAdminAuth, async (req, res) => {
  try {
    const scope = getSupportAdminScope(req, res);
    if (!scope) return;

    const id = String(req.params.id ?? "").trim();
    const status = String(req.body?.status ?? "").trim();
    if (!id || !["open", "resolved"].includes(status)) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Status invalido." });
      return;
    }

    const ticketRows = await db
      .select({
        id: supportTicketsTable.id,
        orderId: supportTicketsTable.orderId,
        addressChangeJson: supportTicketsTable.addressChangeJson,
        problemType: supportTicketsTable.problemType,
      })
      .from(supportTicketsTable)
      .where(and(buildSupportTicketsTenantWhere(scope.tenantId), eq(supportTicketsTable.id, id)))
      .limit(1);

    const ticket = ticketRows[0];
    if (!ticket) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }
    if (!(await ticketBelongsToScope(ticket.orderId, scope))) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }

    let resolutionReason: string | null = status === "resolved" ? "resolvido_manual" : null;
    let reshipment: { id: string; status: string; missingProducts: string[] } | null = null;
    let addressApplied = false;

    if (status === "resolved" && ticket.addressChangeJson) {
      const parsedAddress = parseAddressChangeJson(ticket.addressChangeJson);
      const canApplyAddress = parsedAddress ? await isLatestTicketForOrder(ticket.orderId, ticket.id) : false;

      if (parsedAddress) {
        if (canApplyAddress) {
          await applyAddressChangeToOrder({
            orderId: ticket.orderId,
            addressChange: parsedAddress,
            scope,
          });
          addressApplied = true;
        }

        const orderRows = await db
          .select({
            id: ordersTable.id,
            products: ordersTable.products,
            includeInsurance: ordersTable.includeInsurance,
            insurancePlan: ordersTable.insurancePlan,
          })
          .from(ordersTable)
          .where(scope.hasGlobalAccess
            ? and(buildOrdersTenantWhere(scope.tenantId), eq(ordersTable.id, ticket.orderId))
            : and(buildOrdersTenantWhere(scope.tenantId), eq(ordersTable.id, ticket.orderId), eq(ordersTable.sellerCode, scope.sellerCode!)))
          .limit(1);

        const order = orderRows[0];
        const reshipGate = order
          ? evaluateCanReship(orderInsurancePlan(order), parseInsuranceProblem(ticket.problemType))
          : { ok: false as const };
        if (order && reshipGate.ok) {
          reshipment = await createOrRefreshReshipment({
            tenantId: scope.tenantId,
            orderId: order.id,
            supportTicketId: ticket.id,
            productsRaw: order.products,
            resolvedReason: "reenvio_autorizado",
          });
          resolutionReason = "reenvio_autorizado";
        }
      }
    }

    await db.update(supportTicketsTable)
      .set({
        status,
        resolutionReason,
        resolvedAt: status === "resolved" ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(and(buildSupportTicketsTenantWhere(scope.tenantId), eq(supportTicketsTable.id, id)));

    if (reshipment) {
      broadcastNotification({
        type: "support_ticket_reshipment_authorized",
        data: {
          ticketId: id,
          orderId: ticket.orderId,
          reshipmentId: reshipment.id,
          reshipmentStatus: reshipment.status,
          tenantId: scope.tenantId,
        },
      });
    }

    res.json({ ok: true, id, status, resolutionReason, reshipment, addressApplied });
  } catch (err) {
    console.error("Support ticket status update error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar chamado." });
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/admin/support-tickets/:id
// ---------------------------------------------------------------------------
router.delete("/admin/support-tickets/:id", requireAdminAuth, async (req, res) => {
  try {
    const scope = getSupportAdminScope(req, res);
    if (!scope) return;

    const id = String(req.params.id ?? "").trim();
    if (!id) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Chamado invalido." });
      return;
    }

    const rows = await db
      .select({ id: supportTicketsTable.id, orderId: supportTicketsTable.orderId })
      .from(supportTicketsTable)
      .where(and(buildSupportTicketsTenantWhere(scope.tenantId), eq(supportTicketsTable.id, id)))
      .limit(1);

    if (!rows[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }
    if (!(await ticketBelongsToScope(rows[0].orderId, scope))) {
      res.status(404).json({ error: "NOT_FOUND", message: "Chamado nao encontrado." });
      return;
    }

    await db.delete(supportTicketsTable).where(and(buildSupportTicketsTenantWhere(scope.tenantId), eq(supportTicketsTable.id, id)));

    res.json({ ok: true, id });
  } catch (err) {
    console.error("Support ticket delete error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao excluir chamado." });
  }
});

export default router;
