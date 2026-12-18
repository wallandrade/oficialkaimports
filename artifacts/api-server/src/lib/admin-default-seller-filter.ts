// Constante local: importar tenant-context puxa o banco e quebra o teste sem DATABASE_URL.
const DEFAULT_TENANT_ID = "tenant_loja1";

/**
 * Login com acesso global da loja 1 que abre a Visão Geral já no próprio slug.
 * Não é escopo: o dropdown continua livre, inclusive "Todos os vendedores".
 * Seller-scoped segue o sellerCode da sessão. Filial não entra.
 */
const GLOBAL_ADMIN_DEFAULT_SELLER_FILTER: Readonly<Record<string, string>> = {
  beatrizka_: "beatriz",
};

export function defaultSellerFilterForAdmin(input: {
  username?: string | null;
  tenantId?: string | null;
  hasGlobalAccess?: boolean;
  sellerCode?: string | null;
}): string | null {
  if (!input.hasGlobalAccess) return null;
  if (String(input.sellerCode || "").trim()) return null;
  const tenantId = String(input.tenantId || "").trim() || DEFAULT_TENANT_ID;
  if (tenantId !== DEFAULT_TENANT_ID) return null;
  const username = String(input.username || "").trim().toLowerCase();
  return GLOBAL_ADMIN_DEFAULT_SELLER_FILTER[username] ?? null;
}
