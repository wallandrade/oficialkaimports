import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import crypto from "crypto";
import { db, adminUserTenantsTable, adminUsersTable, adminSessionsTable, tenantsTable } from "@workspace/db";
import { inArray, lt, eq } from "drizzle-orm";
import { loadAdminAccessFacts, saveSellerScope, clearSellerScope, listSellerSlugsForTenant, assertSellerInTenant } from "../lib/admin-seller-scope";
import { defaultSellerFilterForAdmin } from "../lib/admin-default-seller-filter";
import { resolveSellerAccess } from "../lib/admin-seller-scope-core";
import { pickPreferredAdminTenant } from "../lib/admin-tenant-pick";
import { publicErrorMessage } from "../lib/safe-log";
import { hashAdminPassword, verifyAdminPassword, safeEqualText } from "../lib/admin-password";
import { adminLoginLimitConfigFromEnv, createAdminLoginLimiter, type AdminLoginKeys } from "../lib/admin-login-limit";

const router: IRouter = Router();
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const IS_PRODUCTION = String(process.env.NODE_ENV || "").toLowerCase() === "production";
const ADMIN_AUTH_VERBOSE_LOGS = String(process.env.ADMIN_AUTH_VERBOSE_LOGS || "false").toLowerCase() === "true";
const ADMIN_ALLOW_QUERY_TOKEN = String(process.env.ADMIN_ALLOW_QUERY_TOKEN || "false").toLowerCase() === "true";
const ADMIN_SESSION_COOKIE_NAME = String(process.env.ADMIN_SESSION_COOKIE_NAME || "admin_session").trim();
const ADMIN_SESSION_COOKIE_SAMESITE = (() => {
  const raw = String(process.env.ADMIN_SESSION_COOKIE_SAMESITE || (process.env.NODE_ENV === "production" ? "none" : "lax")).trim().toLowerCase();
  if (raw === "none" || raw === "lax" || raw === "strict") return raw as "none" | "lax" | "strict";
  return process.env.NODE_ENV === "production" ? "none" : "lax";
})();
const ADMIN_SESSION_COOKIE_SECURE = (() => {
  const configured = String(process.env.ADMIN_SESSION_COOKIE_SECURE || (process.env.NODE_ENV === "production" ? "true" : "false")).toLowerCase() === "true";
  // Browsers require Secure when SameSite=None.
  return configured || ADMIN_SESSION_COOKIE_SAMESITE === "none";
})();
const DEFAULT_TENANT_ID = "tenant_loja1";

type EnvAdminCredential = {
  username: string;
  password: string;
  isPrimary: boolean;
};

type AdminSessionRecord = {
  username: string;
  isPrimary: number | boolean;
  tenantId?: string | null;
  adminUserId?: string | null;
};

export type AdminScope = {
  username: string;
  isPrimary: boolean;
  hasGlobalAccess: boolean;
  sellerCode: string | null;
  tenantId: string;
};

let adminSellerScopeMapCache: Record<string, string> | null = null;
const adminLoginLimiter = createAdminLoginLimiter(adminLoginLimitConfigFromEnv(process.env));

function respondInternalError(res: Response, message: string, err: unknown) {
  if (!IS_PRODUCTION) {
    res.status(500).json({
      error: "INTERNAL_ERROR",
      message,
      details: publicErrorMessage(err, message),
    });
    return;
  }
  res.status(500).json({ error: "INTERNAL_ERROR", message });
}

// IP que a loja informa (primeiro do X-Forwarded-For): o cliente consegue trocar.
function getRequestIp(req: Request): string {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0]?.trim();
  return xf || req.ip || "unknown";
}

// IP que conectou de fato (o proxy de confiança acrescenta no fim do X-Forwarded-For).
function getEdgeIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function adminLoginKeys(req: Request, username: string): AdminLoginKeys {
  return { clientIp: getRequestIp(req), edgeIp: getEdgeIp(req), username };
}

function redactToken(token: string): string {
  if (!token) return "";
  if (token.length <= 12) return "[REDACTED]";
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

function sanitizeHeadersForLog(headers: Request["headers"]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers || {}).map(([key, value]) => {
      const normalized = key.toLowerCase();
      if (normalized === "authorization" || normalized === "cookie") {
        return [key, "[REDACTED]"];
      }
      return [key, value];
    }),
  );
}

