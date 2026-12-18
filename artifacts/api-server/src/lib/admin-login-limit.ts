/**
 * Limite de tentativas do login do admin.
 *
 * Conta cada senha errada em três lugares:
 * - pelo IP que a loja informa (primeiro do X-Forwarded-For), que o cliente consegue trocar;
 * - pelo IP que conectou de fato no servidor (mais largo, porque a Vercel divide IP);
 * - pelo usuário tentado, que não depende de IP nenhum.
 *
 * Qualquer um dos três bloqueado barra o login por um tempo. Assim trocar o
 * X-Forwarded-For a cada tentativa não libera força bruta contra um usuário.
 */

export type LoginBucket = { count: number; resetAt: number; blockedUntil: number };

export type AdminLoginLimitConfig = {
  windowMs: number;
  blockMs: number;
  maxPerClientIp: number;
  maxPerEdgeIp: number;
  maxPerUser: number;
  maxEntries: number;
};

export type AdminLoginKeys = { clientIp: string; edgeIp: string; username: string };

export type AdminLoginLimiter = {
  check(keys: AdminLoginKeys, now: number): { blocked: false } | { blocked: true; retryAfterSec: number };
  registerFailure(keys: AdminLoginKeys, now: number): void;
  registerSuccess(keys: AdminLoginKeys): void;
  size(): number;
};

function positive(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function adminLoginLimitConfigFromEnv(env: NodeJS.ProcessEnv): AdminLoginLimitConfig {
  const maxPerClientIp = positive(env.ADMIN_LOGIN_RATE_MAX_ATTEMPTS, 8);
  const multiplier = Number(env.ADMIN_LOGIN_EDGE_MULTIPLIER ?? env.RL_EDGE_MULTIPLIER ?? 20);
  return {
    windowMs: positive(env.ADMIN_LOGIN_RATE_WINDOW_MS, 10 * 60 * 1000),
    blockMs: positive(env.ADMIN_LOGIN_RATE_BLOCK_MS, 15 * 60 * 1000),
    maxPerClientIp,
    maxPerEdgeIp: Number.isFinite(multiplier) && multiplier > 0 ? Math.max(1, Math.floor(maxPerClientIp * multiplier)) : 0,
    maxPerUser: positive(env.ADMIN_LOGIN_USER_MAX_ATTEMPTS, 10),
    maxEntries: 20_000,
  };
}

export function createAdminLoginLimiter(config: AdminLoginLimitConfig): AdminLoginLimiter {
  const buckets = new Map<string, LoginBucket>();

  function keysFor(keys: AdminLoginKeys): Array<{ key: string; max: number }> {
    const list: Array<{ key: string; max: number }> = [
      { key: `ip:${keys.clientIp || "unknown"}`, max: config.maxPerClientIp },
      { key: `user:${String(keys.username || "").trim().toLowerCase()}`, max: config.maxPerUser },
    ];
    if (config.maxPerEdgeIp > 0) list.push({ key: `edge:${keys.edgeIp || "unknown"}`, max: config.maxPerEdgeIp });
    return list;
  }

  function cleanup(now: number): void {
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.blockedUntil <= now && bucket.resetAt <= now) buckets.delete(key);
    }
    // Teto de memória: se encher mesmo assim, descarta os mais antigos.
    while (buckets.size > config.maxEntries) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  return {
    check(keys, now) {
      cleanup(now);
      let until = 0;
      for (const { key } of keysFor(keys)) {
        const bucket = buckets.get(key);
        if (bucket && bucket.blockedUntil > now) until = Math.max(until, bucket.blockedUntil);
      }
      if (until > now) return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((until - now) / 1000)) };
      return { blocked: false };
    },
    registerFailure(keys, now) {
      for (const { key, max } of keysFor(keys)) {
        let bucket = buckets.get(key);
        if (!bucket || (bucket.resetAt <= now && bucket.blockedUntil <= now)) {
          bucket = { count: 0, resetAt: now + config.windowMs, blockedUntil: 0 };
          buckets.set(key, bucket);
        }
        bucket.count += 1;
        if (bucket.count >= max) {
          bucket.blockedUntil = Math.max(bucket.blockedUntil, now + config.blockMs);
          bucket.resetAt = Math.max(bucket.resetAt, bucket.blockedUntil);
        }
      }
      cleanup(now);
    },
    registerSuccess(keys) {
      buckets.delete(`ip:${keys.clientIp || "unknown"}`);
      buckets.delete(`user:${String(keys.username || "").trim().toLowerCase()}`);
    },
    size() {
      return buckets.size;
    },
  };
}
