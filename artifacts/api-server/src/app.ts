import "./lib/safe-log-install";
import express, { type ErrorRequestHandler, type Express } from "express";
import { publicErrorMessage, sanitizeHttpBody } from "./lib/safe-log";
import cors from "cors";
import cookieParser from "cookie-parser";
import router from "./routes";
import yuryMotoboyCoverageWebhookRouter from "./routes/yury-motoboy-coverage-webhook";
import yuryInventoryWebhookRouter from "./routes/yury-inventory-webhook";
import { exec } from "child_process";
import crypto from "crypto";
import { db, tenantsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { readCheckoutTokenSecret } from "./lib/checkout-token-secret";
import { edgeRateMax, forwardedClientIp, normalizeRatePath, parseEdgeMultiplier } from "./lib/rate-limit-keys";
import { getSessionInfo } from "./routes/admin-auth";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://ka-imports.com",
  "https://www.ka-imports.com",
];

const SECURITY_ORIGIN_ENFORCE = String(process.env.SECURITY_ORIGIN_ENFORCE || "false").toLowerCase() === "true";

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return origin.trim();
  }
}

function extractOriginHost(origin?: string | null): string {
  if (!origin) return "";
  try {
    return new URL(origin).hostname.trim().toLowerCase();
  } catch {
    return "";
  }
}

