import crypto from "crypto";

/**
 * Senhas de admin.
 *
 * Formato novo (scrypt, do próprio Node, sem dependência nova):
 *   password_hash = "scrypt$<N>$<r>$<p>$<hash hex>" e salt = 16 bytes em hex.
 *
 * Formato antigo: password_hash = sha256(senha + salt) em hex. Continua aceito
 * para não trancar ninguém; quando a senha antiga confere, o login regrava no
 * formato novo (verifyAdminPassword devolve needsRehash = true).
 */

const SCRYPT_PREFIX = "scrypt";
const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
// 128 * N * r = 32 MiB; folga para o limite interno do Node.
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export type AdminPasswordRecord = { passwordHash: string; salt: string };
export type AdminPasswordCheck = { ok: boolean; needsRehash: boolean };

function scryptHex(password: string, salt: string, n: number, r: number, p: number): Promise<string> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, { N: n, r, p, maxmem: SCRYPT_MAXMEM }, (err, key) => {
      if (err) reject(err);
      else resolve(key.toString("hex"));
    });
  });
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(String(a || ""), "utf8");
  const right = Buffer.from(String(b || ""), "utf8");
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Compara dois textos sem vazar pelo tempo onde eles diferem. */
export function safeEqualText(a: string, b: string): boolean {
  const left = crypto.createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const right = crypto.createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return crypto.timingSafeEqual(left, right) && String(a ?? "").length === String(b ?? "").length;
}

export function isLegacyAdminHash(passwordHash: string): boolean {
  return !String(passwordHash || "").startsWith(`${SCRYPT_PREFIX}$`);
}

export function legacyAdminHash(password: string, salt: string): string {
  return crypto.createHash("sha256").update(password + salt).digest("hex");
}

export async function hashAdminPassword(password: string): Promise<AdminPasswordRecord> {
  const salt = crypto.randomBytes(16).toString("hex");
  const hex = await scryptHex(String(password), salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return { passwordHash: `${SCRYPT_PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${hex}`, salt };
}

export async function verifyAdminPassword(password: string, record: AdminPasswordRecord | null | undefined): Promise<AdminPasswordCheck> {
  const plain = String(password ?? "");
  const stored = String(record?.passwordHash || "");
  const salt = String(record?.salt || "");
  if (!plain || !stored) return { ok: false, needsRehash: false };

  if (isLegacyAdminHash(stored)) {
    const ok = safeEqualHex(legacyAdminHash(plain, salt), stored);
    return { ok, needsRehash: ok };
  }

  const parts = stored.split("$");
  if (parts.length !== 5) return { ok: false, needsRehash: false };
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const expected = parts[4];
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n < 2 || r < 1 || p < 1) {
    return { ok: false, needsRehash: false };
  }
  // Recusa parâmetros fora do razoável para não travar o servidor com um registro estranho.
  if (n > 1 << 20 || r > 32 || p > 16) return { ok: false, needsRehash: false };
  let actual: string;
  try {
    actual = await scryptHex(plain, salt, n, r, p);
  } catch {
    return { ok: false, needsRehash: false };
  }
  const ok = safeEqualHex(actual, expected);
  const weaker = n < SCRYPT_N || r < SCRYPT_R || p < SCRYPT_P;
  return { ok, needsRehash: ok && weaker };
}
