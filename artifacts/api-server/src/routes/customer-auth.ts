import { Router, type IRouter, type Request, type Response } from "express";
import crypto from "crypto";
import { db, customerUsersTable, customerWalletLedgerTable, ordersTable, affiliatesTable } from "@workspace/db";
import { eq, sql, desc, inArray, and, asc, isNull, or } from "drizzle-orm";
import {
  createCustomerSession,
  generateSalt,
  getCustomerSession,
  hashPassword,
  removeCustomerSession,
  removeCustomerSessionsForUser,
  requireCustomerAuth,
} from "../middlewares/customer-auth";
import { getAdminScope, requireAdminAuth } from "./admin-auth";
import { normalizeAffiliateCode, registerAffiliateLead, resolveAffiliateByCode } from "../lib/affiliates";
import { DEFAULT_TENANT_ID, requirePublicTenantId } from "../lib/tenant-context";
import { parseOptionalCustomerDocument } from "../lib/customer-document";
import { attachGuestOrdersForCustomer } from "../lib/customer-guest-orders";
import { ensureGuestCustomerAccount, isUnsetCustomerPassword, parseGuestCustomerEmail, pickTenantCustomer } from "../lib/customer-guest-account";
import { isDuplicateDatabaseError } from "../lib/safe-log";
import { isMainStoreTenant } from "../lib/tenant-store-scope";
import { createAdminLoginLimiter, type AdminLoginKeys } from "../lib/admin-login-limit";
import { confirmPasswordReset, processPasswordResetRequest } from "../lib/customer-password-reset";
import {
  PASSWORD_RESET_INVALID_LINK_MESSAGE,
  PASSWORD_RESET_NEUTRAL_MESSAGE,
  isWellFormedResetToken,
  normalizeResetEmail,
  validateNewPassword,
} from "../lib/customer-password-reset-core";

const router: IRouter = Router();

// "Esqueci a senha": cada pedido conta, com ou sem conta, pelo IP e pelo e-mail.
const passwordResetRequestLimiter = createAdminLoginLimiter({
  windowMs: 15 * 60 * 1000,
  blockMs: 15 * 60 * 1000,
  maxPerClientIp: 5,
  maxPerEdgeIp: 100,
  maxPerUser: 3,
  maxEntries: 20_000,
});
// Tela da senha nova: conta cada tentativa pelo IP.
const passwordResetConfirmLimiter = createAdminLoginLimiter({
  windowMs: 15 * 60 * 1000,
  blockMs: 15 * 60 * 1000,
  maxPerClientIp: 10,
  maxPerEdgeIp: 200,
  maxPerUser: 10,
  maxEntries: 20_000,
});

function passwordResetLimitKeys(req: Request, user: string): AdminLoginKeys {
  const clientIp = String(req.headers["x-forwarded-for"] || "").split(",")[0]?.trim() || req.ip || "unknown";
  const edgeIp = req.ip || req.socket?.remoteAddress || "unknown";
  return { clientIp, edgeIp, username: user };
}

function respondPasswordResetLimited(res: Response, retryAfterSec: number): void {
  res.setHeader("Retry-After", String(retryAfterSec));
  res.status(429).json({
    error: "RATE_LIMITED",
    message: "Muitos pedidos seguidos. Tente de novo em alguns minutos.",
    retryAfterSec,
  });
}

function buildOrdersTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(ordersTable.tenantId, tenantId), isNull(ordersTable.tenantId), eq(ordersTable.tenantId, ""));
  }

  return eq(ordersTable.tenantId, tenantId);
}

function buildCustomerUsersTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(customerUsersTable.tenantId, tenantId), isNull(customerUsersTable.tenantId), eq(customerUsersTable.tenantId, ""));
  }

  return eq(customerUsersTable.tenantId, tenantId);
}

function buildAffiliatesTenantWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(affiliatesTable.tenantId, tenantId), isNull(affiliatesTable.tenantId), eq(affiliatesTable.tenantId, ""));
  }

  return eq(affiliatesTable.tenantId, tenantId);
}

