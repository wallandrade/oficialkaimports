import crypto from "crypto";

// Mesmo formato da API (artifacts/api-server/src/lib/admin-password.ts):
// password_hash = "scrypt$N$r$p$<hash hex>" e salt = 16 bytes em hex.
export function hashAdminPasswordSync(password: string): { passwordHash: string; salt: string } {
  const N = 1 << 15;
  const r = 8;
  const p = 1;
  const salt = crypto.randomBytes(16).toString("hex");
  const hex = crypto.scryptSync(password, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 }).toString("hex");
  return { passwordHash: `scrypt$${N}$${r}$${p}$${hex}`, salt };
}

export function requireEnv(name: string): string {
  const value = String(process.env[name] || "").trim();
  if (!value) {
    console.error(`Defina a variável ${name} antes de rodar este script.`);
    process.exit(1);
  }
  return value;
}
