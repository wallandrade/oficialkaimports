import assert from "node:assert/strict";
import test from "node:test";

import {
  buildPixReconciliation,
  displayDocument,
  documentTag,
  linesFromBancoMcpTransactions,
  payerNameMatches,
  type PixReconDeposit,
  type PixReconInput,
  type PixReconLine,
  type PixReconOrder,
} from "./pix-reconciliation";

function order(over: Partial<PixReconOrder> & { id: string; totalCents: number }): PixReconOrder {
  return {
    orderNumber: Number(over.id.replace(/\D/g, "")) || null,
    clientName: "Maria Silva",
    createdAt: "2026-12-24T13:00:00.000Z",
    paymentStatus: "pending",
    bankDepositMatchStatus: null,
    bankDepositFitid: null,
    bankDepositAmountCents: null,
    bankDepositPayerName: null,
    bankDepositPostedAt: null,
    isPixChave: false,
    hasUniqueCents: false,
    hasProof: false,
    proofHashes: [],
    clientDocTag: null,
    ...over,
  };
}

function line(over: Partial<PixReconLine> & { id: string; amountCents: number }): PixReconLine {
  return {
    postedDate: "2026-12-24",
    postedTime: "10:05",
    payerName: "MARIA SILVA",
    payerDocTag: null,
    payerDocument: null,
    ...over,
    id: `bmcp:${over.id}`,
  };
}

function base(over: Partial<PixReconInput>): PixReconInput {
  return {
    fromYmd: "2026-12-18",
    toYmd: "2026-12-24",
    orders: [],
    lines: [],
    applied: [],
    ...over,
  };
}

function deposit(over: Partial<PixReconDeposit> & { orderId: string; fitid: string; amountCents: number }): PixReconDeposit {
  return {
    orderNumber: Number(over.orderId.replace(/\D/g, "")) || null,
    createdAt: "2026-12-24T13:00:00.000Z",
    postedAt: "2026-12-24",
    payerName: "MARIA SILVA",
    ...over,
  };
}

test("depósito 100% gravado com o valor do pedido = conferido", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74001, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:x", bankDepositAmountCents: 74001 })],
  }));
  assert.equal(r.items[0]!.status, "conferido");
  assert.equal(r.items[0]!.line?.source, "banco_mcp");
  assert.equal(r.totals.conferidoCents, 74001);
  assert.equal(r.totals.ordersCents, 74001);
});

test("depósito gravado com outro valor = divergente", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, bankDepositMatchStatus: "ok", bankDepositFitid: "OFX123", bankDepositAmountCents: 70000 })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.equal(r.items[0]!.line?.source, "ofx");
});

test("sem Pix no extrato = pendente; com comprovante anexado o motivo diz isso", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000 }),
      order({ id: "o2", totalCents: 76000, clientName: "Ana Souza", hasProof: true, proofHashes: ["h2"], paymentStatus: "completed" }),
    ],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "pendente");
  assert.equal(byId.get("o2")!.status, "pendente");
  assert.match(byId.get("o2")!.reason, /Comprovante anexado/);
  assert.equal(r.totals.pendenteCents, 151000);
});

test("mesmo comprovante em dois pedidos: o mais novo é duplicado", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000, proofHashes: ["abc"], hasProof: true, createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 75000, proofHashes: ["abc"], hasProof: true, clientName: "Ana Souza" }),
    ],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "pendente");
  assert.equal(byId.get("o2")!.status, "duplicado");
  assert.match(byId.get("o2")!.reason, /pedido #1/);
});

test("mesmo Pix gravado por OFX e Banco MCP em dois pedidos: o mais novo é duplicado", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 5001, createdAt: "2026-12-23T13:00:00.000Z", bankDepositMatchStatus: "ok", bankDepositFitid: "OFX9", bankDepositAmountCents: 5001 }),
      order({ id: "o2", totalCents: 5001, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:z", bankDepositAmountCents: 5001 }),
    ],
    applied: [
      deposit({ orderId: "o1", fitid: "OFX9", amountCents: 5001, createdAt: "2026-12-23T13:00:00.000Z" }),
      deposit({ orderId: "o2", fitid: "bmcp:z", amountCents: 5001 }),
    ],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "conferido");
  assert.equal(byId.get("o2")!.status, "duplicado");
});

