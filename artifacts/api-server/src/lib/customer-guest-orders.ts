import { db, ordersTable } from "@workspace/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { DEFAULT_TENANT_ID } from "./tenant-context";
import { grantInsuranceCashbackIfEligible } from "./customer-wallet";

function buildOrderTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(ordersTable.tenantId, tenantId), isNull(ordersTable.tenantId), eq(ordersTable.tenantId, ""));
  }
  return eq(ordersTable.tenantId, tenantId);
}

/**
 * Liga à conta do cliente os pedidos feitos como convidado com o mesmo e-mail.
 *
 * O CPF não é usado para ligar pedidos: ele é digitado pelo próprio cliente no
 * cadastro e no login, sem conferência, então não prova que os pedidos são dele.
 */
export async function attachGuestOrdersForCustomer(input: {
  userId: string;
  email: string;
  tenantId: string;
}): Promise<number> {
  const userId = String(input.userId || "").trim();
  const normalizedEmail = String(input.email || "").trim().toLowerCase();
  const tenantId = String(input.tenantId || "").trim() || DEFAULT_TENANT_ID;
  if (!userId || !tenantId || !normalizedEmail) return 0;

  const where = and(
    buildOrderTenantWhere(tenantId),
    isNull(ordersTable.userId),
    sql`lower(trim(${ordersTable.clientEmail})) = ${normalizedEmail}`,
  );

  const guests = await db.select().from(ordersTable).where(where);
  if (guests.length === 0) return 0;

  const ids = guests.map((row) => row.id);
  await db
    .update(ordersTable)
    .set({ userId })
    .where(inArray(ordersTable.id, ids));

  for (const order of guests) {
    try {
      await grantInsuranceCashbackIfEligible({ ...order, userId });
    } catch (err) {
      console.warn("[Customer] cashback ao grudar pedido guest falhou", order.id, err);
    }
  }

  return ids.length;
}
