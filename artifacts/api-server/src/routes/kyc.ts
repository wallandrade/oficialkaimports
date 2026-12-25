import { Router, type IRouter } from "express";
import { db, kycDocumentsTable, ordersTable, sellersTable } from "@workspace/db";
import { eq, and, inArray, isNull, or } from "drizzle-orm";
import crypto from "crypto";
import { requireAdminAuth, getSessionInfo, getAdminScope } from "./admin-auth";
import { DEFAULT_TENANT_ID, requirePublicTenantId } from "../lib/tenant-context";
import { cardLastFourDigits, cpfMatches, firstNameForPublic, maskCpfForPublic } from "../lib/kyc-public-view";

const router: IRouter = Router();

function normalizeSellerCode(value: unknown): string | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized || null;
}

function getKycAdminScope(req: Parameters<typeof router.get>[1] extends (req: infer R, _res: infer _S) => unknown ? R : never, res: Parameters<typeof router.get>[1] extends (_req: infer _R, res: infer S) => unknown ? S : never) {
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

async function canAccessOrderId(orderId: string, scope: { hasGlobalAccess: boolean; sellerCode: string | null; tenantId: string }) {
  if (scope.hasGlobalAccess) return true;
  const rows = await db
    .select({ id: ordersTable.id })
    .from(ordersTable)
    .where(and(eq(ordersTable.tenantId, scope.tenantId), eq(ordersTable.id, orderId), eq(ordersTable.sellerCode, scope.sellerCode!)))
    .limit(1);
  return !!rows[0];
}

function normalizeKycSignature(value: unknown): string | null {
  const signature = String(value ?? "").trim();
  if (!signature) return null;
  if (!/^data:image\/(png|jpeg|jpg);base64,[a-z0-9+/=]+$/i.test(signature)) return null;
  if (signature.length > 2_000_000) return null;
  return signature;
}

// ---------------------------------------------------------------------------
// GET /api/kyc/check-cpf/:cpf — public: check if CPF has an approved KYC
// ---------------------------------------------------------------------------
router.get("/kyc/check-cpf/:cpf", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as any, res);
    if (!tenantId) return;
    const cpf = req.params.cpf.replace(/\D/g, "");
    if (cpf.length !== 11) { res.json({ approved: false }); return; }

    const rows = await db
      .select({ id: kycDocumentsTable.id, status: kycDocumentsTable.status, approvedAt: kycDocumentsTable.approvedAt })
      .from(kycDocumentsTable)
      .where(and(eq(kycDocumentsTable.tenantId, tenantId), eq(kycDocumentsTable.clientDocument, cpf), eq(kycDocumentsTable.status, "approved")))
      .limit(1);

    res.json({ approved: rows.length > 0 });
  } catch (err) {
    console.error("[KYC] check-cpf error:", err);
    res.json({ approved: false });
  }
});