function getTokenFromRequest(req: Request): string {
  const auth = req.headers.authorization || "";
  const bearerToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (bearerToken) return bearerToken;

  const cookieToken = String((req as any).cookies?.[ADMIN_SESSION_COOKIE_NAME] || "").trim();
  if (cookieToken) return cookieToken;

  const tokenFromQuery = String((req.query as Record<string, string>)?.token || "").trim();
  if (tokenFromQuery && ADMIN_ALLOW_QUERY_TOKEN) {
    if (ADMIN_AUTH_VERBOSE_LOGS) {
      console.warn("[AdminAuth] Token via query string (legacy mode) usado em", req.path);
    }
    return tokenFromQuery;
  }

  return "";
}

function normalizeSellerCode(value: unknown): string | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized || null;
}

function getAdminSellerScopeMap(): Record<string, string> {
  if (adminSellerScopeMapCache) return adminSellerScopeMapCache;

  const raw = process.env["ADMIN_SELLER_SCOPE_MAP"];
  if (!raw) {
    adminSellerScopeMapCache = {};
    return adminSellerScopeMapCache;
  }

  try {
    const parsed = JSON.parse(raw);
    const map: Record<string, string> = {};

    if (parsed && typeof parsed === "object") {
      for (const [username, sellerCode] of Object.entries(parsed as Record<string, unknown>)) {
        const normalizedUsername = String(username).trim().toLowerCase();
        const normalizedSeller = normalizeSellerCode(sellerCode);
        if (normalizedUsername && normalizedSeller) {
          map[normalizedUsername] = normalizedSeller;
        }
      }
    }

    adminSellerScopeMapCache = map;
    return map;
  } catch (err) {
    console.error("[AdminAuth] ADMIN_SELLER_SCOPE_MAP inválido. Use JSON no formato {\"usuario\":\"seller-slug\"}.", err);
    adminSellerScopeMapCache = {};
    return adminSellerScopeMapCache;
  }
}

export function resolveAdminScopeFromSession(session: AdminSessionRecord): AdminScope {
  const username = String(session.username || "").trim().toLowerCase();
  const isPrimary = !!session.isPrimary;
  const tenantId = String(session.tenantId || "").trim() || DEFAULT_TENANT_ID;
  const access = resolveSellerAccess({
    isPrimary,
    sessionTenantId: tenantId,
    defaultTenantId: DEFAULT_TENANT_ID,
    explicit: null,
    legacySellerCode: isPrimary ? null : getAdminSellerScopeMap()[username] ?? null,
    storeAdminTenantId: !isPrimary && tenantId !== DEFAULT_TENANT_ID ? tenantId : null,
  });
  return {
    username,
    isPrimary,
    hasGlobalAccess: access.hasGlobalAccess,
    sellerCode: access.sellerCode,
    tenantId: access.tenantId,
  };
}

async function resolveLiveAdminScope(session: AdminSessionRecord): Promise<AdminScope & { adminUserId: string | null; denied: boolean }> {
  const sessionUsername = String(session.username || "").trim().toLowerCase();
  const sessionTenantId = String(session.tenantId || "").trim() || DEFAULT_TENANT_ID;
  const facts = await loadAdminAccessFacts({
    adminUserId: session.adminUserId,
    username: sessionUsername,
  });
  const isPrimary = !!session.isPrimary || facts.isPrimaryUser;
  const access = resolveSellerAccess({
    isPrimary,
    sessionTenantId,
    defaultTenantId: DEFAULT_TENANT_ID,
    explicit: facts.explicit,
    legacySellerCode: facts.explicit ? null : getAdminSellerScopeMap()[sessionUsername] ?? null,
    storeAdminTenantId: facts.storeAdminTenantId,
  });
  return {
    username: facts.currentUsername || sessionUsername,
    isPrimary,
    hasGlobalAccess: access.hasGlobalAccess,
    sellerCode: access.sellerCode,
    tenantId: access.tenantId,
    adminUserId: facts.adminUserId,
    denied: access.denied,
  };
}

async function resolveAdminTenantId(username: string): Promise<string> {
  const normalizedUsername = String(username || "").trim().toLowerCase();
  if (!normalizedUsername) return DEFAULT_TENANT_ID;

  let user = (
    await db
      .select({ id: adminUsersTable.id, username: adminUsersTable.username })
      .from(adminUsersTable)
      .where(eq(adminUsersTable.username, normalizedUsername))
      .limit(1)
  )[0];

  if (!user) {
    const allUsers = await db.select({ id: adminUsersTable.id, username: adminUsersTable.username }).from(adminUsersTable);
    user = allUsers.find((row) => String(row.username || "").trim().toLowerCase() === normalizedUsername);
  }

  if (!user) return DEFAULT_TENANT_ID;

  const tenantRows = await db
    .select({ tenantId: adminUserTenantsTable.tenantId, role: adminUserTenantsTable.role })
    .from(adminUserTenantsTable)
    .where(eq(adminUserTenantsTable.adminUserId, user.id));

  return pickPreferredAdminTenant(tenantRows)?.tenantId || DEFAULT_TENANT_ID;
}

