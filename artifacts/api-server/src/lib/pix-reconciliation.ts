import crypto from "crypto";

import { normalizePersonName } from "./bank-statement-reconcile";
import { BANCO_MCP_FITID_PREFIX, bancoMcpTransactionToCredit } from "./banco-mcp-pix";
import { CHAVE_DEPOSIT_WINDOW_DAYS } from "./pix-chave-deposits";
import { pixAmountMatchesParity } from "./pix-chave";

/**
 * Conciliação PIX (aba do Financeiro): retrato de cada pedido de depósito
 * manual no Inter (Pix pela chave, "whatsapp_pix" e Pix da loja sem
 * cobrança de gateway) com o que o extrato do Inter mostra. Mesmo desenho da
 * Yuri Imports (repo yuri-imports, PR 113), adaptado à Ka. SÓ LEITURA: monta
 * a tela, nunca grava depósito, nunca marca pago.
 *
 * O extrato aqui é a leitura do Banco MCP (os Pix recebidos na conta Inter).
 * A Ka não tem o extrato nem os comprovantes do grupo do WhatsApp da Yuri,
 * então não há "Pix reservado pelo comprovante" nem conferência do
 * comprovante em revisão.
 *
 * Status de cada pedido (na ordem em que são decididos):
 * - duplicado: o mesmo comprovante (arquivo igual) foi anexado num pedido
 *   mais antigo, ou o mesmo Pix (mesmo valor, dia e nome, por outra origem:
 *   OFX × Banco MCP) já é depósito de um pedido mais antigo.
 * - conferido: depósito ok/100% gravado com o valor do pedido.
 * - divergente: depósito gravado com valor diferente; Pix livre com o valor
 *   exato e o nome (ou o CPF) do cliente (ou, no Pix pela chave, só o valor exato)
 *   ainda sem depósito gravado; Pix livre com o nome do cliente e valor
 *   MAIOR; ou Pix livre com o valor exato e OUTRO nome.
 * - parcial: Pix livre com o nome (ou o CPF) do cliente e valor MENOR que o pedido
 *   (só sugestão).
 * - pendente: nada disso.
 *
 * CPF: o CPF/CNPJ do pagador que vem do Banco MCP é comparado com o do
 * pedido (ajuda quando o nome no Pix é outro) e aparece na tela da
 * conciliação (só admin principal, resposta sem cache). A comparação usa
 * uma chave HMAC com segredo aleatório do processo. O CPF não é gravado no
 * banco nem logado; o CPF do pedido não vai na resposta.
 *
 * "Não identificado": Pix do extrato (dentro do período) que não virou
 * depósito, não serve de sugestão pra nenhum pedido da Ka e tem cara de Ka:
 * centavos ímpares. A mesma conta Inter recebe a Yuri, que usa os pares no
 * Pix pela chave; os pares ficam de fora. Os valores dos outros pedidos da
 * Yuri a Ka não tem como saber (são do banco da Yuri).
 */

export type PixReconStatus = "conferido" | "divergente" | "pendente" | "duplicado" | "parcial";

export type PixReconOrder = {
  id: string;
  orderNumber: number | null;
  clientName: string;
  totalCents: number;
  createdAt: string;
  /** Status de pagamento do pedido (pending, paid, …): só mostrado, nunca alterado. */
  paymentStatus: string;
  bankDepositMatchStatus: string | null;
  bankDepositFitid: string | null;
  bankDepositAmountCents: number | null;
  bankDepositPayerName: string | null;
  bankDepositPostedAt: string | null;
  isPixChave: boolean;
  /** Pedido de Pix pela chave com o desconto de identificação (casa só pelo valor). */
  hasUniqueCents: boolean;
  /** Tem comprovante anexado. */
  hasProof: boolean;
  /** Hashes de todos os comprovantes anexados (pra achar o mesmo arquivo em outro pedido). */
  proofHashes: string[];
  /**
   * Chave do CPF/CNPJ do pedido (HMAC com segredo do processo, ver
   * documentTag). Só pra comparar com o do pagador; nunca sai na resposta.
   */
  clientDocTag: string | null;
};