test("Pix com nome e valor do pedido sem depósito gravado = divergente (não confirma sozinho)", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000 })],
    lines: [line({ id: "a", amountCents: 74000 })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.match(r.items[0]!.reason, /nome e o valor/);
  assert.equal(r.unidentified.length, 0);
});

test("Pix pela chave: o valor exato basta, mesmo com outro nome", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74001, isPixChave: true, hasUniqueCents: true })],
    lines: [line({ id: "a", amountCents: 74001, payerName: "JOAO PEREIRA" })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.match(r.items[0]!.reason, /valor exato/);
  assert.equal(r.unidentified.length, 0);
});

test("Pix com nome do cliente e valor menor = pagamento parcial", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000 })],
    lines: [line({ id: "a", amountCents: 40000 })],
  }));
  assert.equal(r.items[0]!.status, "parcial");
  assert.match(r.items[0]!.reason, /faltam R\$ 340,00/);
});

test("Pix com nome do cliente e valor maior = divergente", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000 })],
    lines: [line({ id: "a", amountCents: 80000 })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
});

test("mesmo valor com outro nome: centavos pares avisam que pode ser da Yuri", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 74000 }),
      order({ id: "o2", totalCents: 74001, clientName: "Ana Souza" }),
    ],
    lines: [
      line({ id: "a", amountCents: 74000, payerName: "JOAO PEREIRA" }),
      line({ id: "b", amountCents: 74001, payerName: "JOAO PEREIRA" }),
    ],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "divergente");
  assert.match(byId.get("o1")!.reason, /ou da Yuri/);
  assert.equal(byId.get("o2")!.status, "divergente");
  assert.doesNotMatch(byId.get("o2")!.reason, /Yuri/);
});

test("Pix já gravado (mesmo FITID) não aparece como livre nem não identificado", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74001, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:a", bankDepositAmountCents: 74001 })],
    lines: [line({ id: "a", amountCents: 74001 })],
    applied: [deposit({ orderId: "o1", fitid: "bmcp:a", amountCents: 74001 })],
  }));
  assert.equal(r.items[0]!.status, "conferido");
  assert.equal(r.unidentified.length, 0);
});

test("Pix já gravado pelo OFX (outro FITID, mesmo valor/dia/nome) sai do jogo", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 9001, bankDepositMatchStatus: "ok", bankDepositFitid: "OFX1", bankDepositAmountCents: 9001 }),
    ],
    lines: [line({ id: "a", amountCents: 9001, payerName: "MARIA S" })],
    applied: [deposit({ orderId: "o1", fitid: "OFX1", amountCents: 9001, payerName: "MARIA SILVA" })],
  }));
  assert.equal(r.unidentified.length, 0);
});

test("não identificado: só centavos ímpares (pares são da Yuri)", () => {
  const r = buildPixReconciliation(base({
    lines: [
      line({ id: "a", amountCents: 12345, payerName: "FULANO TAL" }),
      line({ id: "b", amountCents: 12346, payerName: "CICLANO TAL" }),
    ],
  }));
  assert.deepEqual(r.unidentified.map((u) => u.lineId), ["bmcp:a"]);
  assert.equal(r.totals.unidentifiedCents, 12345);
});

test("não identificado: fora do período não entra", () => {
  const r = buildPixReconciliation(base({
    lines: [line({ id: "a", amountCents: 12345, postedDate: "2026-12-10" })],
  }));
  assert.equal(r.unidentified.length, 0);
});

test("Pix fora da janela do pedido (mais de 5 dias depois) não conta pro pedido", () => {
  const r = buildPixReconciliation(base({
    fromYmd: "2026-12-10",
    toYmd: "2026-12-24",
    orders: [order({ id: "o1", totalCents: 74001, createdAt: "2026-12-10T13:00:00.000Z" })],
    lines: [line({ id: "a", amountCents: 74001, postedDate: "2026-12-20" })],
  }));
  assert.equal(r.items[0]!.status, "pendente");
  assert.equal(r.unidentified.length, 1);
});

