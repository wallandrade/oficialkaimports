/**
 * O Express casa rotas sem diferenciar maiúsculas e aceita barra no fim.
 * As listas de rotas protegidas usam o caminho já normalizado.
 */
export function normalizeRatePath(path: string): string {
  const collapsed = String(path || "/").toLowerCase().replace(/\/{2,}/g, "/");
  const trimmed = collapsed.replace(/\/+$/, "");
  return trimmed || "/";
}

/** IP que a loja (Vercel) informa: o primeiro do X-Forwarded-For. */
export function forwardedClientIp(xForwardedFor: unknown, fallback: string | undefined): string {
  const first = String(xForwardedFor ?? "").split(",")[0]?.trim();
  return first || fallback || "unknown";
}

/**
 * Limite da segunda contagem, feita pelo IP que conectou de fato no servidor.
 * Ela é mais larga porque várias pessoas podem chegar pelo mesmo IP da Vercel.
 * Multiplicador 0 desliga essa contagem.
 */
export function edgeRateMax(max: number, multiplier: number): number {
  if (!Number.isFinite(multiplier) || multiplier <= 0) return 0;
  return Math.max(1, Math.floor(max * multiplier));
}

export function parseEdgeMultiplier(raw: unknown, fallback = 20): number {
  if (raw == null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