export function getAdminScope(req: Request): AdminScope | null {
  const session = (req as any).adminSession;
  if (!session) return null;
  return {
    username: String(session.username || "").trim().toLowerCase(),
    isPrimary: !!session.isPrimary,
    hasGlobalAccess: !!session.hasGlobalAccess,
    sellerCode: normalizeSellerCode(session.sellerCode),
    tenantId: String(session.tenantId || "").trim() || DEFAULT_TENANT_ID,
  };
}

export async function verifyCurrentAdminPassword(req: Request, password: string): Promise<boolean> {
  const plain = String(password || "");
  if (!plain) return false;

  const session = (req as any).adminSession as { username?: string } | undefined;
  const sessionUsername = String(session?.username || "").trim().toLowerCase();
  if (!sessionUsername) return false;

  let user = (
    await db
      .select()
      .from(adminUsersTable)
      .where(eq(adminUsersTable.username, sessionUsername))
      .limit(1)
  )[0];

  if (!user) {
    const allUsers = await db.select().from(adminUsersTable);
    user = allUsers.find((u) => u.username.toLowerCase() === sessionUsername);
  }

  if (!user) return false;
  const check = await verifyAdminPassword(plain, user);
  if (check.ok && check.needsRehash) await upgradeAdminPasswordHash(user.id, plain);
  return check.ok;
}

// Utilitário para limpar sessões expiradas do banco
async function purgeExpiredSessions() {
  const now = new Date();
  await db.delete(adminSessionsTable).where(
    lt(adminSessionsTable.expiresAt, now)
  );
}

// --------------------------------------------------------------------------
// Senhas: scrypt (lib/admin-password). Hash antigo (sha256) é aceito e
// regravado no formato novo no primeiro login que conferir.
// --------------------------------------------------------------------------
let dummyAdminPassword: Promise<{ passwordHash: string; salt: string }> | null = null;
function dummyAdminPasswordRecord(): Promise<{ passwordHash: string; salt: string }> {
  if (!dummyAdminPassword) dummyAdminPassword = hashAdminPassword(crypto.randomBytes(16).toString("hex"));
  return dummyAdminPassword;
}

async function upgradeAdminPasswordHash(userId: string, plain: string): Promise<void> {
  try {
    const next = await hashAdminPassword(plain);
    await db.update(adminUsersTable).set(next).where(eq(adminUsersTable.id, userId));
  } catch (err) {
    console.warn("[AdminAuth] não consegui atualizar o hash da senha:", publicErrorMessage(err, "erro"));
  }
}

function getEnvAdminCredentials(): EnvAdminCredential[] {
  const entries: EnvAdminCredential[] = [];

  if (process.env["ADMIN_USERNAME"] && process.env["ADMIN_PASSWORD"]) {
    entries.push({
      username: String(process.env["ADMIN_USERNAME"]).trim().toLowerCase(),
      password: String(process.env["ADMIN_PASSWORD"]),
      isPrimary: true,
    });
  }

  if (process.env["ADMIN_USERNAME_2"] && process.env["ADMIN_PASSWORD_2"]) {
    entries.push({
      username: String(process.env["ADMIN_USERNAME_2"]).trim().toLowerCase(),
      password: String(process.env["ADMIN_PASSWORD_2"]),
      isPrimary: false,
    });
  }

  return entries.filter((item) => item.username && item.password);
}

async function ensureAdminUserFromEnvCredential(credential: EnvAdminCredential): Promise<{ username: string; isPrimary: boolean }> {
  const targetUsername = String(credential.username || "").trim().toLowerCase();
  const { passwordHash, salt } = await hashAdminPassword(credential.password);

  let user = (
    await db
      .select({ id: adminUsersTable.id, username: adminUsersTable.username, isPrimary: adminUsersTable.isPrimary })
      .from(adminUsersTable)
      .where(eq(adminUsersTable.username, targetUsername))
      .limit(1)
  )[0];

  if (!user) {
    const allUsers = await db.select({ id: adminUsersTable.id, username: adminUsersTable.username, isPrimary: adminUsersTable.isPrimary }).from(adminUsersTable);
    user = allUsers.find((row) => String(row.username || "").trim().toLowerCase() === targetUsername);
  }

  if (!user) {
    await db.insert(adminUsersTable).values({
      id: crypto.randomBytes(8).toString("hex"),
      username: targetUsername,
      passwordHash,
      salt,
      isPrimary: credential.isPrimary,
    });

    return { username: targetUsername, isPrimary: credential.isPrimary };
  }

  await db
    .update(adminUsersTable)
    .set({
      passwordHash,
      salt,
      isPrimary: credential.isPrimary,
    })
    .where(eq(adminUsersTable.id, user.id));

  return { username: targetUsername, isPrimary: credential.isPrimary };
}

