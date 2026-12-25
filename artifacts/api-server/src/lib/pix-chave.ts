import crypto from "crypto";

/**
 * Pix pela chave da própria loja (Inter), sem gateway. Só a parte sem banco.
 * Mesmo desenho da Yuri Imports (repo yuri-imports, PRs 104 a 110).
 *
 * - O checkout gera um "copia e cola" e um QR com o valor exato do pedido.
 * - Cada pedido ganha um desconto de identificação de 1 a 99 centavos (pago
 *   pela loja), escolhido para que nenhum outro pedido em aberto tenha o
 *   mesmo valor final. Assim o Pix que chega no Inter, lido pelo Banco MCP,
 *   acha o pedido só pelo valor.
 * - A MESMA conta Inter recebe os Pix da Ka e da Yuri, e cada loja tem o
 *   seu banco. Para um Pix nunca casar com pedido da outra loja, cada loja
 *   fica com metade dos valores: na Ka, o valor final do Pix pela chave
 *   sempre termina em centavos ÍMPARES (R$ 84,29; R$ 84,31…); a Yuri fica
 *   com os PARES. Um Pix com centavos pares nunca acha pedido da Ka.
 * - O pedido fica com transactionId "chave_<hex>": a tela do Pix funciona
 *   igual (consulta o status no banco da loja) e nenhum webhook de gateway
 *   mexe nesse pedido.
 * - NUNCA marca pago. O Banco MCP só grava "Depósito confirmado 100%".
 */

export const PIX_CHAVE_TX_PREFIX = "chave_";
export const PIX_CHAVE_SETTING_KEY = "checkout_store_pix_chave_enabled";

/** Pedidos de até 7 dias atrás contam (janela da conferência: 5 dias + folga). */
export const PIX_UNIQUE_CENTS_WINDOW_DAYS = 7;
export const PIX_UNIQUE_CENTS_MIN = 1;
export const PIX_UNIQUE_CENTS_MAX = 99;

/** Centavos do valor final que são da Ka (a Yuri usa os pares). */
export type PixCentsParity = "odd" | "even";
export const KA_PIX_CENTS_PARITY: PixCentsParity = "odd";

/** O valor (em centavos) é da metade desta loja: centavos ímpares na Ka. */
export function pixAmountMatchesParity(amountCents: number, parity: PixCentsParity = KA_PIX_CENTS_PARITY): boolean {
  const cents = Math.round(Number(amountCents));
  if (!Number.isSafeInteger(cents) || cents <= 0) return false;
  const odd = Math.abs(cents % 2) === 1;
  return parity === "odd" ? odd : !odd;
}

export function isPixChaveTransactionId(transactionId: string | null | undefined): boolean {
  return String(transactionId || "").startsWith(PIX_CHAVE_TX_PREFIX);
}

export function newPixChaveTransactionId(): string {
  return `${PIX_CHAVE_TX_PREFIX}${crypto.randomBytes(12).toString("hex")}`;
}

