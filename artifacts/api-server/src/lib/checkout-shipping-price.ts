import { isMotoboyShippingType } from "./motoboy-shipping-type";

export type StoreShippingOption = {
  id: string;
  name: string;
  price: number;
};

export type ShippingPriceSource =
  | { kind: "option"; option: StoreShippingOption }
  | { kind: "none" }
  | { kind: "motoboy" }
  | { kind: "unknown" };

const SHIPPING_COST_TOLERANCE = 0.01;

function normalizeName(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function roundMoney(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * Decide de onde vem o preço do frete escolhido no checkout.
 * O valor nunca vem do navegador: ele só serve para desempatar opções de mesmo nome.
 */
export function pickShippingPriceSource(input: {
  options: StoreShippingOption[];
  shippingOptionId?: unknown;
  shippingType?: unknown;
  clientShippingCost?: unknown;
}): ShippingPriceSource {
  const optionId = String(input.shippingOptionId ?? "").trim();
  if (optionId && !optionId.startsWith("motoboy_")) {
    const byId = input.options.find((option) => option.id === optionId);
    if (byId) return { kind: "option", option: byId };
  }

  const wantedName = normalizeName(input.shippingType);
  const byName = wantedName
    ? input.options.filter((option) => normalizeName(option.name) === wantedName)
    : [];
  if (byName.length > 0 && !optionId.startsWith("motoboy_")) {
    const clientCost = Number(input.clientShippingCost);
    const samePrice = Number.isFinite(clientCost)
      ? byName.find((option) => Math.abs(roundMoney(option.price) - roundMoney(clientCost)) < SHIPPING_COST_TOLERANCE)
      : undefined;
    return { kind: "option", option: samePrice ?? byName[0] };
  }

  if (optionId.startsWith("motoboy_") || isMotoboyShippingType(input.shippingType)) {
    return { kind: "motoboy" };
  }

  if (input.options.length === 0) return { kind: "none" };
  return { kind: "unknown" };
}

/**
 * true quando o frete que o cliente viu é o mesmo que o servidor calculou.
 * Pedidos antigos que não mandam shippingCost contam como 0.
 */
export function shippingCostMatches(clientShippingCost: unknown, serverShippingCost: number): boolean {
  const client = Math.max(0, Number(clientShippingCost) || 0);
  return Math.abs(roundMoney(client) - roundMoney(serverShippingCost)) < SHIPPING_COST_TOLERANCE;
}

export const SHIPPING_CHANGED_MESSAGE = "O valor do frete mudou. Confira o frete e tente de novo.";
export const MOTOBOY_NOT_AVAILABLE_MESSAGE = "A entrega por motoboy não está disponível para este endereço. Escolha outro frete.";