// --------------------------------------------------------------------------
// Seed admin users from env vars
// --------------------------------------------------------------------------
async function seedFromEnvUsers() {
  const usersToSeed = getEnvAdminCredentials();

  let createdCount = 0;
  for (const u of usersToSeed) {
    const normalizedUsername = u.username.trim().toLowerCase();
    if (!normalizedUsername) continue;

    const existingUser = await db.select({ id: adminUsersTable.id }).from(adminUsersTable).where(eq(adminUsersTable.username, normalizedUsername)).limit(1);
    if (existingUser.length > 0) continue;

    const { passwordHash, salt } = await hashAdminPassword(u.password);
    await db.insert(adminUsersTable).values({
      id:           crypto.randomBytes(8).toString("hex"),
      username:     normalizedUsername,
      passwordHash,
      salt,
      isPrimary:    u.isPrimary,
    });
    createdCount += 1;
  }

  if (createdCount > 0) {
    console.log(`[AdminAuth] Seeded ${createdCount} missing admin user(s) from env vars.`);
  }
}

// Run seed on startup
seedFromEnvUsers().catch(console.error);

// --------------------------------------------------------------------------
// Middleware
// --------------------------------------------------------------------------
export async function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
  try {
    if (ADMIN_AUTH_VERBOSE_LOGS) {
      console.log('[requireAdminAuth] INICIO', { headers: sanitizeHeadersForLog(req.headers), query: req.query });
    }
    const token = getTokenFromRequest(req);
    await purgeExpiredSessions();

    if (!token) {
      if (ADMIN_AUTH_VERBOSE_LOGS) {
        console.log('[requireAdminAuth] Sem token');
      }
      res.status(401).json({ error: "UNAUTHORIZED", message: "Acesso não autorizado." });
      return;
    }
    const sessionRows = await db.select().from(adminSessionsTable).where(eq(adminSessionsTable.token, token)).limit(1);
    if (!sessionRows[0]) {
      if (ADMIN_AUTH_VERBOSE_LOGS) {
        console.log('[requireAdminAuth] Sessão não encontrada para token', redactToken(token));
      }
      res.status(401).json({ error: "UNAUTHORIZED", message: "Acesso não autorizado." });
      return;
    }
    const tenantId = String(sessionRows[0].tenantId || "").trim() || await resolveAdminTenantId(sessionRows[0].username);
    const scope = await resolveLiveAdminScope({ ...sessionRows[0], tenantId });

    if (scope.denied) {
      res.status(403).json({
        error: "FORBIDDEN",
        message: "Usuário admin sem vendedor vinculado.",
      });
      return;
    }

    // Anexa info da sessão para downstream. O vendedor é relido a cada pedido.
    (req as any).adminSession = { ...sessionRows[0], ...scope };
    if (ADMIN_AUTH_VERBOSE_LOGS) {
      console.log('[requireAdminAuth] Sessão OK', {
        username: scope.username,
        isPrimary: scope.isPrimary,
        hasGlobalAccess: scope.hasGlobalAccess,
        sellerCode: scope.sellerCode,
        tenantId: scope.tenantId,
        expiresAt: sessionRows[0].expiresAt,
      });
    }
    next();
  } catch (err) {
    console.error('[requireAdminAuth] Erro:', err);
    respondInternalError(res, "Erro interno na autenticação.", err);
  }
}

/** Admin da loja inteira: superadmin ou admin da filial. O vendedor restrito fica de fora. */
export function requireStoreWideAdmin(req: Request, res: Response, next: NextFunction) {
  const scope = getAdminScope(req);
  if (!scope) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
    return;
  }
  if (!scope.hasGlobalAccess) {
    res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para esta operação da loja." });
    return;
  }
  next();
}

export async function requirePrimaryAdmin(req: Request, res: Response, next: NextFunction) {
  const token = getTokenFromRequest(req);
  await purgeExpiredSessions();

  if (!token) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Acesso não autorizado." });
    return;
  }
  const sessionRows = await db.select().from(adminSessionsTable).where(eq(adminSessionsTable.token, token)).limit(1);
  if (!sessionRows[0] || !sessionRows[0].isPrimary) {
    res.status(403).json({ error: "FORBIDDEN", message: "Apenas o administrador principal pode realizar esta ação." });
    return;
  }
  const tenantId = String(sessionRows[0].tenantId || "").trim() || await resolveAdminTenantId(sessionRows[0].username);
  const scope = await resolveLiveAdminScope({ ...sessionRows[0], tenantId });
  (req as any).adminSession = { ...sessionRows[0], ...scope };
  next();
}