// ---------------------------------------------------------------------------
// GET /api/kyc/:orderId — public: get order info + KYC status for client form
// ---------------------------------------------------------------------------
router.get("/kyc/:orderId", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as any, res);
    if (!tenantId) return;
    let orderId = req.params.orderId;
    if (Array.isArray(orderId)) orderId = orderId[0];

    const orderRows = await db
      .select({
        id: ordersTable.id,
        clientName: ordersTable.clientName,
        clientDocument: ordersTable.clientDocument,
        clientPhone: ordersTable.clientPhone,
        addressStreet: ordersTable.addressStreet,
        addressNumber: ordersTable.addressNumber,
        addressComplement: ordersTable.addressComplement,
        addressNeighborhood: ordersTable.addressNeighborhood,
        addressCity: ordersTable.addressCity,
        addressState: ordersTable.addressState,
        addressCep: ordersTable.addressCep,
        paymentMethod: ordersTable.paymentMethod,
        sellerCode: ordersTable.sellerCode,
        orderNumber: ordersTable.orderNumber,
      })
      .from(ordersTable)
      .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId)))
      .limit(1);

    const order = orderRows[0];
    if (!order) {
      res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    // Look up seller WhatsApp
    let sellerWhatsapp: string | null = null;
    if (order.sellerCode) {
      const sellerRows = await db
        .select({ whatsapp: sellersTable.whatsapp })
        .from(sellersTable)
        .where(and(eq(sellersTable.tenantId, tenantId), eq(sellersTable.slug, order.sellerCode)))
        .limit(1);
      sellerWhatsapp = sellerRows[0]?.whatsapp?.trim() || null;
    }

    const kycRows = await db
      .select({
        id: kycDocumentsTable.id,
        status: kycDocumentsTable.status,
        submittedAt: kycDocumentsTable.submittedAt,
        hasSelfie: kycDocumentsTable.selfieUrl,
        hasRgFront: kycDocumentsTable.rgFrontUrl,
        declarationSignature: kycDocumentsTable.declarationSignature,
        declarationSignedAt: kycDocumentsTable.declarationSignedAt,
      })
      .from(kycDocumentsTable)
      .where(and(eq(kycDocumentsTable.tenantId, tenantId), eq(kycDocumentsTable.orderId, orderId)))
      .limit(1);

    const kyc = kycRows[0];

    // Sem o CPF, a página mostra só o primeiro nome e o CPF mascarado.
    // Os dados completos saem em POST /kyc/:orderId/verify, depois que o cliente confirma o CPF.
    res.json({
      order: {
        id: order.id,
        // Número do pedido do admin, para a mensagem ao vendedor (o código longo só se não houver).
        orderNumber: order.orderNumber ?? null,
        clientName: firstNameForPublic(order.clientName),
        clientDocument: maskCpfForPublic(order.clientDocument),
        address: "",
        paymentMethod: order.paymentMethod,
        sellerWhatsapp,
        verified: false,
      },
      kyc: kyc ? {
        status: kyc.status,
        submittedAt: kyc.submittedAt,
        hasSelfie: Boolean(kyc.hasSelfie),
        hasRgFront: Boolean(kyc.hasRgFront),
        declarationSigned: Boolean(kyc.declarationSignature),
        declarationSignedAt: kyc.declarationSignedAt,
      } : null,
    });
  } catch (err) {
    console.error("[KYC] GET error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar dados." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/kyc/:orderId/verify — public: confirma o CPF e devolve os dados do pedido
// ---------------------------------------------------------------------------
router.post("/kyc/:orderId/verify", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as any, res);
    if (!tenantId) return;
    const orderId = String(req.params.orderId || "").trim();
    const orderRows = await db
      .select({
        id: ordersTable.id,
        clientName: ordersTable.clientName,
        clientDocument: ordersTable.clientDocument,
        addressStreet: ordersTable.addressStreet,
        addressNumber: ordersTable.addressNumber,
        addressComplement: ordersTable.addressComplement,
        addressNeighborhood: ordersTable.addressNeighborhood,
        addressCity: ordersTable.addressCity,
        addressState: ordersTable.addressState,
        addressCep: ordersTable.addressCep,
        paymentMethod: ordersTable.paymentMethod,
        total: ordersTable.total,
        createdAt: ordersTable.createdAt,
      })
      .from(ordersTable)
      .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId)))
      .limit(1);

    const order = orderRows[0];
    if (!order || !cpfMatches(order.clientDocument, (req.body as { clientDocument?: unknown })?.clientDocument)) {
      res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Pedido não encontrado para este CPF." });
      return;
    }

    res.json({
      order: {
        id: order.id,
        clientName: order.clientName,
        clientDocument: order.clientDocument,
        address: [
          order.addressStreet && order.addressNumber ? `${order.addressStreet}, ${order.addressNumber}` : null,
          order.addressComplement || null,
          order.addressNeighborhood || null,
          order.addressCity && order.addressState ? `${order.addressCity}/${order.addressState}` : null,
          order.addressCep ? `CEP ${order.addressCep}` : null,
        ].filter(Boolean).join(", "),
        paymentMethod: order.paymentMethod,
        total: Number(order.total),
        createdAt: order.createdAt,
        verified: true,
      },
    });
  } catch (err) {
    console.error("[KYC] verify error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao confirmar o CPF." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/kyc/:orderId — public: submit KYC documents
// ---------------------------------------------------------------------------
router.post("/kyc/:orderId", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req as any, res);
    if (!tenantId) return;
    const { orderId } = req.params;
    const { selfieUrl, rgFrontUrl, declarationSignature, cardNumber, cardHolderName, declarationProduct, clientDocument } = req.body as {
      selfieUrl?: string;
      rgFrontUrl?: string;
      declarationSignature?: string;
      cardNumber?: string;
      cardHolderName?: string;
      declarationProduct?: string;
      clientDocument?: string;
    };

    const safeDeclarationSignature = normalizeKycSignature(declarationSignature);
    if (!selfieUrl || !rgFrontUrl || !safeDeclarationSignature) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Todos os documentos são obrigatórios." });
      return;
    }

    const orderRows = await db
      .select({
        id: ordersTable.id,
        clientDocument: ordersTable.clientDocument,
        clientName: ordersTable.clientName,
        clientPhone: ordersTable.clientPhone,
      })
      .from(ordersTable)
      .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId)))
      .limit(1);

    const order = orderRows[0];
    if (!order) {
      res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const cpf = order.clientDocument?.replace(/\D/g, "") ?? order.clientDocument ?? null;
    const bodyCpf = String(clientDocument ?? "").replace(/\D/g, "");
    if (!cpf || bodyCpf.length !== 11 || bodyCpf !== cpf) {
      res.status(404).json({ error: "ORDER_NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const existing = await db
      .select({ id: kycDocumentsTable.id, status: kycDocumentsTable.status })
      .from(kycDocumentsTable)
      .where(and(eq(kycDocumentsTable.tenantId, tenantId), eq(kycDocumentsTable.orderId, orderId)))
      .limit(1);

    // Block resubmission if already approved
    if (existing[0]?.status === "approved") {
      res.status(409).json({ error: "ALREADY_APPROVED", message: "Seu KYC já foi aprovado. Não é necessário enviar novamente." });
      return;
    }

    const now = new Date();

    if (existing[0]) {
      await db
        .update(kycDocumentsTable)
        .set({
          tenantId,
          selfieUrl,
          rgFrontUrl,
          declarationSignature: safeDeclarationSignature,
          declarationSignedAt: now,
          clientDocument:      cpf,
          clientName:          order.clientName,
          clientPhone:         order.clientPhone,
          cardNumber:          cardLastFourDigits(cardNumber),
          cardHolderName:      cardHolderName?.trim().toUpperCase() || null,
          declarationProduct:  declarationProduct?.trim() || null,
          status:              "submitted",
          submittedAt:         now,
          updatedAt:           now,
        })
        .where(and(eq(kycDocumentsTable.tenantId, tenantId), eq(kycDocumentsTable.orderId, orderId)));
    } else {
      await db.insert(kycDocumentsTable).values({
        id: crypto.randomBytes(8).toString("hex"),
        tenantId,
        orderId,
        selfieUrl,
        rgFrontUrl,
        declarationSignature: safeDeclarationSignature,
        declarationSignedAt:  now,
        clientDocument:       cpf,
        clientName:           order.clientName,
        clientPhone:          order.clientPhone,
        cardNumber:           cardLastFourDigits(cardNumber),
        cardHolderName:       cardHolderName?.trim().toUpperCase() || null,
        declarationProduct:   declarationProduct?.trim() || null,
        status:               "submitted",
        submittedAt:          now,
      });
    }

    res.json({ ok: true, message: "KYC enviado com sucesso!" });
  } catch (err) {
    console.error("[KYC] POST error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar documentos." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/kyc — admin: list all KYC records (with optional search filter)
// ---------------------------------------------------------------------------
router.get("/admin/kyc", requireAdminAuth, async (req, res) => {
  try {
    const scope = getKycAdminScope(req, res);
    if (!scope) return;

    if (!scope.hasGlobalAccess) {
      const scopedOrders = await db
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .where(and(eq(ordersTable.tenantId, scope.tenantId), eq(ordersTable.sellerCode, scope.sellerCode!)));

      const scopedOrderIds = scopedOrders.map((row) => row.id).filter(Boolean);
      if (scopedOrderIds.length === 0) {
        res.json({ kycs: [] });
        return;
      }

      const rows = await db
        .select({
          id: kycDocumentsTable.id,
          orderId: kycDocumentsTable.orderId,
          clientDocument: kycDocumentsTable.clientDocument,
          clientName: kycDocumentsTable.clientName,
          clientPhone: kycDocumentsTable.clientPhone,
          status: kycDocumentsTable.status,
          submittedAt: kycDocumentsTable.submittedAt,
          approvedAt: kycDocumentsTable.approvedAt,
          approvedByUsername: kycDocumentsTable.approvedByUsername,
          rejectedAt: kycDocumentsTable.rejectedAt,
          adminEdited: kycDocumentsTable.adminEdited,
          declarationSignature: kycDocumentsTable.declarationSignature,
          createdAt: kycDocumentsTable.createdAt,
        })
        .from(kycDocumentsTable)
        .where(and(eq(kycDocumentsTable.tenantId, scope.tenantId), inArray(kycDocumentsTable.orderId, scopedOrderIds)))
        .orderBy(kycDocumentsTable.createdAt);

      res.json({ kycs: rows.reverse() });
      return;
    }

    const rows = await db
      .select({
        id: kycDocumentsTable.id,
        orderId: kycDocumentsTable.orderId,
        clientDocument: kycDocumentsTable.clientDocument,
        clientName: kycDocumentsTable.clientName,
        clientPhone: kycDocumentsTable.clientPhone,
        status: kycDocumentsTable.status,
        submittedAt: kycDocumentsTable.submittedAt,
        approvedAt: kycDocumentsTable.approvedAt,
        approvedByUsername: kycDocumentsTable.approvedByUsername,
        rejectedAt: kycDocumentsTable.rejectedAt,
        adminEdited: kycDocumentsTable.adminEdited,
        declarationSignature: kycDocumentsTable.declarationSignature,
        createdAt: kycDocumentsTable.createdAt,
      })
      .from(kycDocumentsTable)
      .where(eq(kycDocumentsTable.tenantId, scope.tenantId))
      .orderBy(kycDocumentsTable.createdAt);

    res.json({ kycs: rows.reverse() });
  } catch (err) {
    console.error("[KYC] Admin list error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/kyc/:orderId — admin: full KYC document details
// ---------------------------------------------------------------------------
router.get("/admin/kyc/:orderId", requireAdminAuth, async (req, res) => {
  try {
    const scope = getKycAdminScope(req, res);
    if (!scope) return;

    let orderId = req.params.orderId;
    if (Array.isArray(orderId)) orderId = orderId[0];
    if (!(await canAccessOrderId(orderId, scope))) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }

    const rows = await db
      .select()
      .from(kycDocumentsTable)
      .where(and(eq(kycDocumentsTable.tenantId, scope.tenantId), eq(kycDocumentsTable.orderId, orderId)))
      .limit(1);

    const kyc = rows[0] ?? null;
    // Registros antigos podem ter o número inteiro: a resposta leva só os 4 últimos dígitos.
    res.json({ kyc: kyc ? { ...kyc, cardNumber: cardLastFourDigits(kyc.cardNumber) } : null });
  } catch (err) {
    console.error("[KYC] Admin GET error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/kyc/:orderId/status — admin: approve or reject KYC
// ---------------------------------------------------------------------------
router.patch("/admin/kyc/:orderId/status", requireAdminAuth, async (req, res) => {
  try {
    const scope = getKycAdminScope(req, res);
    if (!scope) return;

    let orderId = req.params.orderId;
    if (Array.isArray(orderId)) orderId = orderId[0];
    if (!(await canAccessOrderId(orderId, scope))) {
      res.status(404).json({ error: "KYC_NOT_FOUND" });
      return;
    }

    const { action } = req.body as { action: "approve" | "reject" };

    if (!["approve", "reject"].includes(action)) {
      res.status(400).json({ error: "INVALID_ACTION" });
      return;
    }

    const existing = await db
      .select({ id: kycDocumentsTable.id })
      .from(kycDocumentsTable)
      .where(and(eq(kycDocumentsTable.tenantId, scope.tenantId), eq(kycDocumentsTable.orderId, orderId)))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "KYC_NOT_FOUND" });
      return;
    }

    const session = await getSessionInfo(req);
    const now = new Date();
    await db
      .update(kycDocumentsTable)
      .set({
        status:             action === "approve" ? "approved" : "rejected",
        approvedAt:         action === "approve" ? now : null,
        approvedByUsername: action === "approve" ? (session?.username ?? null) : null,
        rejectedAt:         action === "reject"  ? now : null,
        updatedAt:          now,
      })
      .where(and(eq(kycDocumentsTable.tenantId, scope.tenantId), eq(kycDocumentsTable.orderId, orderId)));

    res.json({ ok: true, status: action === "approve" ? "approved" : "rejected" });
  } catch (err) {
    console.error("[KYC] Status PATCH error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/kyc/:orderId — admin: edit declaration fields
// ---------------------------------------------------------------------------
router.patch("/admin/kyc/:orderId", requireAdminAuth, async (req, res) => {
  try {
    const scope = getKycAdminScope(req, res);
    if (!scope) return;

    const orderId = String(Array.isArray(req.params.orderId) ? req.params.orderId[0] : req.params.orderId || "").trim();
    if (!(await canAccessOrderId(orderId, scope))) {
      res.status(404).json({ error: "KYC_NOT_FOUND" });
      return;
    }

    const { declarationProduct, declarationCompanyName, declarationCompanyCnpj, declarationPurchaseValue, declarationDate } = req.body as {
      declarationProduct?: string;
      declarationCompanyName?: string;
      declarationCompanyCnpj?: string;
      declarationPurchaseValue?: string;
      declarationDate?: string;
    };

    const kycTenantWhere = scope.tenantId === DEFAULT_TENANT_ID
      ? or(eq(kycDocumentsTable.tenantId, scope.tenantId), isNull(kycDocumentsTable.tenantId), eq(kycDocumentsTable.tenantId, ""))
      : eq(kycDocumentsTable.tenantId, scope.tenantId);

    const existing = await db
      .select({ id: kycDocumentsTable.id })
      .from(kycDocumentsTable)
      .where(and(kycTenantWhere, eq(kycDocumentsTable.orderId, orderId)))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "KYC_NOT_FOUND" });
      return;
    }

    await db
      .update(kycDocumentsTable)
      .set({
        declarationProduct:       declarationProduct       ?? null,
        declarationCompanyName:   declarationCompanyName   ?? null,
        declarationCompanyCnpj:   declarationCompanyCnpj   ?? null,
        declarationPurchaseValue: declarationPurchaseValue ?? null,
        declarationDate:          declarationDate          ?? null,
        adminEdited:    true,
        adminEditedAt:  new Date(),
        updatedAt:      new Date(),
      })
      .where(and(kycTenantWhere, eq(kycDocumentsTable.orderId, orderId)));

    res.json({ ok: true });
  } catch (err) {
    console.error("[KYC] Admin PATCH error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