/** Pix recebido no Inter (leitura do Banco MCP). `id` é o FITID "bmcp:…". */
export type PixReconLine = {
  id: string;
  postedDate: string;
  postedTime: string | null;
  amountCents: number;
  payerName: string | null;
  /** Chave do CPF/CNPJ do pagador (mesma documentTag). Só pra comparar; nunca sai na resposta. */
  payerDocTag: string | null;
  /** CPF/CNPJ do pagador como o Banco MCP mostra (formatado), pra tela. Não é gravado nem logado. */
  payerDocument: string | null;
};

/** Depósito ok/100% já gravado (tabela de depósitos e resumo do pedido). */
export type PixReconDeposit = {
  orderId: string;
  orderNumber: number | null;
  createdAt: string | null;
  fitid: string;
  amountCents: number | null;
  postedAt: string | null;
  payerName: string | null;
};

export type PixReconLineView = {
  payerName: string | null;
  /** CPF/CNPJ do pagador (só Pix lido do Banco MCP; depósito gravado não tem). */
  payerDocument: string | null;
  amountCents: number;
  postedDate: string;
  postedTime: string | null;
  source: "banco_mcp" | "ofx";
};

export type PixReconItem = {
  orderId: string;
  orderNumber: number | null;
  clientName: string;
  totalCents: number;
  createdAt: string;
  paymentStatus: string;
  isPixChave: boolean;
  status: PixReconStatus;
  /** Frase curta do porquê, em português. */
  reason: string;
  line: PixReconLineView | null;
};

export type PixReconUnidentified = PixReconLineView & { lineId: string };

export type PixReconResult = {
  items: PixReconItem[];
  unidentified: PixReconUnidentified[];
  totals: {
    ordersCents: number;
    conferidoCents: number;
    pendenteCents: number;
    /** divergente + duplicado + parcial (o card "Divergentes" / filtro Revisar). */
    revisarCents: number;
    unidentifiedCents: number;
    counts: Record<PixReconStatus, number> & { total: number; unidentified: number };
  };
};

export type PixReconInput = {
  /** Período da tela (dias de Brasília, YYYY-MM-DD, inclusive). */
  fromYmd: string;
  toYmd: string;
  /**
   * Pedidos candidatos (depósito manual Inter, não cancelados) criados de
   * alguns dias antes do período até o fim dele. Só os do período vão pra
   * lista; os de antes servem pra um Pix do período não virar "não identificado".
   */
  orders: PixReconOrder[];
  /** Pix lidos do Inter. */
  lines: PixReconLine[];
  /** Depósitos ok/100% já gravados (todas as origens). */
  applied: PixReconDeposit[];
  windowDays?: number;
};

const SP_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function spDayOf(iso: string): string | null {
  const t = Date.parse(String(iso || ""));
  if (!Number.isFinite(t)) return null;
  return SP_DAY.format(new Date(t));
}

