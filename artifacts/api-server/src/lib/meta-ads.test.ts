import assert from "node:assert/strict";
import test from "node:test";

import {
  buildMetaAdsSyncPlan,
  directMetaAdsExpenseId,
  eachCalendarDay,
  legacyYuryMetaAdsExpenseId,
  loadMetaDailySpend,
  marketingSpendJob,
  maskMetaAdAccountId,
  metaAdsManualEditConflict,
  metaAdsNote,
  metaAdsSyncWindow,
  metaInsightsUrl,
  normalizeMetaAdAccountId,
  parseMetaInsightRows,
  parseSpendAmount,
  pullMetaAdsSpend,
  readMetaAdsSettings,
  redactMetaSecret,
  safeMetaNextUrl,
  saoPauloCalendarDay,
  yuryMetaAdsPullEnabled,
  type MetaAdsExistingExpense,
  type MetaFetch,
} from "./meta-ads";

const ACCOUNT = "1521206119841614";
const TOKEN = "EAAG-token-secreto-que-nao-pode-aparecer-no-log";

function settings(extra: NodeJS.ProcessEnv = {}) {
  return readMetaAdsSettings({
    META_ADS_ACCESS_TOKEN: TOKEN,
    META_ADS_ACCOUNT_ID: `act_${ACCOUNT}`,
    ...extra,
  });
}

function row(partial: Partial<MetaAdsExistingExpense> & Pick<MetaAdsExistingExpense, "id">): MetaAdsExistingExpense {
  const start = new Date("2026-11-01T03:00:00.000Z");
  const end = new Date("2026-11-02T02:59:59.000Z");
  return {
    tenantId: "tenant_loja1",
    sellerCode: null,
    amount: "8.50",
    channel: "Facebook",
    note: metaAdsNote(ACCOUNT, "C2"),
    expenseStartDate: start,
    expenseEndDate: end,
    ...partial,
  };
}

test("conta act_ vira só os dígitos e a conta no log fica mascarada", () => {
  assert.equal(normalizeMetaAdAccountId(" act_1521206119841614 "), ACCOUNT);
  assert.equal(normalizeMetaAdAccountId(ACCOUNT), ACCOUNT);
  assert.equal(normalizeMetaAdAccountId("act_abc"), null);
  assert.equal(normalizeMetaAdAccountId(""), null);
  assert.equal(maskMetaAdAccountId(ACCOUNT), "act_••••1614");
  assert.equal(directMetaAdsExpenseId(ACCOUNT, "2026-11-01"), `meta-ads-${ACCOUNT}-2026-11-01`);
});

test("janela inclui o dia de hoje em America/Sao_Paulo e corta em 31", () => {
  assert.deepEqual(metaAdsSyncWindow("2026-11-01", 7), { since: "2026-10-26", until: "2026-11-01" });
  assert.deepEqual(metaAdsSyncWindow("2026-11-01", 1), { since: "2026-11-01", until: "2026-11-01" });
  assert.equal(eachCalendarDay("2026-10-26", "2026-11-01").length, 7);
  assert.equal(eachCalendarDay("2026-01-01", "2026-12-31").length, 31);
  assert.equal(saoPauloCalendarDay(new Date("2026-11-01T02:30:00.000Z")), "2026-10-31");
  assert.equal(saoPauloCalendarDay(new Date("2026-11-01T03:00:00.000Z")), "2026-11-01");

  const ready = settings({
    META_ADS_LOOKBACK_DAYS: "3",
    META_ADS_SYNC_INTERVAL_MS: String(15 * 60 * 1000),
    META_ADS_AUTO_SYNC: "0",
  });
  assert.equal(ready.configured, true);
  assert.equal(ready.autoSync, false);
  assert.equal(ready.accountId, ACCOUNT);
  assert.equal(ready.lookbackDays, 3);
  assert.equal(ready.intervalMs, 15 * 60 * 1000);
  assert.equal(settings({ META_ADS_LOOKBACK_DAYS: "0" }).lookbackDays, 7);
  assert.equal(settings({ META_ADS_LOOKBACK_DAYS: "99" }).lookbackDays, 31);
  assert.equal(settings({ META_ADS_SYNC_INTERVAL_MS: String(14 * 60 * 1000) }).intervalMs, 60 * 60 * 1000);
  assert.equal(readMetaAdsSettings({}).configured, false);
  assert.equal(readMetaAdsSettings({ META_ADS_ACCESS_TOKEN: "curto", META_ADS_ACCOUNT_ID: ACCOUNT }).configured, false);
});

