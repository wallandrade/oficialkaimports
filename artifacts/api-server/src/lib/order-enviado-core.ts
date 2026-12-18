// Regras puras do "enviado", sem banco: assim o teste roda no CI sem DATABASE_URL.

/** Motoboy marca enviado mesmo se a baixa falhar. O desconto só fica se a Yury aceitar. */
export function isMotoboyEnviadoStockWaiver(pool: string, _code?: string): boolean {
  return pool === "motoboy";
}
