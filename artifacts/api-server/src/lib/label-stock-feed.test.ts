import assert from "node:assert/strict";
import test from "node:test";

import {
  decideLabelStockWrite,
  getLabelStockSyncToken,
  inspectLabelStock,
  labelStockAuthStatus,
  labelAccountPool,
  labelStockCode,
  legacyFozExitNet,
  parseLabelStockResult,
  yuryFozDebitedLabelId,
  publishLabelProducts,
  readLabelStockCredential,
  type LabelStockSource,
} from "./label-stock-feed";

const yuryProducts = [
  { productId: "y-tg", productName: "TG Tirzepatida" },
  { productId: "y-reto", productName: "Retatrutida" },
];

function source(overrides: Partial<LabelStockSource> = {}): LabelStockSource {
  return {
    labelId: "pkg-1",
    orderNumber: 2401,
    customerName: "Ana",
    orderStatus: "paid",
    pool: "motoboy",
    reserved: false,
    waived: false,
    labelUrl: "https://labels.example/1.pdf",
    envioecomStatus: "Etiqueta gerada",
    barcode: "888031000015326",
    items: [{ productId: null, productName: "T.G Tirzepatida", quantity: 2 }],
    yuryProducts,
    ...overrides,
  };
}

test("lista só etiqueta pronta de Motoboy, Minas ou Santa Catarina", () => {
  const ready = inspectLabelStock(source()).published;
  assert.ok(ready);
  assert.equal(ready.warehouse, "motoboy");
  assert.equal(ready.orderNumber, 2401);
  assert.equal(ready.customerName, "Ana");
  assert.equal(ready.status, "Etiqueta gerada");
  assert.equal(ready.code, "888031000015326");
  assert.deepEqual(ready.products, [{ productId: "y-tg", name: "TG Tirzepatida", quantity: 2 }]);

  assert.equal(inspectLabelStock(source({ pool: "minas" })).published?.warehouse, "minas");
  assert.equal(inspectLabelStock(source({ pool: "santa_catarina" })).published?.warehouse, "santa_catarina");
  assert.equal(inspectLabelStock(source({ pool: "loja" })).published?.warehouse, "loja", "Fóz entra no Fóz da Yuri");
  assert.equal(inspectLabelStock(source({ pool: "sao paulo" })).published, null);
  assert.equal(inspectLabelStock(source({ pool: "motoboy", shippingType: "São Paulo" })).published?.warehouse, "motoboy");
});

test("cancelada, sem etiqueta, já baixada ou saída sem abater fica de fora", () => {
  assert.equal(inspectLabelStock(source({ orderStatus: "cancelled" })).published, null);
  assert.equal(inspectLabelStock(source({
    labelUrl: null,
    envioecomStatus: "Envio criado",
  })).published, null);
  assert.equal(inspectLabelStock(source({ envioecomStatus: "Cancelado" })).published, null);
  assert.equal(inspectLabelStock(source({ reserved: true })).published, null);
  assert.equal(inspectLabelStock(source({ exitedPools: "motoboy" })).published, null);
  assert.equal(inspectLabelStock(source({ waived: true })).published, null);
});

test("código provisório EC não entra; o productId sem par na Yury fica vazio", () => {
  assert.equal(labelStockCode({
    barcode: "EC12345",
    trackingKey: "BR123456789BR",
    manualCode: "AA123456789BR",
  }), "BR123456789BR");
  assert.deepEqual(publishLabelProducts([
    { productId: "y-reto", productName: "outro nome", quantity: 1 },
    { productId: null, productName: "Sem cadastro", quantity: 3 },
  ], yuryProducts), [
    { productId: "y-reto", name: "Retatrutida", quantity: 1 },
    { productId: null, name: "Sem cadastro", quantity: 3 },
  ]);
});

test("baixou_estoque e saiu_sem_abater não se substituem, e a baixa não chama o exit", () => {
  const open = inspectLabelStock(source());
  const debited = decideLabelStockWrite({
    closure: open.closure,
    published: open.published,
    result: "baixou_estoque",
  });
  assert.equal(debited.http, 200);
  assert.equal(debited.alreadyApplied, false);
  if (debited.http === 200 && !debited.alreadyApplied) {
    assert.equal(debited.callsYuryExit, false);
  }

  const again = decideLabelStockWrite({
    closure: "baixou_estoque",
    published: null,
    result: "baixou_estoque",
  });
  assert.deepEqual(again, { http: 200, alreadyApplied: true });

  const conflict = decideLabelStockWrite({
    closure: "baixou_estoque",
    published: null,
    result: "saiu_sem_abater",
  });
  assert.deepEqual(conflict, { http: 409, code: "RESULT_CONFLICT" });

  const missing = decideLabelStockWrite({
    closure: null,
    published: null,
    result: "saiu_sem_abater",
  });
  assert.deepEqual(missing, { http: 404, code: "LABEL_NOT_FOUND" });
  assert.equal(parseLabelStockResult("baixou_estoque"), "baixou_estoque");
  assert.equal(parseLabelStockResult("pedido"), null);
});