router.post("/auth/register", async (req, res) => {
  const tenantId = await requirePublicTenantId(req, res);
  if (!tenantId) return;
  const { name, email, password, affiliateCode, document } = req.body as {
    name?: string;
    email?: string;
    password?: string;
    affiliateCode?: string;
    document?: string;
  };

  if (!name || !email || !password) {
    res.status(400).json({ error: "INVALID_INPUT", message: "Nome, e-mail e senha são obrigatórios." });
    return;
  }

  if (password.length < 8) {
    res.status(400).json({ error: "INVALID_INPUT", message: "A senha deve ter pelo menos 8 caracteres." });
    return;
  }

  const parsedDocument = parseOptionalCustomerDocument(document);
  if (!parsedDocument.ok) {
    res.status(400).json({ error: "INVALID_INPUT", message: parsedDocument.message });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const existingRows = await db
      .select({
        id: customerUsersTable.id,
        tenantId: customerUsersTable.tenantId,
        name: customerUsersTable.name,
        email: customerUsersTable.email,
        document: customerUsersTable.document,
        salt: customerUsersTable.salt,
      })
      .from(customerUsersTable)
      .where(and(buildCustomerUsersTenantWhere(tenantId), eq(customerUsersTable.email, normalizedEmail)))
      .limit(5);
    const existing = pickTenantCustomer(existingRows, tenantId);

    if (existing && isUnsetCustomerPassword(existing.salt)) {
      // Conta aberta pela loja (por exemplo, ao dar saldo a um convidado).
      // Sem confirmação de e-mail, quem se cadastra não prova que é o dono,
      // então a senha dessa conta só é definida pela loja.
      res.status(409).json({
        error: "ACCOUNT_SET_BY_STORE",
        message: "A loja já abriu uma conta com esse e-mail. Fale com a loja para receber sua senha.",
      });
      return;
    }

    if (existing) {
      res.status(409).json({
        error: "CONFLICT",
        message: "Já existe uma conta com esse e-mail. Entre com a senha ou peça para a loja redefinir.",
      });
      return;
    }

    const id = crypto.randomBytes(8).toString("hex");
    const salt = generateSalt();

    await db.insert(customerUsersTable).values({
      id,
      tenantId,
      name: name.trim(),
      email: normalizedEmail,
      document: parsedDocument.document,
      passwordHash: hashPassword(password, salt),
      salt,
      updatedAt: new Date(),
    });

    const normalizedAffiliateCode = normalizeAffiliateCode(affiliateCode);
    if (normalizedAffiliateCode) {
      const affiliate = await resolveAffiliateByCode(normalizedAffiliateCode, tenantId);
      if (affiliate && affiliate.userId !== id) {
        await registerAffiliateLead({
          tenantId,
          affiliateUserId: affiliate.userId,
          referredUserId: id,
          referredEmail: normalizedEmail,
        });
      }
    }

    await attachGuestOrdersForCustomer({
      userId: id,
      email: normalizedEmail,
      tenantId,
    });

    const session = createCustomerSession({ tenantId, userId: id, email: normalizedEmail, name: name.trim() });

    res.status(201).json({
      token: session.token,
      expiresIn: session.expiresInSeconds,
      user: {
        id,
        name: name.trim(),
        email: normalizedEmail,
      },
    });
  } catch (err) {
    console.error("[CustomerAuth] register error:", err);
    if (isDuplicateDatabaseError(err)) {
      res.status(409).json({
        error: "CONFLICT",
        message: "Já existe uma conta com esse e-mail. Entre com a senha ou peça para a loja redefinir.",
      });
      return;
    }
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao criar conta." });
  }
});