test("um Pix livre vira sugestão de um pedido só (o mais antigo)", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 5001, clientName: "Ana Souza", createdAt: "2026-12-23T10:00:00.000Z" }),
      order({ id: "o2", totalCents: 5001, clientName: "Bia Lima", createdAt: "2026-12-24T10:00:00.000Z" }),
    ],
    lines: [line({ id: "a", amountCents: 5001, payerName: "JOAO PEREIRA" })],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "divergente");
  assert.equal(byId.get("o2")!.status, "pendente");
});

test("Pix com o nome de outro cliente com pedido não vira sugestão de terceiro", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 5001, clientName: "Ana Souza", createdAt: "2026-12-23T10:00:00.000Z" }),
      order({ id: "o2", totalCents: 9001, clientName: "Bia Lima", createdAt: "2026-12-24T10:00:00.000Z" }),
    ],
    lines: [line({ id: "a", amountCents: 5001, payerName: "BIA LIMA" })],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "pendente");
  assert.equal(byId.get("o2")!.status, "parcial");
});

test("pedido de antes do período fica fora da lista mas segura o Pix dele", () => {
  const r = buildPixReconciliation(base({
    fromYmd: "2026-12-24",
    toYmd: "2026-12-24",
    orders: [order({ id: "o1", totalCents: 5001, createdAt: "2026-12-22T13:00:00.000Z" })],
    lines: [line({ id: "a", amountCents: 5001, payerName: "JOAO PEREIRA" })],
  }));
  assert.equal(r.items.length, 0);
  assert.equal(r.unidentified.length, 0);
});

test("totais e contagens por status", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 1001, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:x", bankDepositAmountCents: 1001 }),
      order({ id: "o2", totalCents: 2001, clientName: "Ana Souza" }),
      order({ id: "o3", totalCents: 3001, clientName: "Bia Lima" }),
    ],
    lines: [line({ id: "a", amountCents: 1000, payerName: "BIA LIMA" })],
  }));
  assert.equal(r.totals.counts.total, 3);
  assert.equal(r.totals.counts.conferido, 1);
  assert.equal(r.totals.counts.pendente, 1);
  assert.equal(r.totals.counts.parcial, 1);
  assert.equal(r.totals.ordersCents, 6003);
  assert.equal(r.totals.revisarCents, 3001);
});

test("payerNameMatches: primeiro nome e um sobrenome", () => {
  assert.equal(payerNameMatches("Maria da Silva", "MARIA SILVA"), true);
  assert.equal(payerNameMatches("Maria Silva", "MARIA SOUZA"), false);
  assert.equal(payerNameMatches("Maria", "MARIA SOUZA"), true);
  assert.equal(payerNameMatches("Maria Silva", null), false);
});

test("linesFromBancoMcpTransactions: Pix recebido com hora de Brasília, sem duplicar", () => {
  const raw = {
    id: "p1",
    providerId: "inter-1",
    type: "CREDIT",
    operationType: "PIX",
    status: "POSTED",
    amount: 84.31,
    date: "2026-12-24T13:05:00.000Z",
    paymentData: { payer: { name: "Maria Silva" } },
  };
  const lines = linesFromBancoMcpTransactions([
    raw,
    raw,
    { ...raw, id: "p2", providerId: "inter-2", date: "2026-12-24T00:00:00.000Z" },
    { ...raw, id: "p3", providerId: "inter-3", type: "DEBIT" },
  ]);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.amountCents, 8431);
  assert.equal(lines[0]!.postedDate, "2026-12-24");
  assert.equal(lines[0]!.postedTime, "10:05");
  assert.equal(lines[0]!.payerName, "Maria Silva");
  assert.match(lines[0]!.id, /^bmcp:/);
  assert.equal(lines[1]!.postedTime, null);
});

const PEPPER = Buffer.alloc(32, 7);
const tag = (doc: string) => documentTag(doc, PEPPER);

test("documentTag: CPF/CNPJ completo vira chave; mascarado, curto ou repetido não", () => {
  assert.equal(tag("123.456.789-09"), tag("12345678909"));
  assert.ok(tag("12.345.678/0001-90"));
  assert.notEqual(tag("12345678909"), tag("12345678900"));
  assert.equal(tag("***.456.789-**"), null);
  assert.equal(tag("123456"), null);
  assert.equal(tag("000.000.000-00"), null);
  assert.equal(tag(""), null);
  assert.doesNotMatch(String(tag("12345678909")), /12345678909/);
});

