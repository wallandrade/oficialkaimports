// Prova social pública: só compras que aconteceram. Sem banco, para testar no CI.

export type SocialProofEntry = { firstName: string; city: string; productName: string; source: "real" };

type OrderLike = {
  status?: string | null;
  clientName?: string | null;
  addressCity?: string | null;
  products?: unknown;
};

/** Monta os cards a partir de pedidos pagos. Pedido sem nome, cidade ou produto fica de fora. */
export function realSocialProofEntries(orders: OrderLike[]): SocialProofEntry[] {
  const entries: SocialProofEntry[] = [];
  for (const order of orders) {
    if (String(order.status || "").trim().toLowerCase() !== "paid") continue;
    const firstName = String(order.clientName || "").trim().split(/\s+/)[0] || "";
    const city = String(order.addressCity || "").trim();
    if (!firstName || !city) continue;
    const products = Array.isArray(order.products) ? (order.products as Array<{ name?: unknown }>) : [];
    for (const item of products) {
      const productName = typeof item?.name === "string" ? item.name.trim() : "";
      if (!productName) continue;
      entries.push({ firstName, city, productName, source: "real" });
    }
  }
  return entries;
}