router.post("/auth/login", async (req, res) => {
  const tenantId = await requirePublicTenantId(req, res);
  if (!tenantId) return;
  const { email, password, document } = req.body as {
    email?: string;
    password?: string;
    document?: string;
  };

  if (!email || !password) {
    res.status(400).json({ error: "INVALID_INPUT", message: "E-mail e senha são obrigatórios." });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const users = await db
      .select()
      .from(customerUsersTable)
      .where(and(buildCustomerUsersTenantWhere(tenantId), eq(customerUsersTable.email, normalizedEmail)))
      .limit(5);

    const user = pickTenantCustomer(users, tenantId);
    if (!user) {
      res.status(401).json({ error: "INVALID_CREDENTIALS", message: "E-mail ou senha inválidos." });
      return;
    }

    if (isUnsetCustomerPassword(user.salt)) {
      res.status(401).json({
        error: "PASSWORD_NOT_SET",
        message: "Esta conta ainda não tem senha. Fale com a loja para receber sua senha.",
      });
      return;
    }

    const candidateHash = hashPassword(password, user.salt);
    if (candidateHash !== user.passwordHash) {
      res.status(401).json({ error: "INVALID_CREDENTIALS", message: "E-mail ou senha inválidos." });
      return;
    }

    const parsedDocument = parseOptionalCustomerDocument(document);
    if (!parsedDocument.ok) {
      res.status(400).json({ error: "INVALID_INPUT", message: parsedDocument.message });
      return;
    }

    const savedDocument = String(user.document || "").replace(/\D/g, "") || null;
    if (parsedDocument.document && !savedDocument) {
      await db
        .update(customerUsersTable)
        .set({ document: parsedDocument.document, updatedAt: new Date() })
        .where(eq(customerUsersTable.id, user.id));
    }

    await attachGuestOrdersForCustomer({
      userId: user.id,
      email: user.email,
      tenantId,
    });

    const session = createCustomerSession({
      tenantId,
      userId: user.id,
      email: user.email,
      name: user.name,
    });

    res.json({
      token: session.token,
      expiresIn: session.expiresInSeconds,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (err) {
    console.error("[CustomerAuth] login error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao autenticar." });
  }
});

// --------------------------------------------------------------------------
// POST /api/auth/password-reset/request — "esqueci a senha"
// Resposta sempre igual, exista a conta ou não. O e-mail sai depois da resposta.
// --------------------------------------------------------------------------
router.post("/auth/password-reset/request", async (req, res) => {
  const tenantId = await requirePublicTenantId(req, res);
  if (!tenantId) return;
  // O e-mail sai pela chave e pelo remetente da loja principal. Na filial a tela
  // diz que não existe, em vez de prometer um link que nunca vai chegar.
  // Isso só conta como a loja está configurada, não quem tem conta.
  if (!isMainStoreTenant(tenantId)) {
    res.status(404).json({
      error: "PASSWORD_RESET_UNAVAILABLE",
      message: "Esta loja ainda não tem recuperação de senha por e-mail. Fale com a loja para trocar sua senha.",
    });
    return;
  }
  const email = normalizeResetEmail((req.body as { email?: unknown } | undefined)?.email);
  if (!email) {
    res.status(400).json({ error: "INVALID_INPUT", message: "Informe um e-mail válido." });
    return;
  }

  const now = Date.now();
  const keys = passwordResetLimitKeys(req, `${tenantId}:${email}`);
  const limit = passwordResetRequestLimiter.check(keys, now);
  if (limit.blocked) {
    respondPasswordResetLimited(res, limit.retryAfterSec);
    return;
  }
  passwordResetRequestLimiter.registerFailure(keys, now);

  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, message: PASSWORD_RESET_NEUTRAL_MESSAGE });

  processPasswordResetRequest({ tenantId, email, now }).catch((err) => {
    console.error("[PasswordReset] Falha ao processar pedido:", err instanceof Error ? err.message : err);
  });
});

