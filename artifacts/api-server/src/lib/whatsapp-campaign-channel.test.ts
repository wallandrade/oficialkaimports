import assert from "node:assert/strict";
import test from "node:test";
import {
  campaignChannelList,
  campaignConnectionDecision,
  readZapiDevicePhone,
  resetCampaignChannelCache,
  resolveCampaignChannelPhone,
} from "./whatsapp-campaign-channel";

const ENV = {
  ZAPI_MAIN_INSTANCE_ID: "main-inst",
  ZAPI_MAIN_TOKEN: "main-tok",
  ZAPI_CLIENT_TOKEN: "cli",
  ZAPI_KA_BOT_INSTANCE_ID: "ka-inst",
  ZAPI_KA_BOT_TOKEN: "ka-tok",
};

test("status desconectado pausa; timeout fica desconhecido", () => {
  assert.equal(campaignConnectionDecision({
    lookupOk: true,
    connected: false,
  }).state, "disconnected");
  assert.equal(campaignConnectionDecision({
    lookupOk: false,
    connected: null,
    error: "timeout",
  }).state, "unknown");
  assert.equal(campaignConnectionDecision({
    lookupOk: true,
    connected: true,
  }).state, "connected");
});

test("telefone do device sem o 9 vira a forma com 9", () => {
  assert.equal(readZapiDevicePhone({ phone: "553592119139" }), "5535992119139");
  assert.equal(readZapiDevicePhone({ phone: "5535992119139" }), "5535992119139");
});

test("lista do Principal usa o número da Z-API e cai no conhecido se a consulta falha", async () => {
  resetCampaignChannelCache();
  const live = await resolveCampaignChannelPhone("main", {
    env: ENV,
    now: 1,
    fetchImpl: async () => new Response(JSON.stringify({ phone: "553592119139" }), { status: 200 }),
  });
  assert.equal(live, "5535992119139");

  resetCampaignChannelCache();
  const fallback = await resolveCampaignChannelPhone("main", {
    env: ENV,
    now: 2,
    timeoutMs: 200,
    fetchImpl: async () => {
      throw new Error("rede");
    },
  });
  assert.equal(fallback, "5535992119139");
});

test("consulta lenta da Z-API não impede o rótulo do canal", async () => {
  resetCampaignChannelCache();
  const started = Date.now();
  const channels = await campaignChannelList({
    env: ENV,
    now: 3,
    fetchImpl: (_url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    }),
  });
  assert.equal(Date.now() - started < 4_000, true);
  const main = channels.find((channel) => channel.key === "main");
  assert.equal(main?.label, "Principal (35 99211-9139)");
});