export function parseChaveEnabledSetting(value: string | null | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

/**
 * Lojas (tenants) que podem usar a chave do ambiente. A chave PIX_CHAVE é
 * uma conta só (a do Inter); filial com outra conta não pode desviar o Pix
 * pra ela ligando o toggle. Padrão: só a loja principal (tenant_loja1).
 * PIX_CHAVE_TENANTS aceita uma lista separada por vírgula.
 */
export function pixChaveAllowedTenants(raw: string | null | undefined, defaultTenantId: string): Set<string> {
  const list = String(raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^[A-Za-z0-9_-]{1,64}$/.test(value));
  return new Set(list.length > 0 ? list : [defaultTenantId]);
}

/**
 * Desconto de identificação (1 a 99 centavos, pago pela loja) para tirar de
 * `baseCents`: o valor final (base − d) termina nos centavos desta loja
 * (ímpares na Ka), não é igual a nenhum de `takenTotalsCents` e fica sempre
 * em pelo menos R$ 0,01. Sorteia entre os livres. Sem nenhum livre, null (o
 * pedido sai sem desconto e não vale o casamento só pelo valor). Devolve o
 * desconto positivo; o pedido grava −d.
 */
export function pickUniqueCents(
  baseCents: number,
  takenTotalsCents: Iterable<number>,
  random: (n: number) => number = (n) => crypto.randomInt(n),
  parity: PixCentsParity = KA_PIX_CENTS_PARITY,
): number | null {
  if (!Number.isSafeInteger(baseCents) || baseCents <= PIX_UNIQUE_CENTS_MIN) return null;
  const taken = new Set<number>();
  for (const value of takenTotalsCents) {
    if (Number.isFinite(value)) taken.add(Math.round(value));
  }
  const maxDiscount = Math.min(PIX_UNIQUE_CENTS_MAX, baseCents - 1);
  const free: number[] = [];
  for (let c = PIX_UNIQUE_CENTS_MIN; c <= maxDiscount; c++) {
    const finalCents = baseCents - c;
    if (!pixAmountMatchesParity(finalCents, parity)) continue;
    if (!taken.has(finalCents)) free.push(c);
  }
  if (free.length === 0) return null;
  const index = random(free.length);
  return free[Math.min(free.length - 1, Math.max(0, Math.floor(index)))]!;
}

export function centsToMoneyString(cents: number): string {
  const value = Math.round(cents);
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

/**
 * Ajuste de identificação gravado no pedido de Pix pela chave, em centavos e
 * com sinal (negativo é desconto, ex.: −71). Fora de 1 a 99 (em módulo), 0.
 */
export function orderPixUniqueCents(row: { pixUniqueCents?: number | string | null }): number {
  const n = Number(row.pixUniqueCents);
  if (!Number.isInteger(n)) return 0;
  const abs = Math.abs(n);
  if (abs < PIX_UNIQUE_CENTS_MIN || abs > PIX_UNIQUE_CENTS_MAX) return 0;
  return n;
}

/** Ajuste do Pix pela chave em reais, com sinal (−0,71 = desconto; 0 quando não há). */
export function pixUniqueCentsAmount(value: number | string | null | undefined): number {
  return orderPixUniqueCents({ pixUniqueCents: value }) / 100;
}

/**
 * Total do pedido numa edição do admin: o desconto de identificação continua
 * no preço (senão o valor deixa de bater com o Pix). Base zero fica zero.
 */
export function totalWithPixUniqueCents(baseTotal: number, pixUniqueCents: number | string | null | undefined): number {
  const base = Number(baseTotal);
  if (!Number.isFinite(base) || base <= 0.01) return Math.max(0, Number.isFinite(base) ? base : 0);
  return Math.max(0, Math.round((base + pixUniqueCentsAmount(pixUniqueCents)) * 100) / 100);
}

/**
 * A tela do Pix pode mostrar "Pix recebido, estamos confirmando" quando o
 * pedido é de Pix pela chave, ainda não está pago/cancelado e o Pix já foi
 * achado ("Depósito confirmado 100%", valor exato). Só o dono do
 * transactionId "chave_…" (24 hex aleatórios, guardado no navegador de quem
 * comprou) consulta isso. Não muda o status do pedido.
 */
export function pixChaveDepositFound(row: {
  transactionId?: string | null;
  status?: string | null;
  bankDepositMatchStatus?: string | null;
  bankDepositFitid?: string | null;
} | null | undefined): boolean {
  if (!row || !isPixChaveTransactionId(row.transactionId)) return false;
  const status = String(row.status || "").toLowerCase();
  if (status !== "pending" && status !== "awaiting_payment") return false;
  const match = String(row.bankDepositMatchStatus || "");
  return (match === "confirmed_100" || match === "ok") && Boolean(String(row.bankDepositFitid || "").trim());
}