function ymdDiffDays(fromYmd: string, toYmd: string): number | null {
  const a = Date.parse(`${fromYmd}T12:00:00.000Z`);
  const b = Date.parse(`${toYmd}T12:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

function isBancoMcpFitid(fitid: string | null | undefined): boolean {
  return String(fitid || "").startsWith(BANCO_MCP_FITID_PREFIX);
}

function lineView(line: PixReconLine): PixReconLineView {
  return {
    payerName: line.payerName,
    payerDocument: line.payerDocument,
    amountCents: line.amountCents,
    postedDate: line.postedDate,
    postedTime: line.postedTime,
    source: "banco_mcp",
  };
}

function brl(cents: number): string {
  return `R$ ${(cents / 100).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

const DONE_DEPOSIT = new Set(["ok", "confirmed_100"]);
const NAME_PARTICLES = new Set(["de", "da", "do", "das", "dos", "e"]);

function nameTokens(value: string | null | undefined): string[] {
  return normalizePersonName(value)
    .split(" ")
    .filter((token) => /^[a-z]{2,}$/.test(token) && !NAME_PARTICLES.has(token));
}

/**
 * O pagador do Pix bate com o cliente do pedido: mesmo primeiro nome e,
 * quando os dois têm sobrenome, ao menos um sobrenome em comum (mesma regra
 * da Yuri). Abreviações ("J SILVA") e nomes de empresa não batem.
 */
export function payerNameMatches(customerName: string | null | undefined, payerName: string | null | undefined): boolean {
  const customer = nameTokens(customerName);
  const payer = nameTokens(payerName);
  if (customer.length === 0 || payer.length === 0) return false;
  if (customer[0] !== payer[0]) return false;
  if (customer.length === 1 || payer.length === 1) return true;
  const rest = new Set(customer.slice(1));
  return payer.slice(1).some((token) => rest.has(token));
}

/**
 * O Pix lido parece ser o mesmo de um depósito gravado por outra origem
 * (OFX): mesmo valor, mesmo dia e mesmo primeiro nome. Se um dos dois não
 * tem nome, valor + dia bastam (na dúvida, trata como o mesmo Pix).
 */
export function sameDepositAcrossSources(
  line: Pick<PixReconLine, "amountCents" | "postedDate" | "payerName">,
  deposit: Pick<PixReconDeposit, "amountCents" | "postedAt" | "payerName">,
): boolean {
  if (deposit.amountCents == null || deposit.amountCents !== line.amountCents) return false;
  const depositDay = String(deposit.postedAt || "").slice(0, 10);
  const lineDay = String(line.postedDate || "").slice(0, 10);
  if (!depositDay || depositDay !== lineDay) return false;
  const a = nameTokens(line.payerName)[0];
  const b = nameTokens(deposit.payerName)[0];
  if (!a || !b) return true;
  return a === b;
}

/** Segredo do processo: a chave do CPF não serve fora desta rodada do servidor. */
const DOC_TAG_PEPPER = crypto.randomBytes(32);

/**
 * CPF (11 dígitos) ou CNPJ (14) → chave só pra comparar (HMAC-SHA256 com
 * segredo aleatório do processo). Mascarado, incompleto ou todo igual
 * ("000…"): null. O número em si não é guardado, logado nem devolvido.
 */
export function documentTag(raw: unknown, pepper: Buffer = DOC_TAG_PEPPER): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length !== 11 && digits.length !== 14) return null;
  if (/[*xX]/.test(String(raw ?? ""))) return null;
  if (/^(\d)\1+$/.test(digits)) return null;
  return crypto.createHmac("sha256", pepper).update(digits).digest("hex").slice(0, 32);
}

/** CPF/CNPJ do pagador na transação crua da Pluggy (paymentData.payer.documentNumber). */
function rawPayerDocument(raw: unknown): unknown {
  const tx = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
  const payment = tx?.paymentData && typeof tx.paymentData === "object" ? tx.paymentData as Record<string, unknown> : null;
  const payer = payment?.payer && typeof payment.payer === "object" ? payment.payer as Record<string, unknown> : null;
  const doc = payer?.documentNumber;
  if (doc && typeof doc === "object") return (doc as Record<string, unknown>).value;
  return doc;
}

/**
 * CPF/CNPJ pra tela: 11 ou 14 dígitos formatados; mascarado pelo banco
 * ("***.456.789-**") fica como veio, só com dígitos, pontos, traço, barra
 * e asterisco. Outra coisa: null.
 */
export function displayDocument(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const digits = text.replace(/\D/g, "");
  if (!/[*xX]/.test(text)) {
    if (digits.length === 11) return digits.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
    if (digits.length === 14) return digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
    return null;
  }
  const masked = text.replace(/[xX]/g, "*");
  return /^[0-9.*\-/ ]{11,20}$/.test(masked) && digits.length >= 3 ? masked : null;
}

/** O pagador do Pix é o cliente do pedido: pelo nome ou pelo mesmo CPF/CNPJ. */
export function payerIsClient(
  order: Pick<PixReconOrder, "clientName" | "clientDocTag">,
  line: Pick<PixReconLine, "payerName" | "payerDocTag">,
): boolean {
  if (order.clientDocTag && line.payerDocTag && order.clientDocTag === line.payerDocTag) return true;
  return payerNameMatches(order.clientName, line.payerName);
}

/** "o nome" ou, quando só o documento bate, "o CPF". */
function matchedBy(order: Pick<PixReconOrder, "clientName" | "clientDocTag">, line: Pick<PixReconLine, "payerName" | "payerDocTag">): string {
  return !payerNameMatches(order.clientName, line.payerName) && sameDocument(order, line) ? "o CPF" : "o nome";
}

function sameDocument(
  order: Pick<PixReconOrder, "clientDocTag">,
  line: Pick<PixReconLine, "payerDocTag">,
): boolean {
  return Boolean(order.clientDocTag && line.payerDocTag && order.clientDocTag === line.payerDocTag);
}

const SP_TIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Sao_Paulo",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * Transações cruas do Banco MCP → Pix recebidos (mesma regra da leitura que
 * grava depósito). Hora em Brasília; data sem hora (meia-noite UTC
 * exata) fica sem hora.
 */
