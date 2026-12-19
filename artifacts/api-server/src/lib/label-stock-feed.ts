import { timingSafeEqual } from "crypto";
import {
  hasEnvioEcomLabelReady,
  isProvisionalBarcode,
  isUsableLabelBarcode,
} from "./envioecom-status";
import {
  defaultKaInventoryExitPool,
  isYuryInventoryPool,
  normalizeYuryProductName,
  parseKaInventoryExitPool,
  parseKaInventoryExitedPools,
  type YuryInventoryPool,
} from "./yury-inventory";

export const LABEL_STOCK_RESULTS = ["baixou_estoque", "saiu_sem_abater"] as const;
export type LabelStockResult = (typeof LABEL_STOCK_RESULTS)[number];

export type LabelStockProduct = {
  productId: string | null;
  name: string;
  quantity: number;
};

/** Aba da fila de baixa da Yuri. São Paulo abate o saldo Motoboy. */
export type LabelStockLane = YuryInventoryPool | "sao_paulo";

export type PendingLabelStock = {
  labelId: string;
  orderNumber: number | null;
  customerName: string;
  status: string;
  code: string | null;
  /** Saldo da Yuri que a baixa abate. */
  warehouse: YuryInventoryPool;
  /** Aba onde a Yuri mostra a linha. Yuri antiga ignora e usa warehouse. */
  lane: LabelStockLane;
  products: LabelStockProduct[];
};

export type LabelStockClosure = LabelStockResult | null;

export type LabelStockInspect = {
  warehouse: YuryInventoryPool | null;
  closure: LabelStockClosure;
  published: PendingLabelStock | null;
};

type LabelItem = {
  productId: string | null;
  productName: string;
  quantity: number;
};

export type LabelStockSource = {
  labelId: string;
  orderNumber: number | null;
  customerName: string;
  orderStatus: string;
  pool: unknown;
  shippingType?: unknown;
  motoboyDeliveryDate?: unknown;
  motoboyDeliveryTime?: unknown;
  inventoryExitPool?: unknown;
  exitedPools?: unknown;
  reserved: boolean;
  waived: boolean;
  labelUrl?: string | null;
  envioecomStatus?: string | null;
  barcode?: string | null;
  trackingCode?: string | null;
  trackingKey?: string | null;
  manualCode?: string | null;
  /** Conta EnvioEcom que emitiu a etiqueta (id e nome). */
  envioecomAccountId?: string | null;
  envioecomAccountName?: string | null;
  /** Marcado como enviado na KA (pedido ou pacote). */
  enviado?: boolean | null;
  /** Já houve saída de Fóz por movimento antigo (sem inventoryExitedPools). */
  legacyFozExit?: boolean;
  items: LabelItem[];
  yuryProducts: Array<{ productId: string; productName: string }>;
};

export function getLabelStockSyncToken(): string {
  return String(process.env.LABEL_STOCK_SYNC_TOKEN || "").trim();
}

export function readLabelStockCredential(authorization: unknown, apiKey: unknown): string {
  const auth = String(authorization || "");
  const bearer = /^Bearer\s+(\S+)/i.exec(auth);
  if (bearer?.[1]) return bearer[1].trim();
  return String(apiKey || "").trim();
}

export function labelStockAuthStatus(presented: string, configured: string): 200 | 401 | 503 {
  if (!configured) return 503;
  if (!presented || !safeEqual(presented, configured)) return 401;
  return 200;
}

export function parseLabelStockResult(raw: unknown): LabelStockResult | null {
  const value = String(raw || "").trim();
  if (value === "baixou_estoque" || value === "saiu_sem_abater") return value;
  return null;
}

export function labelStockCode(input: {
  barcode?: string | null;
  trackingCode?: string | null;
  trackingKey?: string | null;
  manualCode?: string | null;
}): string | null {
  if (isUsableLabelBarcode(input.barcode)) return String(input.barcode).trim();
  if (isUsableLabelBarcode(input.trackingCode)) return String(input.trackingCode).trim();
  const key = String(input.trackingKey || "").trim();
  if (key && !isProvisionalBarcode(key)) return key;
  const manual = String(input.manualCode || "").trim();
  if (manual) return manual;
  return null;
}

export function publishLabelProducts(
  items: LabelItem[],
  yuryRows: Array<{ productId: string; productName: string }>,
): LabelStockProduct[] {
  const byId = new Map(yuryRows.map((row) => [row.productId, row]));
  const byName = new Map<string, { productId: string; productName: string }>();
  for (const row of yuryRows) {
    const name = normalizeYuryProductName(row.productName);
    if (name && !byName.has(name)) byName.set(name, row);
  }

  const grouped = new Map<string, LabelStockProduct>();
  for (const item of items) {
    const quantity = Math.trunc(Number(item.quantity) || 0);
    if (quantity <= 0) continue;
    const matched = (item.productId ? byId.get(item.productId) : undefined)
      || byName.get(normalizeYuryProductName(item.productName));
    const productId = matched?.productId || null;
    const name = matched?.productName || item.productName || "Produto";
    const key = productId ? `id:${productId}` : `name:${normalizeYuryProductName(name) || name}`;
    const prev = grouped.get(key);
    grouped.set(key, {
      productId,
      name: prev?.name || name,
      quantity: (prev?.quantity || 0) + quantity,
    });
  }
  return [...grouped.values()];
}

