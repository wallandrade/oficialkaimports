/**
 * Motoboy: o Pix do checkout cobra só a entrega; o resto do pedido o cliente
 * paga quando o motoboy chega. Só a parte sem banco de dados.
 *
 * Desenho (mesma convenção da carteira e do crédito de afiliado):
 * - `total` do pedido continua sendo o valor cobrado no Pix (aqui, a taxa do
 *   motoboy, com os centavos de identificação do Pix pela chave quando ele
 *   está ligado). Assim o gateway, o Pix pela chave, o Banco MCP e a
 *   Conciliação PIX conferem o valor certo sem nenhuma mudança.
 * - `amount_due_on_delivery` guarda o saldo que o cliente paga na entrega.
 *   Vazio (null) = pedido comum. Comissão e faturamento somam os dois.
 * - Liga e desliga no admin (Fretes > Motoboy). Desligado: igual a hoje.
 * - Motoboy grátis (taxa zero) ou carrinho que não passa da taxa: igual a
 *   hoje, o Pix cobra tudo.
 */

export const MOTOBOY_PIX_DELIVERY_ONLY_KEY = "checkout_motoboy_pix_delivery_only";

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

export function parseMotoboyPixDeliveryOnly(value: string | null | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

export type MotoboyPixSplit = {
  /** Cobrado agora no Pix (a taxa do motoboy). */
  pixAmount: number;
  /** O cliente paga na entrega. */
  dueOnDelivery: number;
};

/**
 * Divide o que falta pagar (já sem carteira e crédito de afiliado) entre o
 * Pix de agora (a taxa do motoboy) e o saldo na entrega. null = não divide
 * (o Pix cobra tudo, como hoje).
 */
export function splitMotoboyPixPayment(input: {
  enabled: boolean;
  isMotoboy: boolean;
  /** Taxa do motoboy já com frete grátis aplicado. */
  shippingCost: number;
  /** O que falta pagar do pedido depois de carteira e crédito de afiliado. */
  payable: number;
}): MotoboyPixSplit | null {
  if (!input.enabled || !input.isMotoboy) return null;
  const fee = money(Number(input.shippingCost));
  const payable = money(Number(input.payable));
  if (!Number.isFinite(fee) || !Number.isFinite(payable)) return null;
  if (fee < 0.01) return null;
  if (payable <= fee + 0.009) return null;
  return { pixAmount: fee, dueOnDelivery: money(payable - fee) };
}

/** Saldo na entrega gravado no pedido (0 quando não há ou é inválido). */
export function orderDueOnDelivery(row: { amountDueOnDelivery?: unknown } | null | undefined): number {
  if (!row || row.amountDueOnDelivery == null || row.amountDueOnDelivery === "") return 0;
  const n = Number(row.amountDueOnDelivery);
  return Number.isFinite(n) && n > 0 ? money(n) : 0;
}

/** O pedido foi dividido no checkout (Pix só da entrega). */
export function isDeliveryBalanceOrder(row: { amountDueOnDelivery?: unknown } | null | undefined): boolean {
  if (!row || row.amountDueOnDelivery == null || row.amountDueOnDelivery === "") return false;
  return Number.isFinite(Number(row.amountDueOnDelivery));
}

/** Valor do pedido inteiro: o que foi cobrado no Pix mais o saldo na entrega. */
export function orderSaleValue(row: { total?: unknown; amountDueOnDelivery?: unknown }): number {
  const total = Number(row.total ?? 0);
  return money((Number.isFinite(total) ? total : 0) + orderDueOnDelivery(row));
}

/**
 * Edição no admin de um pedido dividido: o Pix já cobrado (total) não muda;
 * o que muda é o saldo na entrega. `fullPayable` é o valor novo do pedido
 * inteiro já sem carteira e crédito de afiliado.
 */
export function deliveryBalanceAfterEdit(input: { fullPayable: number; pixPortion: number }): number {
  const full = money(Math.max(0, Number(input.fullPayable) || 0));
  const pix = money(Math.max(0, Number(input.pixPortion) || 0));
  return money(Math.max(0, full - pix));
}
