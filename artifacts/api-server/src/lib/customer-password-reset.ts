/**
 * Recuperação de senha do cliente: banco e envio pelo Brevo.
 * As regras puras ficam em customer-password-reset-core.ts.
 */
import { and, desc, eq, isNull, lt, or } from "drizzle-orm";
import { customerPasswordResetsTable, customerUsersTable, db } from "@workspace/db";
import { generateSalt, hashPassword, removeCustomerSessionsForUser } from "../middlewares/customer-auth";
import { DEFAULT_TENANT_ID } from "./tenant-context";
import { isMainStoreTenant, resolveStoreTenantId } from "./tenant-store-scope";
import { pickTenantCustomer } from "./customer-guest-account-core";
import { mainStorePublicBaseUrl } from "./delivery-correction";
import { getBrevoTransactionalConfig, sendBrevoTransactionalEmail } from "./brevo";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import {
  PASSWORD_RESET_PURGE_AFTER_MS,
  PASSWORD_RESET_TTL_MS,
  buildPasswordResetEmail,
  buildPasswordResetLink,
  generatePasswordResetToken,
  hashPasswordResetToken,
  isPasswordResetUsable,
  isWithinResendCooldown,
} from "./customer-password-reset-core";

function customerUsersTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(customerUsersTable.tenantId, tenantId), isNull(customerUsersTable.tenantId), eq(customerUsersTable.tenantId, ""));
  }
  return eq(customerUsersTable.tenantId, tenantId);
}

async function purgeOldResets(now: number): Promise<void> {
  const cutoff = new Date(now - PASSWORD_RESET_PURGE_AFTER_MS);
  await db.delete(customerPasswordResetsTable).where(lt(customerPasswordResetsTable.expiresAt, cutoff));
}

/**
 * Roda depois da resposta ao cliente, que é sempre a mesma.
 * Nada aqui vai para a resposta: só para o log do servidor, sem o e-mail.
 */
export async function processPasswordResetRequest(input: { tenantId: string; email: string; now?: number }): Promise<void> {
  const now = input.now ?? Date.now();
  const tenantId = resolveStoreTenantId(input.tenantId);

  // A chave e o remetente do Brevo são da loja principal.
  if (!isMainStoreTenant(tenantId)) {
    console.warn("[PasswordReset] Pedido numa filial; recuperação por e-mail só existe na loja principal.", { tenantId });
    return;
  }

  const config = await getBrevoTransactionalConfig();
  if (!config.ok) {
    console.error(
      config.reason === "missing_api_key"
        ? "[PasswordReset] E-mail não enviado: falta a API key do Brevo (Admin > Integração Brevo)."
        : "[PasswordReset] E-mail não enviado: falta o e-mail remetente do Brevo (Admin > Integração Brevo).",
    );
    return;
  }

  await purgeOldResets(now).catch(() => {});

  const rows = await db
    .select({
      id: customerUsersTable.id,
      tenantId: customerUsersTable.tenantId,
      name: customerUsersTable.name,
      email: customerUsersTable.email,
    })
    .from(customerUsersTable)
    .where(and(customerUsersTenantWhere(tenantId), eq(customerUsersTable.email, input.email)))
    .limit(5);
  const user = pickTenantCustomer(rows, tenantId);
  if (!user) {
    console.log("[PasswordReset] Pedido para e-mail sem conta; nada enviado.");
    return;
  }

  const last = await db
    .select({ createdAt: customerPasswordResetsTable.createdAt })
    .from(customerPasswordResetsTable)
    .where(and(eq(customerPasswordResetsTable.userId, user.id), isNull(customerPasswordResetsTable.usedAt)))
    .orderBy(desc(customerPasswordResetsTable.createdAt))
    .limit(1);
  if (isWithinResendCooldown(last[0]?.createdAt, now)) {
    console.log("[PasswordReset] Pedido repetido em menos de 1 minuto; nada enviado.", { userId: user.id });
    return;
  }

  // Só o link mais novo vale.
  await db
    .delete(customerPasswordResetsTable)
    .where(and(eq(customerPasswordResetsTable.userId, user.id), isNull(customerPasswordResetsTable.usedAt)));

  const token = generatePasswordResetToken();
  await db.insert(customerPasswordResetsTable).values({
    tokenHash: hashPasswordResetToken(token),
    tenantId,
    userId: user.id,
    createdAt: new Date(now),
    expiresAt: new Date(now + PASSWORD_RESET_TTL_MS),
  });

  const email = buildPasswordResetEmail({
    customerName: user.name,
    storeName: config.senderName,
    link: buildPasswordResetLink(mainStorePublicBaseUrl(), token),
  });
  const sent = await sendBrevoTransactionalEmail({
    config,
    to: { email: user.email, name: user.name },
    subject: email.subject,
    htmlContent: email.htmlContent,
    textContent: email.textContent,
    tag: "password-reset",
  });
  if (!sent.ok) {
    console.error("[PasswordReset] Brevo recusou o envio. Confira a API key e se o remetente está ativo em Brevo > Senders.", {
      userId: user.id,
      error: sent.error,
    });
    await db.delete(customerPasswordResetsTable).where(eq(customerPasswordResetsTable.tokenHash, hashPasswordResetToken(token))).catch(() => {});
    return;
  }
  console.log("[PasswordReset] Link enviado.", { userId: user.id });
}