export async function getSessionInfo(req: Request) {
  const token = getTokenFromRequest(req);
  if (!token) return undefined;
  const sessionRows = await db.select().from(adminSessionsTable).where(eq(adminSessionsTable.token, token)).limit(1);
  if (!sessionRows[0]) return undefined;
  const tenantId = String(sessionRows[0].tenantId || "").trim() || await resolveAdminTenantId(sessionRows[0].username);
  return { ...sessionRows[0], ...await resolveLiveAdminScope({ ...sessionRows[0], tenantId }) };
}

// --------------------------------------------------------------------------
// POST /api/admin/login
// --------------------------------------------------------------------------
router.post("/admin/login", async (req, res) => {
  const { username, password } = req.body as { username?: string; password?: string };
  const now = Date.now();
  const typedUsername = typeof username === "string" ? username.trim().toLowerCase() : "";
  const limitKeys = adminLoginKeys(req, typedUsername);

  const limit = adminLoginLimiter.check(limitKeys, now);
  if (limit.blocked) {
    res.setHeader("Retry-After", String(limit.retryAfterSec));
    res.status(429).json({
      error: "RATE_LIMITED",
      message: "Muitas tentativas de login. Tente novamente em instantes.",
      retryAfterSec: limit.retryAfterSec,
    });
    return;
  }

  if (typeof username !== "string" || typeof password !== "string" || !typedUsername || !password) {
    res.status(400).json({ error: "INVALID_INPUT", message: "Usuário e senha são obrigatórios." });
    return;
  }

  const rejectInvalid = () => {
    adminLoginLimiter.registerFailure(limitKeys, now);
    res.status(401).json({ error: "INVALID_CREDENTIALS", message: "Usuário ou senha incorretos." });
  };

  try {
    const normalizedUsername = typedUsername;
    const envCredential = getEnvAdminCredentials().find(
      (item) => item.username === normalizedUsername && safeEqualText(item.password, password),
    );

    const users = await db
      .select()
      .from(adminUsersTable)
      .where(eq(adminUsersTable.username, normalizedUsername))
      .limit(1);

    // Also try case-insensitive via all users (small table)
    let user = users[0];
    if (!user) {
      const allUsers = await db.select().from(adminUsersTable);
      user = allUsers.find(
        (u) => u.username.toLowerCase() === normalizedUsername
      );
    }

    if (!user && envCredential) {
      const synced = await ensureAdminUserFromEnvCredential(envCredential);
      user = {
        ...(await db.select().from(adminUsersTable).where(eq(adminUsersTable.username, synced.username)).limit(1))[0],
      };
    }

    if (!user) {
      // Mesmo custo de uma senha conferida, para o tempo não revelar se o usuário existe.
      await verifyAdminPassword(password, await dummyAdminPasswordRecord());
      rejectInvalid();
      return;
    }

    let check = await verifyAdminPassword(password, user);
    if (!check.ok && envCredential) {
      // A senha da variável de ambiente mudou: regrava no banco e confere de novo.
      const synced = await ensureAdminUserFromEnvCredential(envCredential);
      user = {
        ...(await db.select().from(adminUsersTable).where(eq(adminUsersTable.username, synced.username)).limit(1))[0],
      };
      check = await verifyAdminPassword(password, user);
    }

    if (!user || !check.ok) {
      rejectInvalid();
      return;
    }

    if (check.needsRehash) {
      await upgradeAdminPasswordHash(user.id, password);
    }

    adminLoginLimiter.registerSuccess(limitKeys);

    await purgeExpiredSessions();
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
    const tenantId = await resolveAdminTenantId(user.username);
    await db.insert(adminSessionsTable).values({
      token,
      username: user.username,
      adminUserId: user.id,
      tenantId,
      isPrimary: user.isPrimary ? 1 : 0,
      expiresAt,
      createdAt: new Date(),
    });
    res.cookie(ADMIN_SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      secure: ADMIN_SESSION_COOKIE_SECURE,
      sameSite: ADMIN_SESSION_COOKIE_SAMESITE,
      path: "/api",
      maxAge: TOKEN_TTL_MS,
    });
    const live = await resolveLiveAdminScope({ username: user.username, isPrimary: user.isPrimary, tenantId, adminUserId: user.id });
    res.json({
      token,
      expiresIn: TOKEN_TTL_MS / 1000,
      isPrimary: user.isPrimary,
      username: user.username,
      sellerCode: live.sellerCode,
      hasGlobalAccess: live.hasGlobalAccess,
      tenantId: live.tenantId,
    });
  } catch (err) {
    console.error("[AdminAuth] login error:", err);
    respondInternalError(res, "Erro ao autenticar.", err);
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/logout
// --------------------------------------------------------------------------
router.post("/admin/logout", async (req, res) => {
  try {
    const token = getTokenFromRequest(req);
    if (!token) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Acesso não autorizado." });
      return;
    }

    const sessionRows = await db.select().from(adminSessionsTable).where(eq(adminSessionsTable.token, token)).limit(1);
    if (!sessionRows[0]) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Acesso não autorizado." });
      return;
    }

    await db.delete(adminSessionsTable).where(eq(adminSessionsTable.token, token));
    res.clearCookie(ADMIN_SESSION_COOKIE_NAME, {
      httpOnly: true,
      secure: ADMIN_SESSION_COOKIE_SECURE,
      sameSite: ADMIN_SESSION_COOKIE_SAMESITE,
      path: "/api",
    });
    res.json({ ok: true });
  } catch (err) {
    console.error("[AdminAuth] logout error:", err);
    respondInternalError(res, "Erro ao encerrar sessão.", err);
  }
});

