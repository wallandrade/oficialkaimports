import { and, eq, isNull, or } from "drizzle-orm";
import { Router, type IRouter } from "express";
import { db, ordersTable } from "@workspace/db";
import {
  getLabelStockSyncToken,
  labelStockAuthStatus,
  readLabelStockCredential,
} from "../lib/label-stock-feed";
import {
  parseProofOrderNumberParam,
  proofOrderLookupResponse,
} from "../lib/proof-order-lookup";
import { DEFAULT_TENANT_ID } from "../lib/tenant-context";

/**
 * GET /api/integrations/proof-orders/:orderNumber — usado pela API da Yuri
 * pra conferir comprovante de pedido da Ka mandado no grupo interno.
 * Só leitura, só a loja principal. Auth: o mesmo token da fila de baixa.
 */
const router: IRouter = Router();

router.get("/integrations/proof-orders/:orderNumber", async (req, res) => {
  const auth = labelStockAuthStatus(
    readLabelStockCredential(req.get("authorization"), req.get("x-api-key")),
    getLabelStockSyncToken(),
  );
  if (auth === 503) {
    res.status(503).json({ error: "LABEL_STOCK_SYNC_DISABLED" });
    return;
  }
  if (auth === 401) {
    res.status(401).json({ error: "UNAUTHORIZED" });
    return;
  }
  const orderNumber = parseProofOrderNumberParam(req.params.orderNumber);
  if (orderNumber == null) {
    res.status(400).json({ error: "INVALID_ORDER_NUMBER" });
    return;
  }
  try {
    res.setHeader("Cache-Control", "no-store");
    const rows = await db
      .select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        status: ordersTable.status,
        total: ordersTable.total,
        clientName: ordersTable.clientName,
        createdAt: ordersTable.createdAt,
      })
      .from(ordersTable)
      .where(and(
        eq(ordersTable.orderNumber, orderNumber),
        or(eq(ordersTable.tenantId, DEFAULT_TENANT_ID), isNull(ordersTable.tenantId), eq(ordersTable.tenantId, "")),
      ))
      .limit(2);
    const result = proofOrderLookupResponse(rows);
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error("[ProofOrders] consulta", err instanceof Error ? err.message.slice(0, 160) : "falha");
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
