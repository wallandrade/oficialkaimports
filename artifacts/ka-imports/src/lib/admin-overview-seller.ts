const LOJA1 = "tenant_loja1";
export const OVERVIEW_ALL_SELLERS = "all";

/**
 * Filtro inicial da Visão Geral. "all" é "Todos os vendedores".
 * Só aplica o default quando o verify manda um slug e o login é global da loja 1,
 * sem sellerCode. Filial e seller-scoped ficam em "all" (o escopo deles não muda).
 */
export function initialOverviewSellerFilter(input: {
  defaultSellerFilter?: string | null;
  hasGlobalAccess: boolean;
  tenantId?: string | null;
  sellerCode?: string | null;
}): string {
  if (!input.hasGlobalAccess) return OVERVIEW_ALL_SELLERS;
  if (String(input.sellerCode || "").trim()) return OVERVIEW_ALL_SELLERS;
  const tenantId = String(input.tenantId || "").trim() || LOJA1;
  if (tenantId !== LOJA1) return OVERVIEW_ALL_SELLERS;
  const preferred = String(input.defaultSellerFilter || "").trim().toLowerCase();
  if (!preferred || preferred === OVERVIEW_ALL_SELLERS) return OVERVIEW_ALL_SELLERS;
  return preferred;
}

/** Consulta da barra Meta semanal a partir do filtro da Visão Geral. */
export function weeklyGoalQuery(input: {
  hasGlobalAccess: boolean;
  statsSeller: string;
}): { skip: true } | { skip: false; sellerCode: string | null } {
  const seller = String(input.statsSeller || "").trim().toLowerCase();
  if (input.hasGlobalAccess && (seller === "" || seller === OVERVIEW_ALL_SELLERS)) {
    return { skip: true };
  }
  if (input.hasGlobalAccess) return { skip: false, sellerCode: seller };
  return { skip: false, sellerCode: null };
}
