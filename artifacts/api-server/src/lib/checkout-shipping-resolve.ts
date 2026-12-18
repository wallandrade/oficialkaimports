import { db, shippingOptionsTable } from "@workspace/db";
import { and, eq, isNull, or } from "drizzle-orm";
import { lookupMotoboyCoverage } from "./motoboy-coverage-lookup";
import { pickShippingPriceSource, type StoreShippingOption } from "./checkout-shipping-price";

const DEFAULT_TENANT_ID = "tenant_loja1";

function shippingTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(
      eq(shippingOptionsTable.tenantId, tenantId),
      isNull(shippingOptionsTable.tenantId),
      eq(shippingOptionsTable.tenantId, ""),
    );
  }
  return eq(shippingOptionsTable.tenantId, tenantId);
}

async function loadActiveShippingOptions(tenantId: string): Promise<StoreShippingOption[]> {
  const rows = await db
    .select({ id: shippingOptionsTable.id, name: shippingOptionsTable.name, price: shippingOptionsTable.price })
    .from(shippingOptionsTable)
    .where(and(shippingTenantWhere(tenantId), eq(shippingOptionsTable.isActive, true)));
  return rows.map((row) => ({ id: row.id, name: row.name, price: Math.max(0, Number(row.price) || 0) }));
}

export type CheckoutShippingAddress = {
  cep?: unknown;
  street?: unknown;
  number?: unknown;
  neighborhood?: unknown;
  city?: unknown;
  state?: unknown;
} | null | undefined;

export type ResolvedCheckoutShipping =
  | { ok: true; baseCost: number; motoboyAreaId: string | null }
  | { ok: false; reason: "SHIPPING_CHANGED" | "MOTOBOY_NOT_AVAILABLE" };

/**
 * Calcula no servidor o preço base do frete escolhido (antes do frete grátis).
 * Opções normais vêm da tabela de fretes ativos; motoboy vem da cobertura do endereço do pedido.
 */
export async function resolveCheckoutShippingBaseCost(input: {
  tenantId: string;
  shippingOptionId?: unknown;
  shippingType?: unknown;
  clientShippingCost?: unknown;
  address: CheckoutShippingAddress;
}): Promise<ResolvedCheckoutShipping> {
  const options = await loadActiveShippingOptions(input.tenantId);
  const source = pickShippingPriceSource({
    options,
    shippingOptionId: input.shippingOptionId,
    shippingType: input.shippingType,
    clientShippingCost: input.clientShippingCost,
  });

  if (source.kind === "option") return { ok: true, baseCost: source.option.price, motoboyAreaId: null };
  if (source.kind === "none") return { ok: true, baseCost: 0, motoboyAreaId: null };
  if (source.kind === "unknown") return { ok: false, reason: "SHIPPING_CHANGED" };

  const text = (value: unknown) => String(value ?? "").trim();
  const coverage = await lookupMotoboyCoverage({
    tenantId: input.tenantId,
    cep: text(input.address?.cep),
    rua: text(input.address?.street),
    numero: text(input.address?.number),
    bairro: text(input.address?.neighborhood),
    cidade: text(input.address?.city),
    uf: text(input.address?.state),
  });
  if (!coverage.match) return { ok: false, reason: "MOTOBOY_NOT_AVAILABLE" };
  return {
    ok: true,
    baseCost: Math.max(0, Number(coverage.match.price) || 0),
    motoboyAreaId: coverage.match.id,
  };
}
