// Preço de item de order bump calculado no servidor.
//
// O carrinho manda o preço unitário do bump, mas esse valor não é confiável.
// Aqui o preço sai sempre da configuração do bump no banco e do preço de
// catálogo do produto ofertado. O valor enviado só serve para escolher entre
// preços legítimos quando mais de um bump ativo oferece o mesmo produto.

export type OrderBumpPricingRow = {
  id: string;
  productId: string;
  offerProductId: string | null;
  discountType: string;
  discountValue: string | number | null;
  buyQuantity: number | null;
  getQuantity: number | null;
  tiers: string | null;
  isActive: boolean;
};

export type BumpPriceDecision =
  | { ok: true; unitPrice: number; bumpId: string }
  | { ok: false; reason: "NO_ACTIVE_BUMP" | "QUANTITY_NOT_OFFERED" | "PRICE_MISMATCH"; expectedUnitPrice: number | null };

const PRICE_TOLERANCE = 0.01;

function toFiniteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseBumpTiers(raw: string | null): Array<{ qty: number; price: number }> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((tier) => ({ qty: Number(tier?.qty), price: Number(tier?.price) }))
      .filter((tier) => Number.isInteger(tier.qty) && tier.qty > 0 && Number.isFinite(tier.price) && tier.price >= 0);
  } catch {
    return [];
  }
}

/**
 * Preço unitário legítimo de um bump para a quantidade pedida, seguindo a
 * mesma conta que o checkout mostra ao cliente. Retorna null quando o bump
 * não oferece aquela quantidade.
 */
export function bumpUnitPriceForQuantity(
  bump: OrderBumpPricingRow,
  offerCatalogPrice: number,
  quantity: number,
): number | null {
  if (!Number.isInteger(quantity) || quantity <= 0) return null;
  const base = Math.max(0, offerCatalogPrice);
  const discountValue = toFiniteNumber(bump.discountValue) ?? 0;

  switch (bump.discountType) {
    case "percent": {
      const pct = Math.min(100, Math.max(0, discountValue));
      return Math.max(0, base * (1 - pct / 100));
    }
    case "fixed":
      return Math.max(0, base - Math.max(0, discountValue));
    case "buy_x_get_y": {
      const buyQty = bump.buyQuantity ?? 1;
      const getQty = bump.getQuantity ?? 2;
      if (!(buyQty > 0) || !(getQty > 0)) return null;
      return Math.max(0, (base * buyQty) / getQty);
    }
    case "quantity_tiers": {
      // O checkout sempre deixa 1 unidade no item principal e põe as
      // unidades extras do nível no bump: extras = qty do nível - 1.
      for (const tier of parseBumpTiers(bump.tiers)) {
        const extra = Math.max(1, tier.qty - 1);
        if (extra === quantity) return Math.max(0, tier.price / extra);
      }
      return null;
    }
    default:
      return base;
  }
}

/**
 * Decide o preço unitário de uma linha marcada como bump.
 *
 * - Só valem bumps ativos cujo produto ofertado é o da linha e cujo produto
 *   gatilho está no carrinho como item normal.
 * - O preço vem sempre da configuração; o valor enviado só escolhe entre
 *   preços legítimos e, se não bater com nenhum, a linha é recusada.
 */
export function resolveBumpLinePrice(input: {
  bumps: OrderBumpPricingRow[];
  offerProductId: string;
  offerCatalogPrice: number;
  quantity: number;
  sentUnitPrice: number;
  cartProductIds: ReadonlySet<string>;
}): BumpPriceDecision {
  const candidates: Array<{ bumpId: string; unitPrice: number }> = [];
  let anyActive = false;

  for (const bump of input.bumps) {
    if (!bump.isActive) continue;
    const offerId = String(bump.offerProductId || bump.productId || "").trim();
    if (offerId !== input.offerProductId) continue;
    if (!input.cartProductIds.has(String(bump.productId || "").trim())) continue;
    anyActive = true;
    const unitPrice = bumpUnitPriceForQuantity(bump, input.offerCatalogPrice, input.quantity);
    if (unitPrice == null || !Number.isFinite(unitPrice)) continue;
    candidates.push({ bumpId: bump.id, unitPrice });
  }

  if (!anyActive) return { ok: false, reason: "NO_ACTIVE_BUMP", expectedUnitPrice: null };
  if (candidates.length === 0) return { ok: false, reason: "QUANTITY_NOT_OFFERED", expectedUnitPrice: null };

  const sent = Number.isFinite(input.sentUnitPrice) ? input.sentUnitPrice : NaN;
  const match = candidates.find((candidate) => Math.abs(candidate.unitPrice - sent) <= PRICE_TOLERANCE);
  if (match) return { ok: true, unitPrice: match.unitPrice, bumpId: match.bumpId };

  const expected = candidates.reduce((max, candidate) => Math.max(max, candidate.unitPrice), 0);
  return { ok: false, reason: "PRICE_MISMATCH", expectedUnitPrice: expected };
}