// --------------------------------------------------------------------------
// GET /api/admin/verify
// --------------------------------------------------------------------------
router.get("/admin/verify", requireAdminAuth, async (req, res) => {
  try {
    console.log('[admin/verify] INICIO', {
      username: (req as any).adminSession?.username,
      isPrimary: !!(req as any).adminSession?.isPrimary,
      sellerCode: (req as any).adminSession?.sellerCode ?? null,
      tenantId: (req as any).adminSession?.tenantId ?? DEFAULT_TENANT_ID,
    });
    const session = (req as any).adminSession;
    const scope = getAdminScope(req);
    res.json({
      ok: true,
      isPrimary: !!session?.isPrimary,
      hasGlobalAccess: !!session?.hasGlobalAccess,
      username: session?.username ?? "",
      sellerCode: session?.sellerCode ?? null,
      tenantId: session?.tenantId ?? DEFAULT_TENANT_ID,
      defaultSellerFilter: defaultSellerFilterForAdmin({
        username: scope?.username ?? session?.username,
        tenantId: scope?.tenantId ?? session?.tenantId,
        hasGlobalAccess: scope?.hasGlobalAccess ?? !!session?.hasGlobalAccess,
        sellerCode: scope?.sellerCode ?? session?.sellerCode,
      }),
    });
    console.log('[admin/verify] SUCESSO', { username: session?.username });
  } catch (err) {
    console.error('[admin/verify] Erro:', err);
    respondInternalError(res, "Erro interno no endpoint /admin/verify.", err);
  }
});

// --------------------------------------------------------------------------
// GET /api/admin/users  — list all users (primary admin only)
// --------------------------------------------------------------------------
router.get("/admin/users", requirePrimaryAdmin, async (_req, res) => {
  try {
    const users = await db
      .select({ id: adminUsersTable.id, username: adminUsersTable.username, isPrimary: adminUsersTable.isPrimary, createdAt: adminUsersTable.createdAt })
      .from(adminUsersTable)
      .orderBy(adminUsersTable.createdAt);

    const userIds = users.map((user) => user.id);
    const links = userIds.length === 0
      ? []
      : await db
          .select({
            adminUserId: adminUserTenantsTable.adminUserId,
            tenantId: adminUserTenantsTable.tenantId,
            role: adminUserTenantsTable.role,
            tenantName: tenantsTable.name,
          })
          .from(adminUserTenantsTable)
          .leftJoin(tenantsTable, eq(tenantsTable.id, adminUserTenantsTable.tenantId))
          .where(inArray(adminUserTenantsTable.adminUserId, userIds));

    const linksByUserId = new Map<string, typeof links>();
    for (const link of links) {
      const current = linksByUserId.get(link.adminUserId) || [];
      current.push(link);
      linksByUserId.set(link.adminUserId, current);
    }

    const withScope = [];
    for (const user of users) {
      const preferred = pickPreferredAdminTenant(linksByUserId.get(user.id) || []);
      const tenantId = preferred?.tenantId || DEFAULT_TENANT_ID;
      const tenantName = String(preferred?.tenantName || "").trim() || (tenantId === DEFAULT_TENANT_ID ? "Loja padrão" : tenantId);
      withScope.push({
        ...user,
        tenantId,
        tenantName,
        sellerAccess: await describeSellerAccess(user),
      });
    }
    res.json({ users: withScope });
  } catch (err) {
    console.error("[AdminAuth] list users error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar usuários." });
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/users  — create a new user (primary admin only)
// --------------------------------------------------------------------------
router.get("/admin/seller-scope-options", requirePrimaryAdmin, async (req, res) => {
  try {
    const tenantId = String(req.query.tenantId || "").trim();
    if (!tenantId) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe a loja." });
      return;
    }
    const sellers = await listSellerSlugsForTenant(tenantId);
    if (!sellers) {
      res.status(404).json({ error: "NOT_FOUND", message: "Loja não encontrada." });
      return;
    }
    res.json({ tenantId, sellers });
  } catch (err) {
    console.error("[AdminAuth] seller scope options error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar vendedores." });
  }
});