test("token da lista é o LABEL_STOCK_SYNC_TOKEN", () => {
  const prev = process.env.LABEL_STOCK_SYNC_TOKEN;
  delete process.env.LABEL_STOCK_SYNC_TOKEN;
  assert.equal(labelStockAuthStatus("x", getLabelStockSyncToken()), 503);
  process.env.LABEL_STOCK_SYNC_TOKEN = "segredo";
  assert.equal(labelStockAuthStatus("", getLabelStockSyncToken()), 401);
  assert.equal(labelStockAuthStatus("outro", getLabelStockSyncToken()), 401);
  assert.equal(labelStockAuthStatus("segredo", getLabelStockSyncToken()), 200);
  assert.equal(readLabelStockCredential("Bearer segredo", ""), "segredo");
  assert.equal(readLabelStockCredential("", "segredo"), "segredo");
  if (prev == null) delete process.env.LABEL_STOCK_SYNC_TOKEN;
  else process.env.LABEL_STOCK_SYNC_TOKEN = prev;
});

test("etiqueta de conta São Paulo, Minas ou Santa Catarina entra mesmo com o pedido em Fóz", () => {
  assert.equal(labelAccountPool("env", "São Paulo"), "motoboy");
  assert.equal(labelAccountPool("env", null), "motoboy");
  assert.equal(labelAccountPool("x1", "Conta SP"), "motoboy");
  assert.equal(labelAccountPool("x2", "Minas Gerais"), "minas");
  assert.equal(labelAccountPool("x3", "Estoque MG"), "minas");
  assert.equal(labelAccountPool("x4", "Santa Catarina"), "santa_catarina");
  assert.equal(labelAccountPool("tenant", "Conta da loja"), null, "nome sem estoque não é adivinhado (fica em Fóz)");
  assert.equal(labelAccountPool("x5", ""), null);

  const sp = inspectLabelStock(source({
    pool: "",
    shippingType: "PAC",
    envioecomAccountId: "env",
    envioecomAccountName: "São Paulo",
  })).published;
  assert.ok(sp);
  assert.equal(sp.warehouse, "motoboy", "São Paulo abate o saldo Motoboy");
  assert.equal(sp.lane, "sao_paulo");

  const fozPackage = inspectLabelStock(source({
    pool: "loja",
    envioecomAccountId: "x2",
    envioecomAccountName: "Minas",
  })).published;
  assert.equal(fozPackage?.warehouse, "minas");
  assert.equal(fozPackage?.lane, "minas");

  assert.equal(inspectLabelStock(source({
    pool: "loja",
    envioecomAccountId: "x4",
    envioecomAccountName: "Santa Catarina",
  })).published?.lane, "santa_catarina");

  // Pool explícito da Yury vence a conta.
  assert.equal(inspectLabelStock(source({
    pool: "minas",
    envioecomAccountId: "env",
    envioecomAccountName: "São Paulo",
  })).published?.warehouse, "minas");

  // Sem etiqueta e sem enviado não entra, mesmo com conta.
  assert.equal(inspectLabelStock(source({
    pool: "loja",
    labelUrl: null,
    envioecomStatus: "Envio criado",
    envioecomAccountId: "env",
    envioecomAccountName: "São Paulo",
  })).published, null);
});