// --------------------------------------------------------------------------
// POST /api/auth/password-reset/confirm — senha nova pelo link do e-mail
// --------------------------------------------------------------------------
router.post("/auth/password-reset/confirm", async (req, res) => {
  const tenantId = await requirePublicTenantId(req, res);
  if (!tenantId) return;
  const body = (req.body || {}) as { token?: unknown; password?: unknown };

  const now = Date.now();
  // Sem chave por conta aqui: o token não diz de quem é antes de ir ao banco.
  // A contagem "por usuário" fica igual à do IP para não travar a loja toda.
  const ipKeys = passwordResetLimitKeys(req, "");
  const keys = { ...ipKeys, username: `confirm:${tenantId}:${ipKeys.clientIp}` };
  const limit = passwordResetConfirmLimiter.check(keys, now);
  if (limit.blocked) {
    respondPasswordResetLimited(res, limit.retryAfterSec);
    return;
  }

  if (!isWellFormedResetToken(body.token)) {
    passwordResetConfirmLimiter.registerFailure(keys, now);
    res.status(400).json({ error: "INVALID_RESET_LINK", message: PASSWORD_RESET_INVALID_LINK_MESSAGE });
    return;
  }
  const password = validateNewPassword(body.password);
  if (!password.ok) {
    res.status(400).json({ error: "INVALID_INPUT", message: password.message });
    return;
  }

  try {
    const result = await confirmPasswordReset({ tenantId, token: body.token, password: password.password, now });
    if (!result.ok) {
      passwordResetConfirmLimiter.registerFailure(keys, now);
      res.status(400).json({ error: "INVALID_RESET_LINK", message: PASSWORD_RESET_INVALID_LINK_MESSAGE });
      return;
    }

    const session = createCustomerSession({
      tenantId: result.user.tenantId,
      userId: result.user.id,
      email: result.user.email,
      name: result.user.name,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      token: session.token,
      expiresIn: session.expiresInSeconds,
      user: { id: result.user.id, name: result.user.name, email: result.user.email },
    });
  } catch (err) {
    console.error("[PasswordReset] confirm error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível trocar a senha agora. Tente de novo." });
  }
});

router.post("/auth/logout", (req, res) => {
  removeCustomerSession(req);
  res.json({ ok: true });
});

router.get("/auth/me", requireCustomerAuth, async (req, res) => {
  const session = getCustomerSession(req);

  if (!session) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
    return;
  }

  const users = await db
    .select({ id: customerUsersTable.id, name: customerUsersTable.name, email: customerUsersTable.email })
    .from(customerUsersTable)
    .where(and(
      eq(customerUsersTable.id, session.userId),
      buildCustomerUsersTenantWhere(session.tenantId || DEFAULT_TENANT_ID),
    ))
    .limit(1);

  const user = users[0];
  if (!user) {
    res.status(404).json({ error: "NOT_FOUND", message: "Usuário não encontrado." });
    return;
  }

  res.json({ user });
});

