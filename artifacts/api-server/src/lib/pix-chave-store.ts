import { db, pool, siteSettingsTable, tenantSettingsTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { pixStaticConfigFromEnv, type PixStaticConfig } from "./pix-brcode";
import { PIX_CHAVE_SETTING_KEY, parseChaveEnabledSetting, pixChaveAllowedTenants } from "./pix-chave";
import { issueChavePixWithConn, type IssuedChavePix } from "./pix-chave-issue";
import { DEFAULT_TENANT_ID } from "./tenant-context";

/**
 * Lado com banco do Pix pela chave da loja (ver pix-chave.ts). A escolha dos
 * centavos corre sob um lock nomeado do MySQL (pix-chave-issue.ts), pra dois
 * checkouts ao mesmo tempo nunca saírem com o mesmo valor final.
 */

export type { IssuedChavePix } from "./pix-chave-issue";

function chaveLog(event: Record<string, unknown>): void {
  console.log("[PIX chave]", JSON.stringify(event));
}

async function readToggle(tenantId: string): Promise<string | null> {
  const tenantRows = await db
    .select({ value: tenantSettingsTable.value })
    .from(tenantSettingsTable)
    .where(and(eq(tenantSettingsTable.tenantId, tenantId), eq(tenantSettingsTable.key, PIX_CHAVE_SETTING_KEY)))
    .limit(1);
  if (tenantRows[0]?.value != null) return tenantRows[0].value;
  if (tenantId !== DEFAULT_TENANT_ID) return null;
  const legacyRows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, PIX_CHAVE_SETTING_KEY))
    .limit(1);
  return legacyRows[0]?.value ?? null;
}

/**
 * Ligado no painel (Configurações → Provedor PIX Ativo) desta loja, a loja
 * está em PIX_CHAVE_TENANTS (padrão: só a principal) E há chave, nome e
 * cidade no ambiente. Sem um deles, o checkout segue pelo gateway de sempre.
 */
export async function storePixChaveConfig(tenantId: string): Promise<PixStaticConfig | null> {
  if (!parseChaveEnabledSetting(await readToggle(tenantId))) return null;
  if (!pixChaveAllowedTenants(process.env.PIX_CHAVE_TENANTS, DEFAULT_TENANT_ID).has(tenantId)) {
    chaveLog({ result: "tenant_not_allowed", tenantId, note: "loja fora de PIX_CHAVE_TENANTS; usando o gateway" });
    return null;
  }
  const config = pixStaticConfigFromEnv();
  if (!config) {
    chaveLog({ result: "enabled_without_env", note: "PIX_CHAVE, PIX_CHAVE_NOME e PIX_CHAVE_CIDADE precisam estar no ambiente; usando o gateway" });
    return null;
  }
  return config;
}

/** Pega uma conexão do pool, gera o Pix do pedido e devolve a conexão. */
export async function issueChavePixForOrder(params: {
  config: PixStaticConfig;
  orderId: string;
  tenantId: string;
  baseCents: number;
}): Promise<IssuedChavePix> {
  const conn = await pool.getConnection();
  try {
    return await issueChavePixWithConn({ query: (sql, values) => conn.query(sql, values) }, {
      config: params.config,
      orderId: params.orderId,
      tenantId: params.tenantId,
      baseCents: params.baseCents,
    });
  } finally {
    conn.release();
  }
}
