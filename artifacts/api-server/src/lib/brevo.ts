import { db, customerUsersTable, ordersTable } from "@workspace/db";
import { and, eq, isNotNull, isNull, or, type AnyColumn, type SQL } from "drizzle-orm";
import { DEFAULT_TENANT_ID } from "./tenant-context";

function mainStoreTenantWhere(column: AnyColumn): SQL {
  return or(
    eq(column, DEFAULT_TENANT_ID),
    isNull(column),
    eq(column, ""),
  ) as SQL;
}

interface BrevoContact {
  email: string;
  attributes: {
    FIRSTNAME?: string;
    LASTNAME?: string;
  };
  listIds?: number[];
}

interface BrevoSyncResult {
  synced: number;
  failed: number;
  errors: string[];
}

async function getSettingValue(key: string): Promise<string> {
  try {
    const { siteSettingsTable } = await import("@workspace/db");
    const rows = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key)).limit(1);
    return String(rows[0]?.value || "").trim();
  } catch {
    return "";
  }
}

export async function syncCustomersToBrevo(listId?: number): Promise<BrevoSyncResult> {
  const apiKey = await getSettingValue("brevo_api_key");
  if (!apiKey) {
    return { synced: 0, failed: 0, errors: ["Brevo API key not configured"] };
  }

  try {
    // Fetch all customers who have made purchases
    const customers = await db
      .selectDistinct({
        id: customerUsersTable.id,
        name: customerUsersTable.name,
        email: customerUsersTable.email,
      })
      .from(customerUsersTable)
      .innerJoin(ordersTable, eq(customerUsersTable.id, ordersTable.userId))
      .where(and(
        isNotNull(ordersTable.userId),
        mainStoreTenantWhere(customerUsersTable.tenantId),
        mainStoreTenantWhere(ordersTable.tenantId),
      ));

    if (customers.length === 0) {
      return { synced: 0, failed: 0, errors: ["No customers with purchases found"] };
    }

    const contacts: BrevoContact[] = customers.map((c) => ({
      email: c.email,
      attributes: {
        FIRSTNAME: (c.name || "").split(" ")[0] || "",
        LASTNAME: (c.name || "").split(" ").slice(1).join(" ") || "",
      },
      ...(listId ? { listIds: [listId] } : {}),
    }));

    // Sync contacts as upserts. This handles both new and existing contacts.
    let synced = 0;
    let failed = 0;
    const errors: string[] = [];

    for (const contact of contacts) {
      const payload = {
        email: contact.email,
        attributes: contact.attributes,
        listIds: contact.listIds,
        updateEnabled: true,
      };

      try {
        const response = await fetch("https://api.brevo.com/v3/contacts", {
          method: "POST",
          headers: {
            "api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          const msg = `Contact sync failed (${contact.email}): ${response.status} ${JSON.stringify(errorData)}`;
          errors.push(msg);
          failed += 1;
          console.error(`[BREVO] ${msg}`);
        } else {
          synced += 1;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "unknown_error";
        errors.push(`Contact sync error (${contact.email}): ${msg}`);
        failed += 1;
        console.error(`[BREVO] Contact sync error:`, err);
      }
    }

    console.log(`[BREVO] Sync completed: ${synced} synced, ${failed} failed`);
    return { synced, failed, errors };
  } catch (err) {
    const message = err instanceof Error ? err.message : "unexpected_error";
    console.error(`[BREVO] Sync error:`, err);
    return { synced: 0, failed: 0, errors: [message] };
  }
}

export async function testBrevoConnection(apiKey: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const response = await fetch("https://api.brevo.com/v3/account", {
      method: "GET",
      headers: {
        "api-key": apiKey,
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return {
        ok: false,
        error: `HTTP ${response.status}: ${JSON.stringify(errorData)}`,
      };
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "connection_failed",
    };
  }
}

export const BREVO_SENDER_EMAIL_KEY = "brevo_sender_email";
export const BREVO_SENDER_NAME_KEY = "brevo_sender_name";
const BREVO_DEFAULT_SENDER_NAME = "Ka Imports";

export type BrevoTransactionalConfig =
  | { ok: true; apiKey: string; senderEmail: string; senderName: string }
  | { ok: false; reason: "missing_api_key" | "missing_sender_email" };

/** Chave e remetente salvos no card "Integração Brevo" do admin. */
export async function getBrevoTransactionalConfig(): Promise<BrevoTransactionalConfig> {
  const apiKey = await getSettingValue("brevo_api_key");
  if (!apiKey) return { ok: false, reason: "missing_api_key" };
  const senderEmail = (await getSettingValue(BREVO_SENDER_EMAIL_KEY)).toLowerCase();
  if (!senderEmail) return { ok: false, reason: "missing_sender_email" };
  const senderName = (await getSettingValue(BREVO_SENDER_NAME_KEY)) || BREVO_DEFAULT_SENDER_NAME;
  return { ok: true, apiKey, senderEmail, senderName };
}

/**
 * E-mail transacional pelo Brevo (POST /v3/smtp/email).
 * O remetente precisa estar cadastrado e ativo em Brevo > Senders.
 * O erro devolvido traz só o status e o código do Brevo, sem e-mail de cliente.
 */
export async function sendBrevoTransactionalEmail(input: {
  config: { apiKey: string; senderEmail: string; senderName: string };
  to: { email: string; name?: string };
  subject: string;
  htmlContent: string;
  textContent: string;
  tag?: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": input.config.apiKey,
        accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sender: { email: input.config.senderEmail, name: input.config.senderName },
        to: [{ email: input.to.email, ...(input.to.name ? { name: input.to.name } : {}) }],
        subject: input.subject,
        htmlContent: input.htmlContent,
        textContent: input.textContent,
        ...(input.tag ? { tags: [input.tag] } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { code?: unknown };
      const code = typeof data.code === "string" ? data.code.slice(0, 64) : "unknown";
      return { ok: false, error: `HTTP ${response.status} (${code})` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.name : "request_failed" };
  }
}

/** Remetentes ativos na conta Brevo, para avisar no admin se o e-mail não está lá. */
export async function listActiveBrevoSenders(apiKey: string): Promise<string[] | null> {
  try {
    const response = await fetch("https://api.brevo.com/v3/senders", {
      method: "GET",
      headers: { "api-key": apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const data = (await response.json().catch(() => ({}))) as { senders?: Array<{ email?: unknown; active?: unknown }> };
    return (data.senders || [])
      .filter((sender) => sender.active !== false)
      .map((sender) => String(sender.email || "").trim().toLowerCase())
      .filter(Boolean);
  } catch {
    return null;
  }
}