// --------------------------------------------------------------------------
// GET /api/admin/customers  — list all buyers (registered + guest) (admin only)
// --------------------------------------------------------------------------
router.get("/admin/customers", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }
    if (!adminScope.hasGlobalAccess && !adminScope.sellerCode) {
      res.status(403).json({ error: "FORBIDDEN", message: "Usuário sem seller vinculado." });
      return;
    }

    const emailOrders = await db
      .select({
        email: sql<string>`lower(${ordersTable.clientEmail})`.as("email"),
        name: sql<string>`max(${ordersTable.clientName})`.as("name"),
        phone: sql<string>`max(${ordersTable.clientPhone})`.as("phone"),
        firstOrderAt: sql<Date>`min(${ordersTable.createdAt})`.as("first_order_at"),
        orderCount: sql<number>`count(*)`.as("order_count"),
      })
      .from(ordersTable)
      .where(
        and(
          buildOrdersTenantWhere(adminScope.tenantId),
          adminScope.hasGlobalAccess ? undefined : eq(ordersTable.sellerCode, adminScope.sellerCode!),
          sql`coalesce(${ordersTable.clientEmail}, '') <> ''`,
        ),
      )
      .groupBy(sql`lower(${ordersTable.clientEmail})`);

    if (!adminScope.hasGlobalAccess && emailOrders.length === 0) {
      res.json({ customers: [] });
      return;
    }

    const scopedEmails = new Set(emailOrders.map((row) => String(row.email || "")).filter(Boolean));
    const emailStatsMap = new Map(
      emailOrders.map((row) => [String(row.email || ""), {
        name: String(row.name || ""),
        phone: String(row.phone || ""),
        firstOrderAt: row.firstOrderAt,
        orderCount: Number(row.orderCount || 0),
      }]),
    );

    const customers = await db
      .select({
        id: customerUsersTable.id,
        name: customerUsersTable.name,
        email: customerUsersTable.email,
        createdAt: customerUsersTable.createdAt,
      })
      .from(customerUsersTable)
      .where(buildCustomerUsersTenantWhere(adminScope.tenantId))
      .orderBy(desc(customerUsersTable.createdAt));

    const scopedCustomers = adminScope.hasGlobalAccess
      ? customers
      : customers.filter((c) => scopedEmails.has(String(c.email || "").toLowerCase()));

    // Fetch affiliate codes
    const scopedCustomerIds = scopedCustomers.map((c) => c.id);
    const affiliateRows = await db
      .select({ userId: affiliatesTable.userId, affiliateCode: affiliatesTable.affiliateCode })
      .from(affiliatesTable)
      .where(scopedCustomerIds.length > 0 ? and(buildAffiliatesTenantWhere(adminScope.tenantId), inArray(affiliatesTable.userId, scopedCustomerIds)) : and(buildAffiliatesTenantWhere(adminScope.tenantId)));

    const affiliateCodeMap = new Map<string, string>();
    for (const row of affiliateRows) {
      affiliateCodeMap.set(row.userId, row.affiliateCode);
    }

    // Saldo da carteira: só para quem já pode ver saldo (GET /admin/wallet/:userId exige acesso à loja toda).
    // Uma consulta agrupada para todos os clientes, igual à soma de getWalletBalance.
    const walletBalanceMap = new Map<string, number>();
    if (adminScope.hasGlobalAccess && scopedCustomerIds.length > 0) {
      const walletRows = await db
        .select({
          userId: customerWalletLedgerTable.userId,
          total: sql<string>`COALESCE(SUM(${customerWalletLedgerTable.amount}), 0)`,
        })
        .from(customerWalletLedgerTable)
        .where(eq(customerWalletLedgerTable.tenantId, adminScope.tenantId))
        .groupBy(customerWalletLedgerTable.userId);
      for (const row of walletRows) {
        walletBalanceMap.set(row.userId, Math.round((Number(row.total) || 0) * 100) / 100);
      }
    }
    const walletBalanceFor = (userId: string | null) => {
      if (!adminScope.hasGlobalAccess) return undefined;
      return userId ? walletBalanceMap.get(userId) ?? 0 : 0;
    };

    const registeredEmailSet = new Set<string>();

    const registeredCustomers = scopedCustomers.map((c) => {
      const email = String(c.email || "").toLowerCase();
      registeredEmailSet.add(email);
      const stats = emailStatsMap.get(email);
      return {
        ...c,
        phone: stats?.phone || null,
        orderCount: stats?.orderCount ?? 0,
        affiliateCode: affiliateCodeMap.get(c.id) ?? null,
        hasAccount: true,
        walletBalance: walletBalanceFor(c.id),
      };
    });

    const guestCustomers = emailOrders
      .filter((row) => !registeredEmailSet.has(String(row.email || "")))
      .map((row) => ({
        id: `guest:${String(row.email || "")}`,
        name: String(row.name || "Cliente"),
        email: String(row.email || ""),
        phone: String(row.phone || "") || null,
        createdAt: row.firstOrderAt,
        orderCount: Number(row.orderCount || 0),
        affiliateCode: null,
        hasAccount: false,
        walletBalance: walletBalanceFor(null),
      }));

    const allCustomers = [...registeredCustomers, ...guestCustomers].sort((a, b) => {
      const ta = new Date(a.createdAt || 0).getTime();
      const tb = new Date(b.createdAt || 0).getTime();
      return tb - ta;
    });

    res.json({ customers: allCustomers });
  } catch (err) {
    console.error("[Admin] list customers error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar clientes." });
  }
});