test("CPF do pagador igual ao do pedido: conta como o cliente mesmo com outro nome", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, clientDocTag: tag("123.456.789-09") })],
    lines: [line({ id: "a", amountCents: 40000, payerName: "EMPRESA XPTO LTDA", payerDocTag: tag("12345678909") })],
  }));
  assert.equal(r.items[0]!.status, "parcial");
  assert.match(r.items[0]!.reason, /com o CPF do cliente/);
  assert.equal(r.unidentified.length, 0);
});

test("CPF e valor do pedido sem depósito gravado = divergente que diz CPF", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, clientDocTag: tag("12345678909") })],
    lines: [line({ id: "a", amountCents: 74000, payerName: "JOAO PEREIRA", payerDocTag: tag("12345678909") })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.match(r.items[0]!.reason, /Pix com o CPF e o valor do pedido/);
});

test("CPF diferente não junta Pix e pedido", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, clientDocTag: tag("12345678909") })],
    lines: [line({ id: "a", amountCents: 40001, payerName: "JOAO PEREIRA", payerDocTag: tag("98765432100") })],
  }));
  assert.equal(r.items[0]!.status, "pendente");
  assert.equal(r.unidentified.length, 1);
});

test("CPF de outro cliente com pedido: o Pix não vira sugestão de terceiro", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 5001, clientName: "Ana Souza", createdAt: "2026-12-23T10:00:00.000Z" }),
      order({ id: "o2", totalCents: 9001, clientName: "Bia Lima", clientDocTag: tag("12345678909") }),
    ],
    lines: [line({ id: "a", amountCents: 5001, payerName: "OUTRO NOME", payerDocTag: tag("12345678909") })],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "pendente");
  assert.equal(byId.get("o2")!.status, "parcial");
});

test("tela: CPF do pagador aparece; chave de comparação não", () => {
  const docTag = tag("12345678909")!;
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, clientDocTag: docTag })],
    lines: [
      line({ id: "a", amountCents: 74000, payerDocTag: docTag, payerDocument: "123.456.789-09" }),
      line({ id: "b", amountCents: 12345, payerName: "FULANO", payerDocTag: tag("98765432100"), payerDocument: "987.654.321-00" }),
    ],
  }));
  assert.equal(r.items[0]!.line?.payerDocument, "123.456.789-09");
  assert.equal(r.unidentified[0]!.payerDocument, "987.654.321-00");
  const json = JSON.stringify(r);
  assert.equal(json.includes(docTag), false);
  assert.doesNotMatch(json, /DocTag/);
});

test("depósito gravado não traz CPF (só o Pix lido do Banco MCP)", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 1001, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:x", bankDepositAmountCents: 1001 })],
  }));
  assert.equal(r.items[0]!.line?.payerDocument, null);
});

test("displayDocument: formata CPF/CNPJ; mascarado fica como veio", () => {
  assert.equal(displayDocument("12345678909"), "123.456.789-09");
  assert.equal(displayDocument("12345678000190"), "12.345.678/0001-90");
  assert.equal(displayDocument("***.456.789-**"), "***.456.789-**");
  assert.equal(displayDocument("xxx.456.789-xx"), "***.456.789-**");
  assert.equal(displayDocument("123"), null);
  assert.equal(displayDocument("<b>123.456.789-09</b>"), "123.456.789-09");
  assert.equal(displayDocument("<b>***.456.789-**</b>"), null);
  assert.equal(displayDocument(null), null);
});

test("linesFromBancoMcpTransactions: CPF do pagador vira a mesma chave do pedido", () => {
  const lines = linesFromBancoMcpTransactions([{
    id: "p1",
    providerId: "inter-9",
    type: "CREDIT",
    operationType: "PIX",
    status: "POSTED",
    amount: 10.01,
    date: "2026-12-24T13:05:00.000Z",
    paymentData: { payer: { name: "Maria Silva", documentNumber: { type: "CPF", value: "123.456.789-09" } } },
  }], PEPPER);
  assert.equal(lines[0]!.payerDocTag, tag("12345678909"));
  assert.equal(lines[0]!.payerDocument, "123.456.789-09");
});

