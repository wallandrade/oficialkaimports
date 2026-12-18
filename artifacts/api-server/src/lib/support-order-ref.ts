import crypto from "crypto";

const REF_PREFIX = "r_";

/**
 * Referência opaca de um pedido na central de ajuda. Só quem já sabe o CPF
 * recebe a referência, e ela só vale junto com o mesmo CPF: o id real do
 * pedido não sai na busca pública.
 */
export function buildSupportOrderRef(secret: string, input: { tenantId: string; orderId: string; cpf: string }): string {
  const digest = crypto
    .createHmac("sha256", secret)
    .update(`support-order:${input.tenantId}:${input.orderId}:${input.cpf}`)
    .digest("base64url");
  return `${REF_PREFIX}${digest.slice(0, 32)}`;
}

export function isSupportOrderRef(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(REF_PREFIX) && value.length > REF_PREFIX.length;
}

export function supportOrderRefMatches(
  secret: string,
  ref: string,
  input: { tenantId: string; orderId: string; cpf: string },
): boolean {
  const expected = buildSupportOrderRef(secret, input);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(ref));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