export function linesFromBancoMcpTransactions(rawList: unknown[], pepper: Buffer = DOC_TAG_PEPPER): PixReconLine[] {
  const out: PixReconLine[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const credit = bancoMcpTransactionToCredit(raw);
    if ("skip" in credit) continue;
    if (seen.has(credit.fitid)) continue;
    seen.add(credit.fitid);
    const dateText = String((raw as Record<string, unknown>)?.date ?? "");
    const at = Date.parse(dateText);
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(dateText) || /T00:00:00(\.0+)?Z$/.test(dateText);
    out.push({
      id: credit.fitid,
      postedDate: credit.postedDate,
      postedTime: Number.isFinite(at) && !dateOnly ? SP_TIME.format(new Date(at)) : null,
      amountCents: credit.amountCents,
      payerName: credit.payerName,
      payerDocTag: documentTag(rawPayerDocument(raw), pepper),
      payerDocument: displayDocument(rawPayerDocument(raw)),
    });
  }
  return out;
}

export function inPeriod(ymd: string | null, fromYmd: string, toYmd: string): boolean {
  return Boolean(ymd) && ymd! >= fromYmd && ymd! <= toYmd;
}

function orderRef(order: Pick<PixReconOrder, "id" | "orderNumber">): string {
  return order.orderNumber != null ? `pedido #${order.orderNumber}` : "outro pedido";
}

function byAgeAsc(a: { createdAt: string | null }, b: { createdAt: string | null }): number {
  return (Date.parse(String(a.createdAt || "")) || 0) - (Date.parse(String(b.createdAt || "")) || 0);
}

/**
 * Pedidos duplicados: o comprovante (mesmo arquivo) já anexado num pedido
 * mais antigo, ou o mesmo Pix por outra origem já depósito de pedido mais
 * antigo. O pedido mais antigo do par segue a regra normal.
 */
export function findDuplicateOrders(orders: PixReconOrder[], applied: PixReconDeposit[]): Map<string, string> {
  const out = new Map<string, string>();
  const byAge = [...orders].sort(byAgeAsc);

  // Todos os arquivos do pedido contam (o comprovante novo fica em proof_url
  // e os anteriores em proof_urls).
  const firstByProof = new Map<string, PixReconOrder>();
  for (const order of byAge) {
    const hashes = [...new Set(order.proofHashes.map((h) => String(h || "").trim()).filter(Boolean))];
    const first = hashes.map((hash) => firstByProof.get(hash)).find((o) => o && o.id !== order.id);
    if (first) out.set(order.id, `Mesmo comprovante já anexado no ${orderRef(first)}`);
    for (const hash of hashes) if (!firstByProof.has(hash)) firstByProof.set(hash, order);
  }

  // Mesmo Pix gravado em dois pedidos por origens diferentes (OFX e Banco MCP).
  const deposits = [...applied].filter((d) => d.fitid).sort(byAgeAsc);
  for (let i = 0; i < deposits.length; i += 1) {
    const newer = deposits[i]!;
    if (out.has(newer.orderId)) continue;
    const twin = deposits.slice(0, i).find((older) => older.orderId !== newer.orderId
      && isBancoMcpFitid(older.fitid) !== isBancoMcpFitid(newer.fitid)
      && sameDepositAcrossSources(
        { amountCents: newer.amountCents ?? -1, postedDate: String(newer.postedAt || ""), payerName: newer.payerName },
        older,
      ));
    if (twin) out.set(newer.orderId, `O mesmo Pix já confirmou o ${orderRef({ id: twin.orderId, orderNumber: twin.orderNumber })}`);
  }
  return out;
}