export type PasswordResetConfirmResult =
  | { ok: true; user: { id: string; tenantId: string; name: string; email: string } }
  | { ok: false; reason: "invalid_link" };

/** Troca a senha com o token do link. O token é gasto antes da troca, numa só atualização. */
export async function confirmPasswordReset(input: {
  tenantId: string;
  token: string;
  password: string;
  now?: number;
}): Promise<PasswordResetConfirmResult> {
  const now = input.now ?? Date.now();
  const tenantId = resolveStoreTenantId(input.tenantId);
  const tokenHash = hashPasswordResetToken(input.token);

  const rows = await db
    .select()
    .from(customerPasswordResetsTable)
    .where(eq(customerPasswordResetsTable.tokenHash, tokenHash))
    .limit(1);
  const row = rows[0];
  if (!row || !isPasswordResetUsable(row, tenantId, now, (value) => resolveStoreTenantId(value))) {
    return { ok: false, reason: "invalid_link" };
  }

  const claimed = await db
    .update(customerPasswordResetsTable)
    .set({ usedAt: new Date(now) })
    .where(and(eq(customerPasswordResetsTable.tokenHash, tokenHash), isNull(customerPasswordResetsTable.usedAt)));
  if (mysqlAffectedRows(claimed) !== 1) return { ok: false, reason: "invalid_link" };

  const users = await db
    .select({ id: customerUsersTable.id, name: customerUsersTable.name, email: customerUsersTable.email })
    .from(customerUsersTable)
    .where(and(eq(customerUsersTable.id, row.userId), customerUsersTenantWhere(tenantId)))
    .limit(1);
  const user = users[0];
  if (!user) return { ok: false, reason: "invalid_link" };

  const salt = generateSalt();
  await db
    .update(customerUsersTable)
    .set({ passwordHash: hashPassword(input.password, salt), salt, updatedAt: new Date(now) })
    .where(eq(customerUsersTable.id, user.id));

  // Sessões antigas saem, e nenhum outro link dessa conta vale mais.
  removeCustomerSessionsForUser(user.id);
  await db
    .delete(customerPasswordResetsTable)
    .where(and(eq(customerPasswordResetsTable.userId, user.id), isNull(customerPasswordResetsTable.usedAt)))
    .catch(() => {});

  console.log("[PasswordReset] Senha trocada pelo link.", { userId: user.id });
  return { ok: true, user: { id: user.id, tenantId, name: user.name, email: user.email } };
}