test("com a Meta configurada o pull da Yury não entra, mesmo com o automático desligado", () => {
  const env = {
    META_ADS_ACCESS_TOKEN: TOKEN,
    META_ADS_ACCOUNT_ID: `act_${ACCOUNT}`,
    META_ADS_AUTO_SYNC: "0",
    YURY_META_ADS_SYNC_TOKEN: "senha-da-yury",
  };
  assert.equal(marketingSpendJob(env), "meta");
  assert.equal(yuryMetaAdsPullEnabled(env), false);
  assert.equal(yuryMetaAdsPullEnabled({ YURY_META_ADS_SYNC_TOKEN: "senha-da-yury" }), true);
  assert.equal(marketingSpendJob({ YURY_META_ADS_SYNC_TOKEN: "senha-da-yury" }), "yury");
});

test("insights repetidos no mesmo dia viram um valor e a URL da consulta não leva o token", () => {
  const days = parseMetaInsightRows([
    { spend: "1.00", date_start: "2026-11-01", date_stop: "2026-11-01" },
    { spend: "8,50", date_start: "2026-11-01", date_stop: "2026-11-01" },
    { spend: "3", date_start: "2026-10-31", date_stop: "2026-10-30" },
    { spend: "-1", date_start: "2026-10-30", date_stop: "2026-10-30" },
  ]);
  assert.deepEqual(days, [{ day: "2026-11-01", amount: 8.5 }]);
  assert.equal(parseSpendAmount("8,50"), 8.5);
  const url = metaInsightsUrl(ACCOUNT, "2026-10-26", "2026-11-01");
  assert.equal(url.includes("time_increment=1"), true);
  assert.equal(url.includes("/v21.0/"), true);
  assert.equal(url.includes(TOKEN), false);
  assert.equal(url.includes("access_token"), false);
});

test("dia que a Graph omite fica zero e o prefixo antigo vira o id novo", () => {
  const note = metaAdsNote(ACCOUNT, "C2");
  const plan = buildMetaAdsSyncPlan({
    accountId: ACCOUNT,
    since: "2026-10-31",
    until: "2026-11-01",
    note,
    spends: [{ day: "2026-11-01", amount: 8.5 }],
    existing: [
      row({
        id: directMetaAdsExpenseId(ACCOUNT, "2026-10-31"),
        amount: "3.00",
        expenseStartDate: new Date("2026-10-31T03:00:00.000Z"),
        expenseEndDate: new Date("2026-11-01T02:59:59.000Z"),
      }),
      row({ id: legacyYuryMetaAdsExpenseId("2026-11-01"), amount: "4.00" }),
      row({ id: "manual-facebook", amount: "20.00", channel: "Facebook" }),
    ],
  });
  assert.deepEqual(plan.writes.map((write) => [write.op, write.id, write.amount, write.tenantId]), [
    ["insert", `meta-ads-${ACCOUNT}-2026-11-01`, "8.50", "tenant_loja1"],
  ]);
  assert.deepEqual(plan.deleteIds, [
    directMetaAdsExpenseId(ACCOUNT, "2026-10-31"),
    "yury-meta-ads:2026-11-01",
  ]);
  assert.equal(plan.deleteIds.includes("manual-facebook"), false);
  assert.equal(plan.writes[0]?.expenseStartDate.toISOString(), "2026-11-01T03:00:00.000Z");
  assert.equal(plan.writes[0]?.expenseEndDate.toISOString(), "2026-11-02T02:59:59.000Z");
  assert.equal(plan.writes[0]?.channel, "Facebook");
});