export function buildPixReconciliation(input: PixReconInput): PixReconResult {
  const windowDays = input.windowDays ?? CHAVE_DEPOSIT_WINDOW_DAYS;

  // Pix que já viraram depósito em algum pedido saem do jogo: pelo FITID
  // (Banco MCP) ou, se o depósito veio do OFX, pelo mesmo valor/dia/nome.
  // Cada depósito do OFX "consome" no máximo um Pix.
  const appliedFitids = new Set(input.applied.map((d) => String(d.fitid || "").trim()).filter(Boolean));
  const otherSource = input.applied.filter((d) => d.fitid && !isBancoMcpFitid(d.fitid));
  const consumed = new Set<PixReconDeposit>();
  const freeLines: PixReconLine[] = [];
  for (const line of input.lines) {
    if (!(line.amountCents > 0) || !line.postedDate) continue;
    if (appliedFitids.has(line.id)) continue;
    const twin = otherSource.find((d) => !consumed.has(d) && sameDepositAcrossSources(line, d));
    if (twin) {
      consumed.add(twin);
      continue;
    }
    freeLines.push(line);
  }

  const duplicates = findDuplicateOrders(input.orders, input.applied);

  const orderDay = new Map<string, string | null>();
  for (const order of input.orders) orderDay.set(order.id, spDayOf(order.createdAt));
  const inOrderWindow = (order: PixReconOrder, line: PixReconLine): boolean => {
    const day = orderDay.get(order.id);
    if (!day) return false;
    const diff = ymdDiffDays(day, line.postedDate);
    return diff != null && diff >= 0 && diff <= windowDays;
  };

  // Pedido que já se resolve sem Pix livre (duplicado ou depósito gravado
  // com o valor do pedido): não é dono de nenhum Pix livre.
  const settledIds = new Set(input.orders.filter((order) => isSettledOrder(order, duplicates)).map((order) => order.id));
  const openOrders = input.orders.filter((order) => !settledIds.has(order.id));

  // Pix livre com o valor exato e o nome do cliente (ou, no Pix pela chave,
  // só o valor exato): fica com esse pedido e não vira "parcial"/"valor
  // diferente" de outro pedido.
  const exactOwnLineIds = new Set<string>();
  for (const order of openOrders) {
    for (const line of freeLines) {
      if (ownsLine(order, line) && inOrderWindow(order, line)) exactOwnLineIds.add(line.id);
    }
  }

  const usedAsSuggestion = new Set<string>();
  /** Pedidos que terminaram sem nenhum Pix mostrado. */
  const ordersWithoutPix: PixReconOrder[] = [];
  const items: PixReconItem[] = [];

  // Pedido mais antigo primeiro: um Pix livre vira sugestão de um pedido só.
  const byAge = [...input.orders].sort(byAgeAsc);
  for (const order of byAge) {
    const day = orderDay.get(order.id) ?? null;
    const listed = inPeriod(day, input.fromYmd, input.toYmd);
    const decided = classifyOrder(order, {
      freeLines,
      exactOwnLineIds,
      inOrderWindow,
      taken: usedAsSuggestion,
      openOrders,
      duplicateReason: duplicates.get(order.id) ?? null,
    });
    for (const id of decided.suggestionLineIds) usedAsSuggestion.add(id);
    if (!decided.line) ordersWithoutPix.push(order);
    if (!listed) continue;
    items.push({
      orderId: order.id,
      orderNumber: order.orderNumber,
      clientName: order.clientName,
      totalCents: order.totalCents,
      createdAt: order.createdAt,
      paymentStatus: order.paymentStatus,
      isPixChave: order.isPixChave,
      status: decided.status,
      reason: decided.reason,
      line: decided.line,
    });
  }

  // Pix que pode ser de algum pedido da Ka (nome do cliente ou valor exato,
  // na janela do pedido) não é "não identificado", mesmo sem virar sugestão.
  // Pelo valor exato, só conta pedido que ficou sem Pix.
  const possibleForSomeOrder = (line: PixReconLine): boolean =>
    openOrders.some((order) => inOrderWindow(order, line) && payerIsClient(order, line))
    || ordersWithoutPix.some((order) => inOrderWindow(order, line) && line.amountCents === order.totalCents);

  const unidentified: PixReconUnidentified[] = freeLines
    .filter((line) => inPeriod(line.postedDate, input.fromYmd, input.toYmd))
    // Pix que é de um pedido (valor exato, ou o que completa um depósito)
    // fica com ele; o pedido diz quantos são.
    .filter((line) => !usedAsSuggestion.has(line.id) && !exactOwnLineIds.has(line.id))
    .filter((line) => !possibleForSomeOrder(line))
    // Centavos pares: Pix pela chave da Yuri na mesma conta.
    .filter((line) => pixAmountMatchesParity(line.amountCents))
    .map((line) => ({ lineId: line.id, ...lineView(line) }))
    .sort((a, b) => `${b.postedDate} ${b.postedTime ?? ""}`.localeCompare(`${a.postedDate} ${a.postedTime ?? ""}`));

  const counts = { conferido: 0, divergente: 0, pendente: 0, duplicado: 0, parcial: 0, total: items.length, unidentified: unidentified.length };
  let ordersCents = 0;
  let conferidoCents = 0;
  let pendenteCents = 0;
  let revisarCents = 0;
  for (const item of items) {
    counts[item.status] += 1;
    ordersCents += item.totalCents;
    if (item.status === "conferido") conferidoCents += item.totalCents;
    else if (item.status === "pendente") pendenteCents += item.totalCents;
    else revisarCents += item.totalCents;
  }
  const unidentifiedCents = unidentified.reduce((sum, line) => sum + line.amountCents, 0);

  items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return {
    items,
    unidentified,
    totals: { ordersCents, conferidoCents, pendenteCents, revisarCents, unidentifiedCents, counts },
  };
}