function foldText(value: unknown): string {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function isMotoboyShipping(value: unknown): boolean {
  return foldText(value).includes("motoboy");
}

/**
 * Estoque da Yuri pela conta EnvioEcom que emitiu a etiqueta.
 * Conta "São Paulo" (ou a conta do servidor) sai do saldo Motoboy, como na Yuri.
 * Conta sem nome reconhecível fica de fora: não adivinha o estoque.
 */
export function labelAccountPool(
  accountId?: string | null,
  accountName?: string | null,
): YuryInventoryPool | null {
  const name = foldText(accountName);
  if (/santa catarina/.test(name)) return "santa_catarina";
  if (/\bminas\b|\bmg\b/.test(name)) return "minas";
  if (/sao paulo|\bsp\b/.test(name)) return "motoboy";
  if (String(accountId || "").trim() === "env") return "motoboy";
  return null;
}

type ResolvedWarehouse = {
  warehouse: YuryInventoryPool | null;
  /** "account" = o pedido estava em Fóz (ou sem estoque) e a conta da etiqueta decidiu. */
  via: "pool" | "account" | null;
};

function resolvedWarehouse(input: LabelStockSource): ResolvedWarehouse {
  const poolText = String(input.pool ?? "").trim();
  if (isYuryInventoryPool(poolText)) return { warehouse: poolText, via: "pool" };
  if (!poolText) {
    const fallback = defaultKaInventoryExitPool({
      shippingType: input.shippingType,
      motoboyDeliveryDate: input.motoboyDeliveryDate,
      motoboyDeliveryTime: input.motoboyDeliveryTime,
      inventoryExitPool: input.inventoryExitPool,
    });
    if (isYuryInventoryPool(fallback)) return { warehouse: fallback, via: "pool" };
  } else if (parseKaInventoryExitPool(poolText) !== "loja") {
    return { warehouse: null, via: null };
  }
  const byAccount = labelAccountPool(input.envioecomAccountId, input.envioecomAccountName);
  if (byAccount) return { warehouse: byAccount, via: "account" };
  return { warehouse: null, via: null };
}

function isCancelled(input: LabelStockSource): boolean {
  return String(input.orderStatus || "").trim().toLowerCase() === "cancelled";
}

function hasLabel(input: LabelStockSource): boolean {
  return hasEnvioEcomLabelReady({
    envioecomLabelUrl: input.labelUrl,
    envioecomStatus: input.envioecomStatus,
  });
}

export function inspectLabelStock(input: LabelStockSource): LabelStockInspect {
  const { warehouse, via } = resolvedWarehouse(input);
  const exitedPools = parseKaInventoryExitedPools(input.exitedPools);
  // Pedido que saiu de Fóz mas foi etiquetado por outra conta: qualquer saída já registrada
  // fecha a linha, para não abater dois estoques pelo mesmo envio.
  const exited = warehouse
    ? via === "account"
      ? exitedPools.length > 0 || Boolean(input.legacyFozExit)
      : exitedPools.includes(warehouse)
    : false;
  const closure: LabelStockClosure = input.reserved || exited
    ? "baixou_estoque"
    : input.waived
      ? "saiu_sem_abater"
      : null;
  const labeled = hasLabel(input);
  // Motoboy local não tem etiqueta: entra quando foi marcado como enviado sem baixa, como na Yuri.
  const motoboySent = warehouse === "motoboy" && via === "pool" && Boolean(input.enviado);
  const ready = !isCancelled(input) && (labeled || motoboySent);
  if (!warehouse || !ready || closure) {
    return { warehouse, closure, published: null };
  }
  const lane: LabelStockLane = warehouse === "motoboy" && labeled && !isMotoboyShipping(input.shippingType)
    ? "sao_paulo"
    : warehouse;
  const status = String(input.envioecomStatus || "").trim()
    || (labeled ? "Etiqueta emitida" : "Enviado");
  return {
    warehouse,
    closure: null,
    published: {
      labelId: input.labelId,
      orderNumber: input.orderNumber,
      customerName: String(input.customerName || "").trim(),
      status,
      code: labelStockCode(input),
      warehouse,
      lane,
      products: publishLabelProducts(input.items, input.yuryProducts),
    },
  };
}

export function decideLabelStockWrite(input: {
  closure: LabelStockClosure;
  published: PendingLabelStock | null;
  result: LabelStockResult;
}):
  | { http: 404; code: "LABEL_NOT_FOUND" }
  | { http: 409; code: "RESULT_CONFLICT" }
  | { http: 200; alreadyApplied: true }
  | { http: 200; alreadyApplied: false; callsYuryExit: false } {
  if (input.closure === input.result) return { http: 200, alreadyApplied: true };
  if (input.closure) return { http: 409, code: "RESULT_CONFLICT" };
  if (!input.published) return { http: 404, code: "LABEL_NOT_FOUND" };
  return { http: 200, alreadyApplied: false, callsYuryExit: false };
}

/** Mesmo saldo de hasLegacyFozExit (order-enviado.ts), em lote: saída de Fóz antiga por movimento. */
export function legacyFozExitNet(rows: Array<{ type: unknown; reason: unknown; quantity: unknown }>): number {
  let net = 0;
  for (const row of rows) {
    const type = String(row.type || "").trim().toLowerCase();
    const reason = String(row.reason || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .toLowerCase();
    const qty = Number(row.quantity) || 0;
    const isOrderExit = type === "exit" && qty < 0 && reason.startsWith("saida por envio do pedido");
    const isOrderEstorno = type === "entry" && qty > 0 && (
      reason.startsWith("estorno de saida do pedido")
      || reason.startsWith("estorno de baixa do pedido")
    );
    if (isOrderExit || isOrderEstorno) net += qty;
  }
  return net;
}

function safeEqual(expected: string, provided: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
