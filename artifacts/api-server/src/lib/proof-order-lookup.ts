/**
 * Consulta de pedido pro grupo de comprovantes (Ka × Yuri).
 *
 * A API da Yuri recebe os comprovantes do grupo interno e, quando o
 * comprovante é de pedido da Ka, pergunta aqui pelo pedido (só a loja
 * principal, tenant_loja1). Mesmo token da fila de baixa de estoque
 * (LABEL_STOCK_SYNC_TOKEN). Só leitura: devolve o mínimo pra conferência
 * (id, número, status, total, nome do cliente, data) e nunca muda pedido.
 */

/** Número do pedido na URL: só dígitos, inteiro positivo. */
export function parseProofOrderNumberParam(raw: unknown): number | null {
  const text = String(raw ?? "").trim();
  if (!/^\d{1,10}$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export type ProofOrderRow = {
  id: string;
  orderNumber: number | null;
  status: string | null;
  total: string | number | null;
  clientName: string | null;
  createdAt: Date | string | null;
};

export type ProofOrderPayload = {
  id: string;
  orderNumber: number;
  status: string;
  total: number;
  clientName: string | null;
  createdAt: string | null;
};

export function proofOrderPayload(row: ProofOrderRow): ProofOrderPayload | null {
  const id = String(row.id || "").trim();
  const orderNumber = Number(row.orderNumber);
  const total = Number(row.total);
  if (!id || row.orderNumber == null || !Number.isSafeInteger(orderNumber) || orderNumber <= 0 || !Number.isFinite(total)) return null;
  let createdAt: string | null = null;
  if (row.createdAt) {
    const date = row.createdAt instanceof Date ? row.createdAt : new Date(String(row.createdAt));
    createdAt = Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const clientName = String(row.clientName ?? "").trim();
  return {
    id,
    orderNumber,
    status: String(row.status || ""),
    total,
    clientName: clientName || null,
    createdAt,
  };
}

export type ProofOrderLookupResult =
  | { status: 200; body: { order: ProofOrderPayload } }
  | { status: 404; body: { error: "NOT_FOUND" } }
  | { status: 409; body: { error: "AMBIGUOUS_ORDER_NUMBER" } };

/** Decide a resposta a partir das linhas achadas (até 2). */
export function proofOrderLookupResponse(rows: ProofOrderRow[]): ProofOrderLookupResult {
  if (rows.length > 1) return { status: 409, body: { error: "AMBIGUOUS_ORDER_NUMBER" } };
  const payload = rows[0] ? proofOrderPayload(rows[0]) : null;
  if (!payload) return { status: 404, body: { error: "NOT_FOUND" } };
  return { status: 200, body: { order: payload } };
}