function hasDoneDeposit(order: PixReconOrder): boolean {
  return Boolean(order.bankDepositFitid) && DONE_DEPOSIT.has(String(order.bankDepositMatchStatus || ""));
}

/** Mesmas regras dos passos 1 e 2 de classifyOrder: o pedido sai sem olhar Pix livre. */
function isSettledOrder(order: PixReconOrder, duplicates: Map<string, string>): boolean {
  if (duplicates.has(order.id)) return true;
  // Depósito com valor diferente do pedido: o pedido segue dono do Pix livre
  // com o nome dele (pode ser o pagamento que falta).
  if (hasDoneDeposit(order)) {
    return order.bankDepositAmountCents == null || order.bankDepositAmountCents === order.totalCents;
  }
  return false;
}

/**
 * Pedido com depósito gravado de valor diferente: o Pix do cliente (nome ou
 * CPF) com exatamente o que falta é deste pedido.
 */
function completesDeposit(order: PixReconOrder, line: PixReconLine): boolean {
  if (!hasDoneDeposit(order) || order.bankDepositAmountCents == null) return false;
  const missing = order.totalCents - order.bankDepositAmountCents;
  return missing > 0 && line.amountCents === missing && payerIsClient(order, line);
}

/** Pix que fica reservado pra este pedido: o exato ou o que completa o depósito. */
function ownsLine(order: PixReconOrder, line: PixReconLine): boolean {
  return isExactOwn(order, line) || completesDeposit(order, line);
}

/** Pix com o valor exato e que é deste pedido: nome do cliente, ou Pix pela chave com centavos de identificação. */
function isExactOwn(order: PixReconOrder, line: PixReconLine): boolean {
  if (line.amountCents !== order.totalCents) return false;
  if (payerIsClient(order, line)) return true;
  return order.isPixChave && order.hasUniqueCents && pixAmountMatchesParity(line.amountCents);
}