test("comprovante antigo (proof_urls) repetido em outro pedido também é duplicado", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000, proofHashes: ["novo1", "velho"], hasProof: true, createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 75000, proofHashes: ["novo2", "velho"], hasProof: true, clientName: "Ana Souza" }),
    ],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o1")!.status, "pendente");
  assert.equal(byId.get("o2")!.status, "duplicado");
});

test("depósito com valor diferente: o outro Pix do cliente aparece no pedido", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 10000, bankDepositMatchStatus: "ok", bankDepositFitid: "OFX1", bankDepositAmountCents: 6000 })],
    lines: [line({ id: "a", amountCents: 4000 })],
    applied: [deposit({ orderId: "o1", fitid: "OFX1", amountCents: 6000, payerName: "OUTRO PAGADOR" })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.match(r.items[0]!.reason, /Depósito gravado de R\$ 60,00 e mais um Pix de R\$ 40,00 com o nome do cliente: somados dão o valor do pedido/);
  assert.equal(r.items[0]!.line?.amountCents, 4000);
  assert.equal(r.unidentified.length, 0);
});

test("depósito com valor diferente sem outro Pix do cliente continua só divergente", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 10000, bankDepositMatchStatus: "ok", bankDepositFitid: "OFX1", bankDepositAmountCents: 6000 })],
    lines: [line({ id: "a", amountCents: 4001, payerName: "JOAO PEREIRA" })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.match(r.items[0]!.reason, /valor diferente \(R\$ 60,00\)/);
  assert.equal(r.unidentified.length, 1);
});

test("vários Pix exatos no Pix pela chave: mostra o do nome do cliente; o outro vai pra não identificado", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 7001, isPixChave: true, hasUniqueCents: true })],
    lines: [
      line({ id: "a", amountCents: 7001, payerName: "JOAO PEREIRA", postedTime: "09:00" }),
      line({ id: "b", amountCents: 7001, payerName: "MARIA SILVA", postedTime: "10:00" }),
    ],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.equal(r.items[0]!.line?.payerName, "MARIA SILVA");
  assert.match(r.items[0]!.reason, /Há 2 Pix com o valor do pedido \(um com o nome do cliente\)/);
  // O outro Pix exato é deste pedido (centavos de identificação): não vira "sem pedido".
  assert.equal(r.unidentified.length, 0);
});

test("depósito com valor diferente: outro pedido do mesmo cliente não leva o Pix que completa", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 5000, createdAt: "2026-12-22T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 10000, createdAt: "2026-12-23T13:00:00.000Z", bankDepositMatchStatus: "ok", bankDepositFitid: "OFX1", bankDepositAmountCents: 6000 }),
    ],
    lines: [line({ id: "a", amountCents: 4000 })],
    applied: [deposit({ orderId: "o2", fitid: "OFX1", amountCents: 6000, payerName: "OUTRO PAGADOR" })],
  }));
  const byId = new Map(r.items.map((i) => [i.orderId, i]));
  assert.equal(byId.get("o2")!.line?.amountCents, 4000);
  assert.match(byId.get("o2")!.reason, /somados dão o valor do pedido/);
  assert.equal(byId.get("o1")!.status, "pendente");
});

test("depósito com valor diferente e Pix exato pela chave: o Pix aparece no pedido, não em não identificados", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 7001, isPixChave: true, hasUniqueCents: true, bankDepositMatchStatus: "ok", bankDepositFitid: "OFX1", bankDepositAmountCents: 5000 })],
    lines: [line({ id: "a", amountCents: 7001, payerName: "JOAO PEREIRA" })],
    applied: [deposit({ orderId: "o1", fitid: "OFX1", amountCents: 5000, payerName: "OUTRO PAGADOR" })],
  }));
  assert.equal(r.items[0]!.line?.amountCents, 7001);
  assert.match(r.items[0]!.reason, /com o valor exato do pedido: o depósito gravado não é esse/);
  assert.equal(r.unidentified.length, 0);
});