test("valor igual não regrava, valor novo atualiza e zero apaga só a linha automática", () => {
  const note = metaAdsNote(ACCOUNT, "C2");
  const same = buildMetaAdsSyncPlan({
    accountId: ACCOUNT,
    since: "2026-11-01",
    until: "2026-11-01",
    note,
    spends: [{ day: "2026-11-01", amount: 8.5 }],
    existing: [row({ id: directMetaAdsExpenseId(ACCOUNT, "2026-11-01") })],
  });
  assert.equal(same.writes.length, 0);
  assert.equal(same.unchanged, 1);
  assert.deepEqual(same.deleteIds, []);

  const changed = buildMetaAdsSyncPlan({
    accountId: ACCOUNT,
    since: "2026-11-01",
    until: "2026-11-01",
    note,
    spends: [{ day: "2026-11-01", amount: 9 }],
    existing: [row({ id: directMetaAdsExpenseId(ACCOUNT, "2026-11-01"), amount: "8.50" })],
  });
  assert.equal(changed.writes[0]?.op, "update");
  assert.equal(changed.writes[0]?.amount, "9.00");

  const zero = buildMetaAdsSyncPlan({
    accountId: ACCOUNT,
    since: "2026-11-01",
    until: "2026-11-01",
    note,
    spends: [],
    existing: [
      row({ id: directMetaAdsExpenseId(ACCOUNT, "2026-11-01") }),
      row({ id: legacyYuryMetaAdsExpenseId("2026-11-01") }),
    ],
  });
  assert.equal(zero.writes.length, 0);
  assert.deepEqual(zero.deleteIds, [
    directMetaAdsExpenseId(ACCOUNT, "2026-11-01"),
    legacyYuryMetaAdsExpenseId("2026-11-01"),
  ]);
});

test("linha de outro tenant não entra no plano", () => {
  const note = metaAdsNote(ACCOUNT, "C2");
  const plan = buildMetaAdsSyncPlan({
    accountId: ACCOUNT,
    since: "2026-11-01",
    until: "2026-11-01",
    note,
    spends: [{ day: "2026-11-01", amount: 8.5 }],
    existing: [
      row({
        id: directMetaAdsExpenseId(ACCOUNT, "2026-11-01"),
        tenantId: "tenant_fh-imports",
        amount: "1.00",
      }),
      row({
        id: legacyYuryMetaAdsExpenseId("2026-11-01"),
        tenantId: "tenant_fh-imports",
      }),
    ],
  });
  assert.equal(plan.writes.length, 0);
  assert.deepEqual(plan.deleteIds, []);
});

test("PATCH e DELETE de linha automática respondem 409 nos dois prefixos", () => {
  const direct = metaAdsManualEditConflict(`meta-ads-${ACCOUNT}-2026-11-01`);
  const legacy = metaAdsManualEditConflict("yury-meta-ads:2026-11-01");
  assert.equal(direct?.status, 409);
  assert.equal(direct?.error, "META_ADS_LOCKED");
  assert.equal(legacy?.status, 409);
  assert.equal(metaAdsManualEditConflict("8d5a6c2e-1c4b-4f0a-9c1d-111111111111"), null);
  assert.equal(metaAdsManualEditConflict("meta-ads-12-2026-11-01"), null);
  assert.equal(metaAdsManualEditConflict("yury-meta-ads:2026-02-31"), null);
});