/**
 * Pix com o nome/CPF de OUTRO cliente com pedido na janela (ou que é o Pix
 * exato de outro pedido): é desse pedido, não serve de terceiro aqui.
 */
/** O Pix é o exato (ou o que completa o depósito) de OUTRO pedido. */
function exactOwnOfOther(
  order: PixReconOrder,
  line: PixReconLine,
  ctx: { exactOwnLineIds: Set<string>; inOrderWindow: (order: PixReconOrder, line: PixReconLine) => boolean },
): boolean {
  return ctx.exactOwnLineIds.has(line.id) && !(ownsLine(order, line) && ctx.inOrderWindow(order, line));
}

function ownedByOtherOrderFor(
  order: PixReconOrder,
  line: PixReconLine,
  ctx: { exactOwnLineIds: Set<string>; openOrders: PixReconOrder[]; inOrderWindow: (order: PixReconOrder, line: PixReconLine) => boolean },
): boolean {
  if (exactOwnOfOther(order, line, ctx)) return true;
  return ctx.openOrders.some((other) => other.id !== order.id && ctx.inOrderWindow(other, line) && payerIsClient(other, line));
}

type Decision = {
  status: PixReconStatus;
  reason: string;
  line: PixReconLineView | null;
  /** Linhas livres usadas como sugestão: saem de "não identificado" e não servem de sugestão a outro pedido. */
  suggestionLineIds: string[];
};