// --------------------------------------------------------------------------
// GET /api/admin/customers/recurring — list recurring buyers (admin only)
// --------------------------------------------------------------------------
router.get("/admin/customers/recurring", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }
    if (!adminScope.hasGlobalAccess && !adminScope.sellerCode) {
      res.status(403).json({ error: "FORBIDDEN", message: "Usuário sem seller vinculado." });
      return;
    }

    const customerKey = sql<string>`coalesce(nullif(lower(trim(${ordersTable.clientEmail})), ''), nullif(trim(${ordersTable.clientPhone}), ''), nullif(trim(${ordersTable.clientDocument}), ''))`;

    const parseProducts = (raw: unknown): Array<{ id: string; name: string; quantity: number; price?: number }> => {
      if (Array.isArray(raw)) return raw as Array<{ id: string; name: string; quantity: number; price?: number }>;
      if (typeof raw !== "string" || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed as Array<{ id: string; name: string; quantity: number; price?: number }> : [];
      } catch {
        return [];
      }
    };

    const recurringCustomers = await db
      .select({
        id: customerKey.as("id"),
        name: sql<string>`max(${ordersTable.clientName})`.as("name"),
        email: sql<string>`max(${ordersTable.clientEmail})`.as("email"),
        phone: sql<string>`max(${ordersTable.clientPhone})`.as("phone"),
        firstOrderAt: sql<Date>`min(${ordersTable.createdAt})`.as("first_order_at"),
        lastOrderAt: sql<Date>`max(${ordersTable.createdAt})`.as("last_order_at"),
        orderCount: sql<number>`count(*)`.as("order_count"),
        // Motoboy com Pix só da entrega: soma o saldo pago na chegada.
        totalSpent: sql<string>`coalesce(sum(cast(${ordersTable.total} as decimal(12,2)) + coalesce(${ordersTable.amountDueOnDelivery}, 0)), 0)`.as("total_spent"),
        averageTicket: sql<string>`coalesce(avg(cast(${ordersTable.total} as decimal(12,2)) + coalesce(${ordersTable.amountDueOnDelivery}, 0)), 0)`.as("average_ticket"),
      })
      .from(ordersTable)
      .where(
        and(
          buildOrdersTenantWhere(adminScope.tenantId),
          adminScope.hasGlobalAccess ? undefined : eq(ordersTable.sellerCode, adminScope.sellerCode!),
          sql`${customerKey} <> ''`,
        ),
      )
      .groupBy(customerKey)
      .having(sql`count(*) > 1`)
      .orderBy(asc(sql`max(${ordersTable.createdAt})`));

    const recurringCustomerRows = await db
      .select({
        customerId: customerKey.as("customer_id"),
        id: ordersTable.id,
        createdAt: ordersTable.createdAt,
        total: ordersTable.total,
        products: ordersTable.products,
        status: ordersTable.status,
      })
      .from(ordersTable)
      .where(
        and(
          buildOrdersTenantWhere(adminScope.tenantId),
          adminScope.hasGlobalAccess ? undefined : eq(ordersTable.sellerCode, adminScope.sellerCode!),
          sql`${customerKey} <> ''`,
        ),
      );

    const purchasesByCustomer = new Map<string, Array<{ id: string; createdAt: Date | null; total: number; status: string; products: Array<{ id: string; name: string; quantity: number; price?: number }> }>>();
    for (const row of recurringCustomerRows) {
      const customerId = String(row.customerId || "").trim();
      if (!customerId) continue;
      const purchase = {
        id: String(row.id || ""),
        createdAt: row.createdAt ?? null,
        total: Number(row.total || 0),
        status: String(row.status || ""),
        products: parseProducts(row.products),
      };
      const current = purchasesByCustomer.get(customerId) || [];
      current.push(purchase);
      purchasesByCustomer.set(customerId, current);
    }

    res.json({
      recurringCustomers: recurringCustomers.map((row) => ({
        id: String(row.id || ""),
        name: String(row.name || "Cliente"),
        email: String(row.email || ""),
        phone: String(row.phone || "") || null,
        firstOrderAt: row.firstOrderAt,
        lastOrderAt: row.lastOrderAt,
        orderCount: Number(row.orderCount || 0),
        totalSpent: Number(row.totalSpent || 0),
        averageTicket: Number(row.averageTicket || 0),
        purchases: (purchasesByCustomer.get(String(row.id || "").trim()) || []).map((purchase) => ({
          id: purchase.id,
          createdAt: purchase.createdAt?.toISOString() ?? null,
          total: purchase.total,
          status: purchase.status,
          products: purchase.products,
        })),
      })),
    });
  } catch (err) {
    console.error("[Admin] list recurring customers error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar clientes recorrentes." });
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/customers/:id/impersonate — create customer session (admin)
// --------------------------------------------------------------------------
router.post("/admin/customers/:id/impersonate", requireAdminAuth, async (req, res) => {
  try {
    const customerId = String(req.params.id || "").trim();
    if (!customerId) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Cliente inválido." });
      return;
    }

    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    // Acesso amplo da própria loja. O superadmin (isPrimary) é a exceção já
    // usada no catálogo: pode abrir cliente de outra loja. A filial não.
    if (!adminScope.hasGlobalAccess) {
      res.status(403).json({ error: "FORBIDDEN", message: "Apenas administrador principal pode usar este recurso." });
      return;
    }

    const users = await db
      .select({
        id: customerUsersTable.id,
        name: customerUsersTable.name,
        email: customerUsersTable.email,
        tenantId: customerUsersTable.tenantId,
      })
      .from(customerUsersTable)
      .where(adminScope.isPrimary
        ? eq(customerUsersTable.id, customerId)
        : and(eq(customerUsersTable.id, customerId), buildCustomerUsersTenantWhere(adminScope.tenantId)))
      .limit(1);

    const user = users[0];
    if (!user) {
      res.status(404).json({ error: "NOT_FOUND", message: "Cliente não encontrado." });
      return;
    }

    const hasOrders = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(eq(ordersTable.userId, user.id))
      .limit(1);

    // Opcionalmente mantemos esse aviso para auditoria operacional.
    if (hasOrders.length === 0) {
      console.warn(`[Admin] impersonating customer without linked orders: ${user.id}`);
    }

    const tenantId = String(user.tenantId || "").trim() || adminScope.tenantId || DEFAULT_TENANT_ID;
    const session = createCustomerSession({
      tenantId,
      userId: user.id,
      email: user.email,
      name: user.name,
    });

    res.json({
      token: session.token,
      expiresIn: session.expiresInSeconds,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (err) {
    console.error("[Admin] customer impersonation error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao entrar na conta do cliente." });
  }
});

// --------------------------------------------------------------------------
// PATCH /api/admin/customers/:id/password — set customer password (admin)
// --------------------------------------------------------------------------
router.patch("/admin/customers/:id/password", requireAdminAuth, async (req, res) => {
  try {
    const customerId = String(req.params.id || "").trim();
    const { password } = req.body as { password?: string };
    const adminScope = getAdminScope(req);

    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    if (!adminScope.hasGlobalAccess) {
      res.status(403).json({ error: "FORBIDDEN", message: "Apenas administrador principal pode alterar a senha do cliente." });
      return;
    }

    const nextPassword = String(password || "");
    if (!customerId || nextPassword.length < 8) {
      res.status(400).json({
        error: "INVALID_INPUT",
        message: nextPassword.length < 8 ? "A senha deve ter pelo menos 8 caracteres." : "Cliente inválido.",
      });
      return;
    }

    const guestEmail = parseGuestCustomerEmail(customerId);
    let user: { id: string; email: string } | undefined;
    if (guestEmail) {
      const ensured = await ensureGuestCustomerAccount({ tenantId: adminScope.tenantId, email: guestEmail });
      if (!ensured.ok) {
        res.status(ensured.status).json({ error: ensured.error, message: ensured.message });
        return;
      }
      user = { id: ensured.customer.id, email: ensured.customer.email };
    } else {
      const users = await db
        .select({
          id: customerUsersTable.id,
          email: customerUsersTable.email,
        })
        .from(customerUsersTable)
        .where(and(
          eq(customerUsersTable.id, customerId),
          buildCustomerUsersTenantWhere(adminScope.tenantId),
        ))
        .limit(1);
      user = users[0];
      if (!user) {
        res.status(404).json({ error: "NOT_FOUND", message: "Cliente não encontrado." });
        return;
      }
    }

    const salt = generateSalt();
    await db
      .update(customerUsersTable)
      .set({
        passwordHash: hashPassword(nextPassword, salt),
        salt,
        updatedAt: new Date(),
      })
      .where(eq(customerUsersTable.id, user.id));

    removeCustomerSessionsForUser(user.id);
    console.warn("[Admin] customer password changed", {
      customerId: user.id,
      admin: adminScope.username,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error("[Admin] customer password change error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao alterar senha do cliente." });
  }
});

export default router;
