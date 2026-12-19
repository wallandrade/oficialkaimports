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
  type KaInventoryExitPool,
  type YuryInventoryPool,
} from "./yury-inventory";

export const LABEL_STOCK_RESULTS = ["baixou_estoque", "saiu_sem_abater"] as const;
export type LabelStockResult = (typeof LABEL_STOCK_RESULTS)[number];

export type LabelStockProduct = {
  productId: string | null;
  name: string;
  quantity: number;
};

/** Estoque da Yuri que a baixa abate. "loja" = Fóz Guaçu. */
export type LabelStockWarehouse = KaInventoryExitPool;
/** Aba da fila de baixa da Yuri. São Paulo abate o saldo Motoboy. */
export type LabelStockLane = LabelStockWarehouse | "sao_paulo";

export type PendingLabelStock = {
  labelId: string;
  orderNumber: number | null;
  customerName: string;
  status: string;
  code: string | null;
  /** Saldo da Yuri que a baixa abate. Yuri antiga descarta "loja". */
  warehouse: LabelStockWarehouse;
  /** Aba onde a Yuri mostra a linha. Yuri antiga ignora e usa warehouse. */
  lane: LabelStockLane;
  products: LabelStockProduct[];
};

export type LabelStockClosure = LabelStockResult | null;

export type LabelStockInspect = {
  warehouse: LabelStockWarehouse | null;
  via: WarehouseVia;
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
  /** A Yuri já abateu o estoque Fóz dela por esta linha (evento label_stock_exited). */
  yuryFozDebited?: boolean;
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

/**
 * Como a linha chegou ao estoque:
 * - "pool": estoque Motoboy, Minas ou Santa Catarina escolhido na KA (baixa direto na Yuri).
 * - "account": pedido em Fóz (ou sem estoque) etiquetado por conta São Paulo, Minas ou Santa Catarina.
 * - "foz": pedido de Fóz. A KA abate o Fóz dela; a Yuri abate o Fóz da Yuri por esta fila.
 */
export type WarehouseVia = "pool" | "account" | "foz" | null;

type ResolvedWarehouse = { warehouse: LabelStockWarehouse | null; via: WarehouseVia };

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
  // Daqui para baixo o pedido está em Fóz (escolhido ou padrão).
  const exitedPools = parseKaInventoryExitedPools(input.exitedPools);
  // Já saiu direto de um estoque da Yuri (pedido trocado de estoque depois): a regra antiga fecha.
  const yuryExit = exitedPools.find((pool): pool is YuryInventoryPool => isYuryInventoryPool(pool));
  if (yuryExit) return { warehouse: yuryExit, via: "pool" };
  // A KA já registrou saída do Fóz dela: o envio foi de Fóz.
  // Pacote de Fóz reservado = a KA já abateu o Fóz dela por esse pacote.
  const kaFozExit = exitedPools.includes("loja")
    || Boolean(input.legacyFozExit)
    || (parseKaInventoryExitPool(poolText) === "loja" && Boolean(input.reserved));
  if (kaFozExit) return { warehouse: "loja", via: "foz" };
  const byAccount = labelAccountPool(input.envioecomAccountId, input.envioecomAccountName);
  if (byAccount) return { warehouse: byAccount, via: "account" };
  return { warehouse: "loja", via: "foz" };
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

function closureOf(input: LabelStockSource, warehouse: LabelStockWarehouse | null, via: WarehouseVia): LabelStockClosure {
  if (!warehouse) return null;
  let debited: boolean;
  if (via === "foz") {
    // A baixa do Fóz da KA (inventoryExitedPools, pacote reservado) não conta: é outro saldo.
    debited = Boolean(input.yuryFozDebited);
  } else {
    debited = Boolean(input.reserved) || parseKaInventoryExitedPools(input.exitedPools).includes(warehouse);
  }
  if (debited) return "baixou_estoque";
  if (input.waived) return "saiu_sem_abater";
  return null;
}

export function inspectLabelStock(input: LabelStockSource): LabelStockInspect {
  const { warehouse, via } = resolvedWarehouse(input);
  const closure = closureOf(input, warehouse, via);
  const labeled = hasLabel(input);
  // Sem etiqueta: motoboy local ou Fóz entram quando foram marcados como enviados, como na Yuri.
  const sentWithoutLabel = Boolean(input.enviado) && (
    (warehouse === "motoboy" && via === "pool") || via === "foz"
  );
  const ready = !isCancelled(input) && (labeled || sentWithoutLabel);
  if (!warehouse || !ready || closure) {
    return { warehouse, via, closure, published: null };
  }
  const lane: LabelStockLane = warehouse === "motoboy" && labeled && !isMotoboyShipping(input.shippingType)
    ? "sao_paulo"
    : warehouse;
  const status = String(input.envioecomStatus || "").trim()
    || (labeled ? "Etiqueta emitida" : "Enviado");
  return {
    warehouse,
    via,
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

/** Evento que registra que a Yuri abateu o Fóz dela por uma linha (pedido ou pacote). */
export function yuryFozDebitedLabelId(action: unknown, payload: unknown): string | null {
  if (String(action || "") !== "label_stock_exited") return null;
  let value = payload;
  if (typeof value === "string") {
    try { value = JSON.parse(value) as unknown; } catch { return null; }
  }
  const rec = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (rec.warehouse !== "loja" || rec.result !== "baixou_estoque") return null;
  const labelId = String(rec.labelId || "").trim();
  return labelId || null;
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