test("a Graph pagina, omite o dia zero e não repete o dia que veio duas vezes", async () => {
  const secretInNext = "pagina-secreta-do-token";
  const seen: string[] = [];
  const logs: string[] = [];
  const original = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((item) => String(item)).join(" "));
  };
  console.log = (...args: unknown[]) => {
    logs.push(args.map((item) => String(item)).join(" "));
  };
  try {
  const fetchImpl: MetaFetch = async (url, init) => {
    seen.push(url);
    const header = String((init?.headers as { Authorization?: string } | undefined)?.Authorization || "");
    assert.equal(header, `Bearer ${TOKEN}`);
    assert.equal(url.includes(TOKEN), false);
    if (url.includes("/insights") && !url.includes("after=")) {
      return new Response(JSON.stringify({
        data: [
          { spend: "1.00", date_start: "2026-11-01", date_stop: "2026-11-01" },
          { spend: "4.00", date_start: "2026-10-31", date_stop: "2026-10-31" },
        ],
        paging: { next: `https://graph.facebook.com/v21.0/act_${ACCOUNT}/insights?after=2&access_token=${secretInNext}` },
      }), { status: 200 });
    }
    if (url.includes("after=2")) {
      return new Response(JSON.stringify({
        data: [{ spend: "8.50", date_start: "2026-11-01", date_stop: "2026-11-01" }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      name: "C2",
      currency: "BRL",
      timezone_name: "America/Sao_Paulo",
    }), { status: 200 });
  };

  const loaded = await loadMetaDailySpend({
    accountId: ACCOUNT,
    token: TOKEN,
    since: "2026-10-31",
    until: "2026-11-01",
    fetchImpl,
  });
  assert.deepEqual(loaded.spends, [
    { day: "2026-11-01", amount: 8.5 },
    { day: "2026-10-31", amount: 4 },
  ]);
  assert.equal(seen.length, 3);
  const plan = buildMetaAdsSyncPlan({
    accountId: ACCOUNT,
    since: "2026-10-30",
    until: "2026-11-01",
    note: metaAdsNote(ACCOUNT, loaded.accountName),
    spends: loaded.spends,
    existing: [row({ id: legacyYuryMetaAdsExpenseId("2026-10-30"), amount: "2.00" })],
  });
  assert.deepEqual(plan.writes.map((write) => [write.day, write.amount]), [
    ["2026-10-31", "4.00"],
    ["2026-11-01", "8.50"],
  ]);
  assert.deepEqual(plan.deleteIds, [legacyYuryMetaAdsExpenseId("2026-10-30")]);
  assert.equal(logs.join("\n").includes(secretInNext), false);
  assert.equal(logs.join("\n").includes(TOKEN), false);
  } finally {
    console.error = original;
    console.log = originalLog;
  }
});

test("rede, 401 e JSON inválido não geram plano e o token não vai para o log", async () => {
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((item) => typeof item === "string" ? item : JSON.stringify(item)).join(" "));
  };
  try {
    const cases: Array<{ name: string; fetchImpl: MetaFetch }> = [
      {
        name: "rede",
        fetchImpl: async () => {
          throw new Error(`connect failed ${TOKEN} access_token=${TOKEN}`);
        },
      },
      {
        name: "401",
        fetchImpl: async () => new Response(JSON.stringify({
          error: { message: `Invalid token ${TOKEN} access_token=${TOKEN}` },
        }), { status: 401 }),
      },
      {
        name: "json",
        fetchImpl: async () => new Response(`nao-json ${TOKEN} access_token=${TOKEN}`, { status: 200 }),
      },
    ];
    for (const item of cases) {
      const result = await pullMetaAdsSpend({
        settings: settings(),
        todayYmd: "2026-11-01",
        fetchImpl: item.fetchImpl,
      });
      assert.equal(result.ok, false, item.name);
      if (!result.ok) {
        assert.equal(result.message.includes(TOKEN), false, item.name);
        assert.equal("spends" in result, false);
      }
    }
    const dumped = logs.join("\n");
    assert.equal(dumped.includes(TOKEN), false);
    assert.equal(dumped.includes("access_token=EAAG"), false);
    assert.equal(redactMetaSecret(`https://graph.facebook.com/x?access_token=${TOKEN}`).includes(TOKEN), false);
    assert.equal(safeMetaNextUrl("https://example.com/insights?access_token=abc"), null);
    assert.equal(safeMetaNextUrl(`https://graph.facebook.com/v21.0/act_${ACCOUNT}/insights?after=1`)?.includes("after=1"), true);
  } finally {
    console.error = original;
  }
});
