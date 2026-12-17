import { db, orderBumpsTable } from "@workspace/db";
import { and, eq, isNull, or } from "drizzle-orm";
import { DEFAULT_TENANT_ID } from "./tenant-context";
import type { OrderBumpPricingRow } from "./order-bump-pricing-core";

export { resolveBumpLinePrice } from "./order-bump-pricing-core";

function orderBumpsTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(orderBumpsTable.tenantId, tenantId), isNull(orderBumpsTable.tenantId), eq(orderBumpsTable.tenantId, ""));
  }
  return eq(orderBumpsTable.tenantId, tenantId);
}

/** Bumps ativos da loja, só com os campos que definem preço. */
export async function loadActiveOrderBumpsForPricing(tenantId: string): Promise<OrderBumpPricingRow[]> {
  const rows = await db
    .select({
      id: orderBumpsTable.id,
      productId: orderBumpsTable.productId,
      offerProductId: orderBumpsTable.offerProductId,
      discountType: orderBumpsTable.discountType,
      discountValue: orderBumpsTable.discountValue,
      buyQuantity: orderBumpsTable.buyQuantity,
      getQuantity: orderBumpsTable.getQuantity,
      tiers: orderBumpsTable.tiers,
      isActive: orderBumpsTable.isActive,
    })
    .from(orderBumpsTable)
    .where(and(orderBumpsTenantWhere(tenantId), eq(orderBumpsTable.isActive, true)));
  return rows;
}
