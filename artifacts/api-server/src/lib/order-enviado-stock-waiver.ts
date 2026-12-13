/** Motoboy marca enviado mesmo se a baixa falhar. O desconto só fica se a Yury aceitar. */
export function isMotoboyEnviadoStockWaiver(pool: string, _code?: string): boolean {
  return pool === "motoboy";
}