function normalizeDomain(value: string): string {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";

  try {
    const parsed = new URL(raw.includes("://") ? raw : `https://${raw}`);
    return parsed.hostname.trim().toLowerCase();
  } catch {
    return raw.replace(/^https?:\/\//, "").split("/")[0]?.split(":")[0]?.trim().toLowerCase() || "";
  }
}

function withDomainVariants(domain: string): string[] {
  const normalized = normalizeDomain(domain);
  if (!normalized) return [];
  const base = normalized.startsWith("www.") ? normalized.slice(4) : normalized;
  return Array.from(new Set([normalized, base, `www.${base}`].filter(Boolean)));
}

function getAllowedOrigins(): Set<string> {
  const fromEnv = String(process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map(normalizeOrigin);
  const values = fromEnv.length > 0 ? fromEnv : DEFAULT_ALLOWED_ORIGINS;
  return new Set(values);
}

const allowedOrigins = getAllowedOrigins();
const tenantAllowedHosts = new Set<string>();
let tenantHostsCacheRefreshedAt = 0;
let tenantHostsRefreshPromise: Promise<void> | null = null;
const TENANT_HOSTS_CACHE_TTL_MS = Number(process.env.CORS_TENANT_HOSTS_CACHE_TTL_MS || 5 * 60 * 1000);

async function refreshTenantAllowedHosts(): Promise<void> {
  const rows = await db
    .select({ domain: tenantsTable.domain })
    .from(tenantsTable);

  tenantAllowedHosts.clear();
  for (const row of rows) {
    for (const host of withDomainVariants(String(row.domain || ""))) {
      tenantAllowedHosts.add(host);
    }
  }
  tenantHostsCacheRefreshedAt = Date.now();
}

async function ensureTenantHostsCacheFresh(): Promise<void> {
  const now = Date.now();
  if (now - tenantHostsCacheRefreshedAt <= TENANT_HOSTS_CACHE_TTL_MS && tenantAllowedHosts.size > 0) {
    return;
  }
  if (!tenantHostsRefreshPromise) {
    tenantHostsRefreshPromise = refreshTenantAllowedHosts()
      .catch((err) => {
        console.warn("[SECURITY] Failed to refresh tenant CORS hosts:", err);
      })
      .finally(() => {
        tenantHostsRefreshPromise = null;
      });
  }
  await tenantHostsRefreshPromise;
}

async function isTenantHostFromDb(host: string): Promise<boolean> {
  const normalizedHost = normalizeDomain(host);
  if (!normalizedHost) return false;

  await ensureTenantHostsCacheFresh();
  if (tenantAllowedHosts.has(normalizedHost)) return true;

  const candidates = normalizedHost.startsWith("www.") ? [normalizedHost, normalizedHost.slice(4)] : [normalizedHost, `www.${normalizedHost}`];
  for (const candidate of candidates.map(normalizeDomain)) {
    if (!candidate) continue;
    const row = await db
      .select({ id: tenantsTable.id, domain: tenantsTable.domain })
      .from(tenantsTable)
      .where(eq(tenantsTable.domain, candidate))
      .limit(1);

    if (row[0]?.id) {
      for (const aliasHost of withDomainVariants(String(row[0].domain || candidate))) {
        tenantAllowedHosts.add(aliasHost);
      }
      return true;
    }
  }

  return false;
}

function isOriginAllowed(origin?: string | null): boolean {
  if (!origin) return true;
  if (allowedOrigins.has(normalizeOrigin(origin))) return true;

  const host = extractOriginHost(origin);
  return !!host && tenantAllowedHosts.has(host);
}

async function isOriginAllowedAsync(origin?: string | null): Promise<boolean> {
  if (isOriginAllowed(origin)) return true;
  const host = extractOriginHost(origin);
  if (!host) return false;
  return isTenantHostFromDb(host);
}

function getRefererOrigin(referer?: string | null): string | null {
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

const sensitivePublicWritePaths = new Set([
  "/api/orders",
  "/api/checkout/pix",
  "/api/pix/generate",
  "/api/custom-charges",
  "/api/support/orders-by-cpf",
  "/api/support/tickets",
]);

const sensitivePublicWritePathPatterns = [
  /^\/api\/raffles\/reservations\/[^/]+\/refresh-pix$/,
  /^\/api\/kyc\/[^/]+$/,
  /^\/api\/kyc\/[^/]+\/verify$/,
];

const sensitivePublicReadPaths = new Set([
  "/api/raffles/reservations/lookup",
]);

const sensitivePublicReadPathPatterns = [
  /^\/api\/kyc\/check-cpf\/[^/]+$/,
  /^\/api\/kyc\/[^/]+$/,
];

const CHECKOUT_TOKEN_TTL_MS = Number(process.env.CHECKOUT_TOKEN_TTL_MS || 5 * 60 * 1000);
const CHECKOUT_TOKEN_SECRET = readCheckoutTokenSecret();

type CheckoutTokenPayload = {
  ts: number;
  nonce: string;
  uaHash: string;
};

function toBase64Url(value: Buffer | string): string {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

function hashUserAgent(ua: string): string {
  return crypto.createHash("sha256").update(ua || "unknown").digest("hex");
}

function signCheckoutPayload(payloadB64: string): string {
  return toBase64Url(
    crypto.createHmac("sha256", CHECKOUT_TOKEN_SECRET).update(payloadB64).digest(),
  );
}

function createCheckoutToken(userAgent: string): string {
  const payload: CheckoutTokenPayload = {
    ts: Date.now(),
    nonce: crypto.randomBytes(8).toString("hex"),
    uaHash: hashUserAgent(userAgent),
  };
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signature = signCheckoutPayload(payloadB64);
  return `${payloadB64}.${signature}`;
}

function verifyCheckoutToken(token: string, userAgent: string): boolean {
  const [payloadB64, signature] = token.split(".");
  if (!payloadB64 || !signature) return false;

  const expectedSignature = signCheckoutPayload(payloadB64);
  if (signature !== expectedSignature) return false;

  let payload: CheckoutTokenPayload;
  try {
    payload = JSON.parse(fromBase64Url(payloadB64).toString("utf8")) as CheckoutTokenPayload;
  } catch {
    return false;
  }

  if (!payload?.ts || !payload?.uaHash) return false;
  const age = Date.now() - Number(payload.ts);
  if (age < 0 || age > CHECKOUT_TOKEN_TTL_MS) return false;
  if (payload.uaHash !== hashUserAgent(userAgent)) return false;
  return true;
}

type RateLimitRule = {
  windowMs: number;
  max: number;
};

type RateBucket = {
  count: number;
  resetAt: number;
};

const publicWriteRateRules: Record<string, RateLimitRule> = {
  "/api/orders": {
    windowMs: Number(process.env.RL_PUBLIC_ORDERS_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_ORDERS_MAX || 40),
  },
  "/api/checkout/pix": {
    windowMs: Number(process.env.RL_PUBLIC_CHECKOUT_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_CHECKOUT_MAX || 40),
  },
  "/api/pix/generate": {
    windowMs: Number(process.env.RL_PUBLIC_PIX_GENERATE_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_PIX_GENERATE_MAX || 12),
  },
  "/api/custom-charges": {
    windowMs: Number(process.env.RL_PUBLIC_CUSTOM_CHARGES_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_CUSTOM_CHARGES_MAX || 25),
  },
  "/api/support/orders-by-cpf": {
    windowMs: Number(process.env.RL_PUBLIC_SUPPORT_LOOKUP_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_SUPPORT_LOOKUP_MAX || 40),
  },
  "/api/support/tickets": {
    windowMs: Number(process.env.RL_PUBLIC_SUPPORT_TICKETS_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_SUPPORT_TICKETS_MAX || 20),
  },
  "/api/raffles/reservations/:id/refresh-pix": {
    windowMs: Number(process.env.RL_PUBLIC_RAFFLE_REFRESH_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_RAFFLE_REFRESH_MAX || 12),
  },
  "/api/kyc/:orderId": {
    windowMs: Number(process.env.RL_PUBLIC_KYC_SUBMIT_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_KYC_SUBMIT_MAX || 12),
  },
  "/api/kyc/:orderId/verify": {
    windowMs: Number(process.env.RL_PUBLIC_KYC_VERIFY_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_KYC_VERIFY_MAX || 10),
  },
};

const publicReadRateRules: Record<string, RateLimitRule> = {
  "/api/raffles/reservations/lookup": {
    windowMs: Number(process.env.RL_PUBLIC_RAFFLE_LOOKUP_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_RAFFLE_LOOKUP_MAX || 25),
  },
  "/api/kyc/check-cpf/:cpf": {
    windowMs: Number(process.env.RL_PUBLIC_KYC_CHECK_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_KYC_CHECK_MAX || 40),
  },
  "/api/kyc/:orderId": {
    windowMs: Number(process.env.RL_PUBLIC_KYC_LOOKUP_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_KYC_LOOKUP_MAX || 25),
  },
};

const rateBuckets = new Map<string, RateBucket>();
const readRateBuckets = new Map<string, RateBucket>();

function isSensitivePublicWritePath(rawPath: string): boolean {
  const path = normalizeRatePath(rawPath);
  if (sensitivePublicWritePaths.has(path)) return true;
  return sensitivePublicWritePathPatterns.some((pattern) => pattern.test(path));
}

function isSensitivePublicReadPath(rawPath: string): boolean {
  const path = normalizeRatePath(rawPath);
  if (sensitivePublicReadPaths.has(path)) return true;
  return sensitivePublicReadPathPatterns.some((pattern) => pattern.test(path));
}

function resolvePublicWriteRule(rawPath: string): RateLimitRule | undefined {
  const path = normalizeRatePath(rawPath);
  const direct = publicWriteRateRules[path];
  if (direct) return direct;
  if (/^\/api\/raffles\/reservations\/[^/]+\/refresh-pix$/.test(path)) {
    return publicWriteRateRules["/api/raffles/reservations/:id/refresh-pix"];
  }
  if (/^\/api\/kyc\/[^/]+$/.test(path)) {
    return publicWriteRateRules["/api/kyc/:orderId"];
  }
  if (/^\/api\/kyc\/[^/]+\/verify$/.test(path)) {
    return publicWriteRateRules["/api/kyc/:orderId/verify"];
  }
  return undefined;
}

function resolvePublicReadRule(rawPath: string): RateLimitRule | undefined {
  const path = normalizeRatePath(rawPath);
  const direct = publicReadRateRules[path];
  if (direct) return direct;
  if (/^\/api\/kyc\/check-cpf\/[^/]+$/.test(path)) {
    return publicReadRateRules["/api/kyc/check-cpf/:cpf"];
  }
  if (/^\/api\/kyc\/[^/]+$/.test(path)) {
    return publicReadRateRules["/api/kyc/:orderId"];
  }
  return undefined;
}

function verifyCheckoutTokenOrReject(req: express.Request, res: express.Response): boolean {
  const checkoutToken = req.get("x-checkout-token") || "";
  if (!checkoutToken || !verifyCheckoutToken(checkoutToken, req.get("user-agent") || "")) {
    console.warn("[SECURITY] Missing/invalid checkout token", {
      path: req.path,
      ip: getIp(req),
      origin: req.get("origin"),
      ua: req.get("user-agent"),
    });
    res.status(403).json({
      error: "INVALID_CHECKOUT_TOKEN",
      message: "Sessão de checkout inválida. Recarregue a página e tente novamente.",
    });
    return false;
  }
  return true;
}

function getIp(req: express.Request): string {
  return forwardedClientIp(req.get("x-forwarded-for"), req.ip);
}

// IP que conectou no servidor (o proxy de confiança acrescenta no fim do X-Forwarded-For).
// O cliente não consegue trocar esse valor; quem passa pela Vercel divide o IP da Vercel.
function getEdgeIp(req: express.Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

const RL_EDGE_MULTIPLIER = parseEdgeMultiplier(process.env.RL_EDGE_MULTIPLIER);

type RateLimitDecision = { limited: false } | { limited: true; retryAfterSec: number; key: "client" | "edge"; count: number; max: number };

function bumpBucket(buckets: Map<string, RateBucket>, key: string, windowMs: number, max: number, now: number): { limited: boolean; bucket: RateBucket } {
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    const fresh = { count: 1, resetAt: now + windowMs };
    buckets.set(key, fresh);
    return { limited: false, bucket: fresh };
  }
  if (current.count >= max) return { limited: true, bucket: current };
  current.count += 1;
  return { limited: false, bucket: current };
}

// Conta duas vezes: pelo IP informado pela loja e pelo IP que conectou de fato.
function consumePublicRateLimit(
  buckets: Map<string, RateBucket>,
  req: express.Request,
  rule: RateLimitRule,
  now: number,
): RateLimitDecision {
  const path = normalizeRatePath(req.path);
  const clientMax = rule.max;
  const client = bumpBucket(buckets, `${path}|${getIp(req)}`, rule.windowMs, clientMax, now);
  if (client.limited) {
    return { limited: true, key: "client", count: client.bucket.count, max: clientMax, retryAfterSec: Math.max(1, Math.ceil((client.bucket.resetAt - now) / 1000)) };
  }
  const edgeMax = edgeRateMax(rule.max, RL_EDGE_MULTIPLIER);
  if (edgeMax <= 0) return { limited: false };
  const edge = bumpBucket(buckets, `${path}|edge|${getEdgeIp(req)}`, rule.windowMs, edgeMax, now);
  if (edge.limited) {
    return { limited: true, key: "edge", count: edge.bucket.count, max: edgeMax, retryAfterSec: Math.max(1, Math.ceil((edge.bucket.resetAt - now) / 1000)) };
  }
  return { limited: false };
}

// Só uma sessão de admin válida e dentro do prazo dispensa o token anti-robô e o limite.
async function hasValidAdminSession(req: express.Request): Promise<boolean> {
  if (!req.get("authorization")) return false;
  try {
    const session = await getSessionInfo(req);
    if (!session) return false;
    const expiresAt = session.expiresAt instanceof Date ? session.expiresAt.getTime() : new Date(String(session.expiresAt)).getTime();
    return Number.isFinite(expiresAt) && expiresAt > Date.now();
  } catch {
    return false;
  }
}

function cleanupExpiredRateBuckets(now: number): void {
  for (const [key, bucket] of rateBuckets.entries()) {
    if (bucket.resetAt <= now) {
      rateBuckets.delete(key);
    }
  }
}

const app: Express = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use((_req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = ((body?: unknown) => {
    try {
      return originalJson(sanitizeHttpBody(body));
    } catch {
      return originalJson({ error: true, message: "Erro interno." });
    }
  }) as typeof res.json;
  next();
});

if (!process.env.CORS_ALLOWED_ORIGINS) {
  console.info("[SECURITY] CORS_ALLOWED_ORIGINS não definido. Usando fallback interno.");
}

// Selective logging middleware - only log sensitive paths and errors
const VERBOSE_LOG_PATHS = new Set([
  "/api/orders",
  "/api/admin",
  "/api/checkout/pix",
  "/api/kyc",
  "/api/raffles/reservations",
  "/api/custom-charges",
]);

const NOISY_LOG_PATH_PREFIXES = [
  "/api/admin/tracking/live",
];

const LOG_REQUEST_HEADERS = String(process.env.LOG_REQUEST_HEADERS || "false").toLowerCase() === "true";

function isNoisyLogPath(path: string): boolean {
  return NOISY_LOG_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function redactCampaignWebhookUrl(url: string): string {
  return String(url || "").replace(/(\/api\/whatsapp\/campaigns\/inbound\/)[^/?#]+/i, "$1[REDACTED]");
}

app.use((req, res, next) => {
  // Only log if it's a sensitive path or development mode, excluding known poll endpoints.
  const isVerbosePath = Array.from(VERBOSE_LOG_PATHS).some((path) => req.path.startsWith(path));
  const shouldLog = (process.env.NODE_ENV === "development" || isVerbosePath) && !isNoisyLogPath(req.path);

  if (shouldLog) {
    const startedAt = Date.now();
    res.on("finish", () => {
      if (LOG_REQUEST_HEADERS) {
        const safeHeaders = {
          ...req.headers,
          authorization: req.headers.authorization ? "[REDACTED]" : undefined,
          cookie: req.headers.cookie ? "[REDACTED]" : undefined,
        };
        console.log(`[REQ] ${req.method} ${redactCampaignWebhookUrl(req.originalUrl)} -> ${res.statusCode} ${Date.now() - startedAt}ms | headers:`, safeHeaders);
      } else {
        console.log(`[REQ] ${req.method} ${redactCampaignWebhookUrl(req.originalUrl)} -> ${res.statusCode} ${Date.now() - startedAt}ms`);
      }
    });
  }
  next();
});

app.use("/api/webhooks/yury/motoboy-coverage", express.raw({ type: () => true, limit: "1mb" }), yuryMotoboyCoverageWebhookRouter);
app.use("/webhooks/yury/motoboy-coverage", express.raw({ type: () => true, limit: "1mb" }), yuryMotoboyCoverageWebhookRouter);
app.use("/api/webhooks/yury/inventory", express.raw({ type: () => true, limit: "1mb" }), yuryInventoryWebhookRouter);
app.use("/webhooks/yury/inventory", express.raw({ type: () => true, limit: "1mb" }), yuryInventoryWebhookRouter);

const apiCors = cors({
  origin: async (origin, callback) => {
    if (await isOriginAllowedAsync(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error("CORS_ORIGIN_DENIED"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Yury-Signature", "X-Yury-Timestamp", "X-Yury-Event-Id", "x-whatsapp-support-token", "x-zapi-campaign-webhook-secret"],
});

app.use((req, res, next) => {
  if (req.path !== "/api/whatsapp/support/inbound") {
    apiCors(req, res, next);
    return;
  }
  const origin = req.get("origin");
  res.setHeader("Access-Control-Allow-Origin", origin || "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-whatsapp-support-token");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), payment=()");
  next();
});

app.use(cookieParser());
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

app.get("/api/security/checkout-token", (req, res) => {
  const origin = req.get("origin");
  if (origin && !isOriginAllowed(origin)) {
    res.status(403).json({ error: "FORBIDDEN_ORIGIN", message: "Origem não autorizada." });
    return;
  }

  const token = createCheckoutToken(req.get("user-agent") || "");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  res.json({ token, expiresInMs: CHECKOUT_TOKEN_TTL_MS });
});

// Emergency anti-clone gate: reject non-official browser origins on public write routes.
app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    next();
    return;
  }

  if (!isSensitivePublicWritePath(req.path)) {
    next();
    return;
  }

  const origin = req.get("origin");
  const referer = req.get("referer");
  const refererOrigin = getRefererOrigin(referer);

  const hasSuspiciousOrigin = Boolean(origin && !isOriginAllowed(origin));
  const hasSuspiciousReferer = Boolean(refererOrigin && !isOriginAllowed(refererOrigin));

  if (hasSuspiciousOrigin || hasSuspiciousReferer) {
    const logPayload = {
      path: req.path,
      origin,
      referer,
      refererOrigin,
      ip: req.ip,
      ua: req.get("user-agent"),
    };

    if (SECURITY_ORIGIN_ENFORCE) {
      console.warn("[SECURITY] Blocked public write by suspicious origin/referer", logPayload);
      res.status(403).json({ error: "FORBIDDEN_ORIGIN", message: "Origem não autorizada." });
      return;
    }

    console.warn("[SECURITY] Suspicious origin/referer detected (monitor mode)", logPayload);
  }

  next();
});

// Emergency anti-abuse limiter for public write endpoints.
app.use(async (req, res, next) => {
  if (!isSensitivePublicWritePath(req.path) || req.method !== "POST") {
    next();
    return;
  }

  // Admin logado (ex.: cobrança criada no painel) não precisa do token anti-robô.
  if (await hasValidAdminSession(req)) {
    next();
    return;
  }

  const path = normalizeRatePath(req.path);

  // Backward compatibility: allow checkout order creation from official origins
  // even if an old frontend bundle misses x-checkout-token.
  let skipToken = false;
  if (path === "/api/orders") {
    const origin = req.get("origin");
    const refererOrigin = getRefererOrigin(req.get("referer"));
    const originAllowed = !origin || isOriginAllowed(origin);
    const refererAllowed = !refererOrigin || isOriginAllowed(refererOrigin);
    skipToken = originAllowed && refererAllowed && !req.get("x-checkout-token");
  }

  if (!skipToken && !verifyCheckoutTokenOrReject(req, res)) return;

  const rule = resolvePublicWriteRule(path);
  if (!rule || rule.max <= 0 || rule.windowMs <= 0) {
    next();
    return;
  }

  const now = Date.now();
  cleanupExpiredRateBuckets(now);

  const decision = consumePublicRateLimit(rateBuckets, req, rule, now);
  if (decision.limited) {
    res.setHeader("Retry-After", String(decision.retryAfterSec));
    console.warn("[SECURITY] Rate limit exceeded", {
      path,
      ip: decision.key === "edge" ? getEdgeIp(req) : getIp(req),
      key: decision.key,
      count: decision.count,
      max: decision.max,
      retryAfterSec: decision.retryAfterSec,
      ua: req.get("user-agent"),
    });
    res.status(429).json({
      error: "RATE_LIMITED",
      message: "Muitas tentativas. Tente novamente em instantes.",
      retryAfterSec: decision.retryAfterSec,
    });
    return;
  }

  next();
});

// Protection for sensitive public read endpoints that expose customer-linked records.
app.use((req, res, next) => {
  const path = normalizeRatePath(req.path);
  const isRaffleLookupPost = req.method === "POST" && path === "/api/raffles/reservations/lookup";
  if ((req.method !== "GET" && !isRaffleLookupPost) || !isSensitivePublicReadPath(path)) {
    next();
    return;
  }

  if (!verifyCheckoutTokenOrReject(req, res)) return;

  const rule = resolvePublicReadRule(path);
  if (!rule || rule.max <= 0 || rule.windowMs <= 0) {
    next();
    return;
  }

  const now = Date.now();
  cleanupExpiredRateBuckets(now);
  for (const [key, bucket] of readRateBuckets.entries()) {
    if (bucket.resetAt <= now) readRateBuckets.delete(key);
  }

  const decision = consumePublicRateLimit(readRateBuckets, req, rule, now);
  if (decision.limited) {
    res.setHeader("Retry-After", String(decision.retryAfterSec));
    if (decision.key === "edge") {
      console.warn("[SECURITY] Read rate limit exceeded", { path, key: decision.key, count: decision.count, max: decision.max });
    }
    res.status(429).json({
      error: "RATE_LIMITED",
      message: "Muitas tentativas. Tente novamente em instantes.",
      retryAfterSec: decision.retryAfterSec,
    });
    return;
  }

  next();
});

app.get("/", (_req, res) => {
  res.status(200).send("OK");
});

app.get("/force-migrate", (req, res) => {
  if (process.env.ENABLE_FORCE_MIGRATE !== "true") {
    res.status(404).json({ error: "NOT_FOUND" });
    return;
  }

  const maintenanceKey = process.env.FORCE_MIGRATE_KEY;
  const providedKey = req.get("x-maintenance-key");
  if (!maintenanceKey || providedKey !== maintenanceKey) {
    res.status(403).json({ error: "FORBIDDEN", message: "Acesso negado." });
    return;
  }

  exec(
    "cd ../../lib/db && npx --yes drizzle-kit push --force --config ./drizzle.config.ts",
    { cwd: process.cwd() },
    (error, stdout, stderr) => {
      res.json({ error: error?.message, stdout, stderr, cwd: process.cwd(), date: new Date().toISOString() });
    }
  );
});

app.get("/health", (req, res) => {
  res.send("OK");
});


app.use("/api", router);

// Middleware global de tratamento de erros. A mensagem pública nunca inclui SQL.
const reportUnhandledError: ErrorRequestHandler = (err, _req, res, next) => {
  console.error("[GLOBAL ERROR]", err);
  if (res.headersSent) {
    next();
    return;
  }
  const record = err as { status?: number; statusCode?: number };
  const status = Number(record?.status || record?.statusCode || 500);
  const safeStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;
  res.status(safeStatus).json({
    error: true,
    message: publicErrorMessage(err, "Internal Server Error"),
  });
};

app.use(reportUnhandledError);

export default app;
