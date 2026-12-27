import { isMotoboyShippingType } from "./motoboy-shipping-type";

export function parseFreeShippingMinSubtotalSetting(raw: unknown): number | null {
  const threshold = Number(raw ?? "");
  if (!Number.isFinite(threshold) || threshold <= 0) return null;
  return threshold;
}

export function pickFreeShippingMinSubtotal(input: {
  shippingType?: unknown;
  neighborhoodId?: unknown;
  standardMin: number | null;
  motoboyMin: number | null;
  /**
   * Motoboy com Pix só da entrega ligado: o motoboy nunca sai grátis (o
   * Pix cobra a taxa), então o "Frete grátis Motoboy" não vale.
   */
  motoboyNeverFree?: boolean;
}): number | null {
  const neighborhoodId = String(input.neighborhoodId ?? "").trim();
  if (neighborhoodId === "dist" || neighborhoodId.startsWith("dist_")) return null;
  if (isMotoboyShippingType(input.shippingType)) return input.motoboyNeverFree ? null : input.motoboyMin;
  return input.standardMin;
}

export function resolveShippingCostWithFreeThreshold(input: {
  subtotal: number;
  shippingBaseCost: number;
  freeShippingMinSubtotal: number | null;
}): number {
  const subtotal = Math.max(0, Number(input.subtotal) || 0);
  const shippingBaseCost = Math.max(0, Number(input.shippingBaseCost) || 0);
  const threshold = input.freeShippingMinSubtotal;

  if (threshold != null && threshold > 0 && subtotal >= threshold) {
    return 0;
  }

  return shippingBaseCost;
}