router.post("/admin/users", requirePrimaryAdmin, async (req, res) => {
  const { username, password, fullAccess, sellerTenantId, sellerSlug } = req.body as {
    username?: string; password?: string; fullAccess?: boolean; sellerTenantId?: string; sellerSlug?: string;
  };

  if (!username || !password) {
    res.status(400).json({ error: "INVALID_INPUT", message: "Usuário e senha são obrigatórios." });
    return;
  }

  if (password.length < 6) {
    res.status(400).json({ error: "INVALID_INPUT", message: "Senha deve ter pelo menos 6 caracteres." });
    return;
  }

  try {
    const { passwordHash: newPasswordHash, salt } = await hashAdminPassword(password);
    const id   = crypto.randomBytes(8).toString("hex");
    const grantPrimary = fullAccess === true;
    if (!grantPrimary) {
      const check = await assertSellerInTenant(String(sellerTenantId || ""), String(sellerSlug || ""));
      if (!check.ok) {
        res.status(400).json({ error: "INVALID_SELLER", message: check.message });
        return;
      }
    }

    await db.insert(adminUsersTable).values({
      id,
      username:     username.trim().toLowerCase(),
      passwordHash: newPasswordHash,
      salt,
      isPrimary:    grantPrimary,
    });
    if (!grantPrimary) {
      const saved = await saveSellerScope({ adminUserId: id, tenantId: String(sellerTenantId || ""), sellerSlug: String(sellerSlug || "") });
      if (!saved.ok) {
        await db.delete(adminUsersTable).where(eq(adminUsersTable.id, id));
        res.status(saved.status).json({ error: "INVALID_SELLER", message: saved.message });
        return;
      }
    }

    res.status(201).json({ id, username: username.trim().toLowerCase(), isPrimary: grantPrimary });
  } catch (err: unknown) {
    const msg = String(err);
    if (msg.includes("unique") || msg.includes("duplicate")) {
      res.status(409).json({ error: "CONFLICT", message: "Usuário já existe." });
    } else {
      console.error("[AdminAuth] create user error:", err);
      res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao criar usuário." });
    }
  }
});

router.patch("/admin/users/:id/seller-scope", requirePrimaryAdmin, async (req, res) => {
  const userId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const clear = req.body?.clear === true;
  try {
    const result = clear
      ? await clearSellerScope(String(userId || ""))
      : await saveSellerScope({
          adminUserId: String(userId || ""),
          tenantId: String(req.body?.tenantId || ""),
          sellerSlug: String(req.body?.sellerSlug || ""),
        });
    if (!result.ok) {
      res.status(result.status).json({ error: "INVALID_SELLER", message: result.message });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("[AdminAuth] seller scope error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao gravar o vendedor do usuário." });
  }
});

async function describeSellerAccess(user: { id: string; username: string; isPrimary: boolean }) {
  if (user.isPrimary) return { kind: "primary", tenantId: null, sellerCode: null };
  const facts = await loadAdminAccessFacts({ adminUserId: user.id });
  if (facts.explicit?.status === "linked") {
    return { kind: "linked", tenantId: facts.explicit.tenantId, sellerCode: facts.explicit.sellerCode };
  }
  if (facts.explicit?.status === "cleared") {
    return { kind: "cleared", tenantId: facts.explicit.tenantId, sellerCode: null };
  }
  if (facts.storeAdminTenantId) return { kind: "store", tenantId: facts.storeAdminTenantId, sellerCode: null };
  const legacy = getAdminSellerScopeMap()[String(user.username || "").trim().toLowerCase()] ?? null;
  if (legacy) return { kind: "legacy", tenantId: DEFAULT_TENANT_ID, sellerCode: legacy };
  return { kind: "none", tenantId: null, sellerCode: null };
}

