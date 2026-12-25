import type { BancoMcpCredit } from "./banco-mcp-pix";
import { isPixChaveTransactionId, orderPixUniqueCents, pixAmountMatchesParity } from "./pix-chave";

/**
 * Pix lido no Inter (Banco MCP) → pedido de Pix pela chave, só pelo valor
 * exato com centavos. Só a parte sem banco de dados.
 *
 * Um crédito acha pedido quando, ao mesmo tempo:
 * - o FITID ainda não foi usado em pedido nenhum;
 * - o valor tem os centavos da Ka (ímpares; os pares são da Yuri, que usa a
 *   mesma conta Inter);
 * - só um Pix da leitura tem esse valor (dois Pix iguais: fica pro admin);
 * - só UM pedido candidato (de qualquer loja deste banco e de qualquer tipo
 *   que entra na conferência) tem esse valor, criado no mesmo dia do Pix ou
 *   até `dateWindowDays` antes, e ele é de Pix pela chave com centavos.
 * Nunca marca pago: quem usa isto só grava "Depósito confirmado 100%".
 */

export const CHAVE_DEPOSIT_WINDOW_DAYS = 5;

export type ChaveDepositOrder = {
  id: string;
  tenantId: string | null;
  orderNumber: number | null;
  totalCents: number;
  /** ISO. */
  createdAt: string;
  status: string;
  transactionId: string | null;
  pixUniqueCents: number | null;
  bankDepositMatchStatus: string | null;
  bankDepositFitid: string | null;
};

export type ChaveDepositMatch = {
  orderId: string;
  tenantId: string | null;
  orderNumber: number | null;
  credit: BancoMcpCredit;
};

const SP_DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function spDayOf(iso: string): string | null {
  const t = Date.parse(String(iso || ""));
  if (!Number.isFinite(t)) return null;
  return SP_DAY_FORMAT.format(new Date(t));
}

function ymdDiffDays(fromYmd: string, toYmd: string): number | null {
  const a = Date.parse(`${fromYmd}T12:00:00.000Z`);
  const b = Date.parse(`${toYmd}T12:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

function alreadyConfirmed(order: ChaveDepositOrder): boolean {
  return (order.bankDepositMatchStatus === "ok" || order.bankDepositMatchStatus === "confirmed_100")
    && Boolean(String(order.bankDepositFitid || "").trim());
}

export function pickChaveDepositMatches(params: {
  credits: BancoMcpCredit[];
  orders: ChaveDepositOrder[];
  usedFitids: Set<string>;
  dateWindowDays?: number;
}): ChaveDepositMatch[] {
  const windowDays = params.dateWindowDays ?? CHAVE_DEPOSIT_WINDOW_DAYS;
  const fresh = params.credits.filter((credit) => !params.usedFitids.has(credit.fitid));
  const amountCount = new Map<number, number>();
  for (const credit of fresh) {
    amountCount.set(credit.amountCents, (amountCount.get(credit.amountCents) ?? 0) + 1);
  }
  const takenOrders = new Set<string>();
  const matches: ChaveDepositMatch[] = [];

  for (const credit of fresh) {
    if (!(credit.amountCents > 0) || amountCount.get(credit.amountCents) !== 1) continue;
    if (!pixAmountMatchesParity(credit.amountCents)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(credit.postedDate)) continue;

    const cands = params.orders.filter((order) => {
      if (order.totalCents !== credit.amountCents) return false;
      if (String(order.status || "").toLowerCase() === "cancelled") return false;
      if (alreadyConfirmed(order)) return false;
      const orderDay = spDayOf(order.createdAt);
      if (!orderDay) return false;
      const diff = ymdDiffDays(orderDay, credit.postedDate);
      return diff != null && diff >= 0 && diff <= windowDays;
    });
    if (cands.length !== 1) continue;
    const order = cands[0]!;
    if (!isPixChaveTransactionId(order.transactionId)) continue;
    if (orderPixUniqueCents(order) === 0) continue;
    if (takenOrders.has(order.id)) continue;

    takenOrders.add(order.id);
    matches.push({ orderId: order.id, tenantId: order.tenantId, orderNumber: order.orderNumber, credit });
  }
  return matches;
}