test("pedido de Fóz entra na aba Fóz da Yuri; a baixa do Fóz da KA não fecha a linha", () => {
  const foz = { pool: "", shippingType: "SEDEX", envioecomAccountId: "tenant", envioecomAccountName: "Conta da loja" };
  const open = inspectLabelStock(source(foz));
  assert.equal(open.published?.warehouse, "loja");
  assert.equal(open.published?.lane, "loja");
  assert.equal(open.via, "foz");

  // A KA já abateu o Fóz dela: continua na fila da Yuri (é outro saldo).
  assert.equal(inspectLabelStock(source({ ...foz, exitedPools: "loja" })).published?.warehouse, "loja");
  assert.equal(inspectLabelStock(source({ pool: "loja", reserved: true })).published?.warehouse, "loja", "pacote de Fóz reservado na KA");
  // Pedido etiquetado por São Paulo mas que a KA baixou em Fóz: vale o que a KA registrou.
  const spButFoz = { pool: "", shippingType: "PAC", envioecomAccountId: "env", envioecomAccountName: "São Paulo" };
  assert.equal(inspectLabelStock(source({ ...spButFoz, exitedPools: "loja" })).published?.warehouse, "loja");
  assert.equal(inspectLabelStock(source({ ...spButFoz, legacyFozExit: true })).published?.warehouse, "loja");
  assert.equal(inspectLabelStock(source(spButFoz)).published?.lane, "sao_paulo");

  // Fecha só pela decisão da Yuri.
  assert.equal(inspectLabelStock(source({ ...foz, yuryFozDebited: true })).closure, "baixou_estoque");
  assert.equal(inspectLabelStock(source({ ...foz, yuryFozDebited: true })).published, null);
  assert.equal(inspectLabelStock(source({ ...foz, waived: true })).closure, "saiu_sem_abater");
  assert.equal(inspectLabelStock(source({ ...foz, orderStatus: "cancelled" })).published, null);
  // Saída direta de estoque da Yuri (pedido trocado de estoque) segue fechada.
  assert.equal(inspectLabelStock(source({ ...foz, exitedPools: "motoboy" })).published, null);

  // Fóz sem etiqueta entra quando enviado (retirada, entrega local).
  const noLabel = { pool: "", shippingType: "Retirada", labelUrl: null, envioecomStatus: null, barcode: null };
  assert.equal(inspectLabelStock(source(noLabel)).published, null);
  assert.equal(inspectLabelStock(source({ ...noLabel, enviado: true })).published?.warehouse, "loja");
  assert.equal(inspectLabelStock(source({ ...noLabel, enviado: true })).published?.status, "Enviado");

  // Estoque desconhecido continua de fora.
  assert.equal(inspectLabelStock(source({ pool: "sao paulo" })).published, null);

  assert.equal(yuryFozDebitedLabelId("label_stock_exited", { labelId: "o1", result: "baixou_estoque", warehouse: "loja" }), "o1");
  assert.equal(yuryFozDebitedLabelId("label_stock_exited", JSON.stringify({ labelId: "o2", result: "baixou_estoque", warehouse: "loja" })), "o2");
  assert.equal(yuryFozDebitedLabelId("label_stock_exited", { labelId: "o3", result: "baixou_estoque", warehouse: "motoboy" }), null);
  assert.equal(yuryFozDebitedLabelId("label_stock_waived", { labelId: "o4", result: "saiu_sem_abater", warehouse: "loja" }), null);

  assert.equal(legacyFozExitNet([
    { type: "exit", reason: "Saída por envio do pedido #10", quantity: -2 },
  ]), -2);
  assert.equal(legacyFozExitNet([
    { type: "exit", reason: "Saída por envio do pedido #10", quantity: -2 },
    { type: "entry", reason: "Estorno de saída do pedido #10", quantity: 2 },
  ]), 0);
  assert.equal(legacyFozExitNet([{ type: "exit", reason: "Ajuste", quantity: -5 }]), 0);
});

test("motoboy marcado como enviado sem baixa entra sem etiqueta, na aba Motoboy", () => {
  const motoboy = {
    pool: "",
    shippingType: "Motoboy",
    labelUrl: null,
    envioecomStatus: null,
    barcode: null,
  };
  assert.equal(inspectLabelStock(source(motoboy)).published, null, "não enviado ainda");
  const sent = inspectLabelStock(source({ ...motoboy, enviado: true })).published;
  assert.ok(sent);
  assert.equal(sent.warehouse, "motoboy");
  assert.equal(sent.lane, "motoboy");
  assert.equal(sent.status, "Enviado");
  assert.equal(inspectLabelStock(source({ ...motoboy, enviado: true, exitedPools: "motoboy" })).published, null);
  assert.equal(inspectLabelStock(source({ ...motoboy, enviado: true, reserved: true })).published, null);
  assert.equal(inspectLabelStock(source({ ...motoboy, enviado: true, orderStatus: "cancelled" })).published, null);

  // Pacote motoboy enviado sem baixa.
  assert.equal(inspectLabelStock(source({ pool: "motoboy", shippingType: "Motoboy", labelUrl: null, envioecomStatus: null, enviado: true })).published?.lane, "motoboy");
  // Enviado sem etiqueta de Minas/Santa Catarina continua de fora (precisa da etiqueta, como antes).
  assert.equal(inspectLabelStock(source({ pool: "minas", labelUrl: null, envioecomStatus: null, enviado: true })).published, null);
  // Motoboy com etiqueta de Correios vai para São Paulo; entrega de motoboy com etiqueta fica em Motoboy.
  assert.equal(inspectLabelStock(source({ pool: "motoboy", shippingType: "SEDEX" })).published?.lane, "sao_paulo");
  assert.equal(inspectLabelStock(source({ pool: "motoboy", shippingType: "Motoboy" })).published?.lane, "motoboy");
});