// --------------------------------------------------------------------------
// PATCH /api/admin/users/:id/access  — toggle full access (primary admin only)
// --------------------------------------------------------------------------
router.patch("/admin/users/:id/access", requirePrimaryAdmin, async (req, res) => {
  const { id } = req.params;
  // Garante que id é string
  const userId = Array.isArray(id) ? id[0] : id;
  const { fullAccess } = req.body as { fullAccess?: boolean };

  if (typeof fullAccess !== "boolean") {
    res.status(400).json({ error: "INVALID_INPUT", message: "fullAccess (boolean) é obrigatório." });
    return;
  }

  try {
    const existing = await db
      .select()
      .from(adminUsersTable)
      .where(eq(adminUsersTable.id, userId))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Usuário não encontrado." });
      return;
    }

    if (!fullAccess) {
      const facts = await loadAdminAccessFacts({ adminUserId: userId });
      const legacy = facts.explicit ? null : getAdminSellerScopeMap()[String(existing[0].username || "").trim().toLowerCase()] ?? null;
      const linked = facts.explicit?.status === "linked" && facts.explicit.sellerValid && facts.explicit.sellerCode;
      if (!linked && !legacy && !facts.storeAdminTenantId) {
        res.status(400).json({ error: "SELLER_REQUIRED", message: "Escolha o vendedor antes de tirar o acesso total." });
        return;
      }
    }

    // Prevent removing the last primary admin
    if (!fullAccess && existing[0].isPrimary) {
      const primaryCount = await db
        .select({ id: adminUsersTable.id })
        .from(adminUsersTable)
        .where(eq(adminUsersTable.isPrimary, true));
      if (primaryCount.length <= 1) {
        res.status(400).json({ error: "INVALID_OP", message: "Deve existir pelo menos um administrador com acesso total." });
        return;
      }
    }

    await db
      .update(adminUsersTable)
      .set({ isPrimary: fullAccess })
      .where(eq(adminUsersTable.id, userId));

    res.json({ ok: true, id, isPrimary: fullAccess });
  } catch (err) {
    console.error("[AdminAuth] toggle access error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao alterar acesso." });
  }
});

// --------------------------------------------------------------------------
// PATCH /api/admin/users/:id/password  — change own password (primary admin) or any user (super)
// --------------------------------------------------------------------------
router.patch("/admin/users/:id/password", requireAdminAuth, async (req, res) => {
  const { id }       = req.params;
  const userId = Array.isArray(id) ? id[0] : id;
  const { password } = req.body as { password?: string };
  const session      = await getSessionInfo(req);

  if (!password || password.length < 6) {
    res.status(400).json({ error: "INVALID_INPUT", message: "Senha deve ter pelo menos 6 caracteres." });
    return;
  }

  if (!session) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Acesso não autorizado." });
    return;
  }

  try {
    const existing = await db
      .select()
      .from(adminUsersTable)
      .where(eq(adminUsersTable.id, userId))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Usuário não encontrado." });
      return;
    }

    const targetUsername = String(existing[0].username || "").trim().toLowerCase();
    const actorUsername = String(session.username || "").trim().toLowerCase();

    // Allow password change if actor is primary admin or is changing their own account.
    if (!session.isPrimary && targetUsername !== actorUsername) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para alterar esta senha." });
      return;
    }

    const { passwordHash: newPasswordHash, salt } = await hashAdminPassword(password);
    await db
      .update(adminUsersTable)
      .set({ passwordHash: newPasswordHash, salt })
      .where(eq(adminUsersTable.id, userId));

    res.json({ ok: true });
  } catch (err) {
    console.error("[AdminAuth] change password error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao alterar senha." });
  }
});

// --------------------------------------------------------------------------
// DELETE /api/admin/users/:id  — delete non-primary user (primary admin only)
// --------------------------------------------------------------------------
router.delete("/admin/users/:id", requirePrimaryAdmin, async (req, res) => {
  const { id } = req.params;
  const userId = Array.isArray(id) ? id[0] : id;

  try {
    const existing = await db
      .select()
      .from(adminUsersTable)
      .where(eq(adminUsersTable.id, userId))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Usuário não encontrado." });
      return;
    }

    if (existing[0].isPrimary) {
      res.status(400).json({ error: "INVALID_OP", message: "Não é possível remover o administrador principal." });
      return;
    }

    await db.delete(adminUsersTable).where(eq(adminUsersTable.id, userId));
    res.json({ ok: true });
  } catch (err) {
    console.error("[AdminAuth] delete user error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao remover usuário." });
  }
});

export default router;