function classifyOrder(
  order: PixReconOrder,
  ctx: {
    freeLines: PixReconLine[];
    exactOwnLineIds: Set<string>;
    inOrderWindow: (order: PixReconOrder, line: PixReconLine) => boolean;
    /** Linhas já usadas como sugestão de outro pedido. */
    taken: Set<string>;
    /** Pedidos que ainda podem ser donos de Pix livre. */
    openOrders: PixReconOrder[];
    duplicateReason: string | null;
  },
): Decision {
  // 1. Duplicado
  if (ctx.duplicateReason) {
    return { status: "duplicado", reason: ctx.duplicateReason, line: null, suggestionLineIds: [] };
  }

  const candidates = ctx.freeLines.filter((line) => !ctx.taken.has(line.id) && ctx.inOrderWindow(order, line));

  // 2. Depósito gravado
  if (hasDoneDeposit(order)) {
    const fitid = String(order.bankDepositFitid || "");
    const line: PixReconLineView = {
      payerName: order.bankDepositPayerName,
      payerDocument: null,
      amountCents: order.bankDepositAmountCents ?? order.totalCents,
      postedDate: String(order.bankDepositPostedAt || ""),
      postedTime: null,
      source: isBancoMcpFitid(fitid) ? "banco_mcp" : "ofx",
    };
    if (order.bankDepositAmountCents != null && order.bankDepositAmountCents !== order.totalCents) {
      // Pode faltar (ou sobrar) um Pix: o Pix livre do cliente (nome ou CPF)
      // aparece neste pedido, senão some da tela.
      // Outro pedido do mesmo cliente não tira o Pix daqui; só o Pix que é
      // exato de outro pedido fica com ele.
      const extra = candidates
        .filter((l) => (ownsLine(order, l) || payerIsClient(order, l)) && !exactOwnOfOther(order, l, ctx))
        .sort((a, b) => b.amountCents - a.amountCents);
      const pick = extra.find((l) => completesDeposit(order, l))
        ?? extra.find((l) => isExactOwn(order, l))
        ?? extra[0];
      if (pick) {
        const sum = order.bankDepositAmountCents + pick.amountCents;
        const more = extra.length > 1 ? ` (há mais ${extra.length - 1} Pix deste cliente ou deste valor)` : "";
        const whose = payerIsClient(order, pick) ? `com ${matchedBy(order, pick)} do cliente` : "com o valor exato do pedido";
        const tail = pick.amountCents === order.totalCents
          ? ": o depósito gravado não é esse"
          : sum === order.totalCents ? ": somados dão o valor do pedido" : `: somados dão ${brl(sum)}`;
        return {
          status: "divergente",
          reason: `Depósito gravado de ${brl(order.bankDepositAmountCents)} e mais um Pix de ${brl(pick.amountCents)} ${whose}${tail}${more}`,
          line: lineView(pick),
          suggestionLineIds: [pick.id],
        };
      }
      return {
        status: "divergente",
        reason: `Depósito gravado com valor diferente (${brl(order.bankDepositAmountCents)})`,
        line,
        suggestionLineIds: [],
      };
    }
    return {
      status: "conferido",
      reason: order.bankDepositMatchStatus === "confirmed_100" ? "Depósito confirmado 100% no extrato" : "Depósito conferido no extrato",
      line,
      suggestionLineIds: [],
    };
  }

  const ownedByOtherOrder = (line: PixReconLine): boolean => ownedByOtherOrderFor(order, line, ctx);

  // 3. Pix com o valor exato e o nome do cliente (ou o valor exato do Pix
  // pela chave), ainda sem depósito gravado
  const exact = candidates.filter((line) => isExactOwn(order, line));
  if (exact.length > 0) {
    const owned = exact.find((line) => payerIsClient(order, line));
    const by = owned ? matchedBy(order, owned) : null;
    // Com vários Pix exatos, mostra o do nome/CPF do cliente.
    const shown = owned ?? exact[0]!;
    return {
      status: "divergente",
      reason: exact.length > 1
        ? (by
          ? `Há ${exact.length} Pix com o valor do pedido (um com ${by} do cliente): a loja não confirma sozinha`
          : `Há ${exact.length} Pix com o valor exato do pedido: a loja não confirma sozinha`)
        : (by ? `Pix com ${by} e o valor do pedido no extrato, ainda sem confirmação automática` : "Pix com o valor exato do pedido no extrato, ainda sem confirmação automática"),
      line: lineView(shown),
      suggestionLineIds: [shown.id],
    };
  }

  // 4/5. Mesmo nome, valor diferente
  const sameName = candidates
    .filter((line) => !ctx.exactOwnLineIds.has(line.id) && line.amountCents !== order.totalCents
      && payerIsClient(order, line))
    .sort((a, b) => b.amountCents - a.amountCents);
  const others = sameName.length > 1 ? ` (e mais ${sameName.length - 1} Pix com o nome do cliente)` : "";
  const smaller = sameName.find((line) => line.amountCents < order.totalCents);
  if (smaller) {
    return {
      status: "parcial",
      reason: `Pix de ${brl(smaller.amountCents)} com ${matchedBy(order, smaller)} do cliente: faltam ${brl(order.totalCents - smaller.amountCents)}${others}`,
      line: lineView(smaller),
      suggestionLineIds: [smaller.id],
    };
  }
  const bigger = sameName.find((line) => line.amountCents > order.totalCents);
  if (bigger) {
    return {
      status: "divergente",
      reason: `Pix de ${brl(bigger.amountCents)} com ${matchedBy(order, bigger)} do cliente: valor diferente do pedido${others}`,
      line: lineView(bigger),
      suggestionLineIds: [bigger.id],
    };
  }

  // 6. Mesmo valor, outro nome (pode ser terceiro; com centavos pares, pode
  // ser Pix pela chave da Yuri, que cai na mesma conta)
  const sameValue = candidates.filter((line) => line.amountCents === order.totalCents && !ownedByOtherOrder(line));
  if (sameValue.length > 0) {
    const who = pixAmountMatchesParity(order.totalCents) ? "pode ser de terceiro" : "pode ser de terceiro ou da Yuri";
    return {
      status: "divergente",
      reason: sameValue.length > 1
        ? `${sameValue.length} Pix desse valor com outro nome (${who})`
        : `Pix desse valor com outro nome (${who})`,
      line: lineView(sameValue[0]!),
      suggestionLineIds: [sameValue[0]!.id],
    };
  }

  // 7. Pendente
  return {
    status: "pendente",
    reason: order.hasProof
      ? "Comprovante anexado no pedido, mas o Pix ainda não foi achado no extrato"
      : "Pix ainda não achado no extrato",
    line: null,
    suggestionLineIds: [],
  };
}
