/**
 * Mensagem "Pedido Confirmado" da tela de sucesso, que o cliente manda ao
 * vendedor no WhatsApp ("Acompanhar Pedido via WhatsApp").
 */
import { formatMotoboyHomePeriod, MOTOBOY_HOME_REMINDER } from "./motoboy-slot-hours";
import { orderDisplayRef, orderSellerLine } from "./pix-proof-share";

export interface OrderInfo {
  orderId?: string;
  /** Número do pedido que aparece no admin (sequencial). */
  orderNumber?: number | null;
  /** Vendedor do pedido. Na Ka é só o código. */
  sellerCode?: string | null;
  clientName?: string;
  clientPhone?: string;
  clientEmail?: string;
  clientDocument?: string;
  address?: {
    street?: string;
    number?: string;
    complement?: string;
    neighborhood?: string;
    city?: string;
    state?: string;
    cep?: string;
  };
  products?: Array<{ name: string; quantity: number; price: number }>;
  shippingType?: string;
  motoboyDeliveryDate?: string;
  motoboyDeliveryTime?: string;
  motoboyDeliveryDurationHours?: number | null;
  shippingCost?: number;
  includeInsurance?: boolean;
  insuranceAmount?: number;
  subtotal?: number;
  discountAmount?: number;
  couponCode?: string;
  total?: number;
  /** Motoboy com Pix só da entrega: o cliente paga isto quando o motoboy chegar. */
  amountDueOnDelivery?: number;
}

export function buildTrackingMessage(info: OrderInfo, formatCurrency: (value: number) => string): string {
  const lines: string[] = [];

  lines.push(`✅ *Pedido Confirmado — KA Imports*`);
  lines.push(``);

  // O número do admin; o código longo só quando o pedido não tem número.
  const orderRef = orderDisplayRef(info);
  if (orderRef) lines.push(`*Nº do Pedido:* ${orderRef}`);
  if (info.clientName) lines.push(`*Nome:* ${info.clientName}`);
  if (info.clientPhone) lines.push(`*Telefone:* ${info.clientPhone}`);
  if (info.clientEmail) lines.push(`*E-mail:* ${info.clientEmail}`);
  if (info.clientDocument) lines.push(`*CPF:* ${info.clientDocument}`);

  if (info.address) {
    const a = info.address;
    const parts = [
      a.street && a.number ? `${a.street}, ${a.number}` : a.street,
      a.complement,
      a.neighborhood,
      a.city && a.state ? `${a.city}/${a.state}` : a.city,
      a.cep ? `CEP ${a.cep}` : undefined,
    ].filter(Boolean);
    if (parts.length > 0) {
      lines.push(``);
      lines.push(`*Endereço de Entrega:*`);
      lines.push(`  ${parts.join(", ")}`);
    }
  }

  if (info.products && info.products.length > 0) {
    lines.push(``);
    lines.push(`*Produtos:*`);
    for (const p of info.products) {
      lines.push(`  • ${p.quantity}x ${p.name} — ${formatCurrency(p.price * p.quantity)}`);
    }
  }

  lines.push(``);
  lines.push(`*Resumo Financeiro:*`);
  if (info.subtotal != null) lines.push(`  Subtotal: ${formatCurrency(info.subtotal)}`);
  if (info.shippingCost != null) {
    const isMotoboy = String(info.shippingType || "").toLowerCase().includes("motoboy");
    const label = isMotoboy ? "Motoboy" : info.shippingType === "express" ? "Expresso" : (info.shippingType || "Normal");
    lines.push(`  Frete (${label}): ${formatCurrency(info.shippingCost)}`);
    if (isMotoboy && info.motoboyDeliveryDate) {
      const match = String(info.motoboyDeliveryDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const dateLabel = match ? `${match[3]}/${match[2]}/${match[1]}` : info.motoboyDeliveryDate;
      const period = formatMotoboyHomePeriod(info.motoboyDeliveryTime, info.motoboyDeliveryDurationHours);
      lines.push(`  Período: ${dateLabel} ${period || info.motoboyDeliveryTime || "-"}`);
      lines.push(`  ${MOTOBOY_HOME_REMINDER}`);
    }
  }
  if (info.includeInsurance && info.insuranceAmount) {
    lines.push(`  Seguro de Envio: +${formatCurrency(info.insuranceAmount)}`);
  }
  if (info.discountAmount && info.discountAmount > 0) {
    const couponLabel = info.couponCode ? ` (cupom: ${info.couponCode})` : "";
    lines.push(`  Desconto${couponLabel}: -${formatCurrency(info.discountAmount)}`);
  }
  if (info.total != null) lines.push(`  *Total Pago: ${formatCurrency(info.total)}*`);
  const dueOnDelivery = Number(info.amountDueOnDelivery);
  if (Number.isFinite(dueOnDelivery) && dueOnDelivery >= 0.01) {
    lines.push(`  *A pagar na entrega (motoboy): ${formatCurrency(dueOnDelivery)}*`);
  }

  const sellerLine = orderSellerLine(info.sellerCode).trimEnd();
  if (sellerLine) {
    lines.push(``);
    lines.push(sellerLine);
  }

  lines.push(``);
  lines.push(`Quero acompanhar meu pedido. Obrigado!`);

  return lines.join("\n");
}
