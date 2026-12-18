// Menu do painel admin organizado por área de trabalho.
//
// Este arquivo só diz em qual grupo cada aba fica e em que ordem.
// Quem pode ver cada aba continua sendo decidido em Admin.tsx (a mesma
// lista de abas de antes, com as mesmas regras de permissão); um grupo
// sem nenhuma aba visível para o usuário simplesmente não aparece.

export type AdminNavGroupId =
  | "inicio"
  | "vendas"
  | "catalogo"
  | "envios"
  | "clientes"
  | "marketing"
  | "whatsapp"
  | "financeiro"
  | "sistema";

export interface AdminNavGroup {
  id: AdminNavGroupId;
  label: string;
  icon: string;
  /** Chaves das abas (TabType em Admin.tsx), na ordem em que aparecem. */
  items: readonly string[];
}

export const ADMIN_NAV_GROUPS: readonly AdminNavGroup[] = [
  { id: "inicio", label: "Início", icon: "LayoutDashboard", items: ["painel"] },
  { id: "vendas", label: "Vendas", icon: "QrCode", items: ["orders", "checkout", "seguro"] },
  { id: "catalogo", label: "Catálogo e estoque", icon: "Package", items: ["products", "inventory", "supplierPurchases"] },
  { id: "envios", label: "Envios", icon: "Truck", items: ["fretes", "envioecom", "listaNegra"] },
  { id: "clientes", label: "Clientes", icon: "Users", items: ["customers", "recurringCustomers", "kyc", "support"] },
  { id: "marketing", label: "Marketing", icon: "Megaphone", items: ["coupons", "flashOffers", "orderBumps", "socialProof", "raffles"] },
  { id: "whatsapp", label: "WhatsApp", icon: "MessageCircle", items: ["recuperacao", "automacao"] },
  {
    id: "financeiro",
    label: "Financeiro",
    icon: "Landmark",
    items: ["depositos", "extrato", "webhook", "charges", "despesas", "commissions", "sellers", "affiliates"],
  },
  { id: "sistema", label: "Sistema", icon: "Settings", items: ["users", "lojas", "configuracoes"] },
];

export interface AdminNavTab {
  key: string;
  label: string;
  icon: string;
  count?: number;
}

export interface AdminNavVisibleGroup extends Omit<AdminNavGroup, "items"> {
  items: AdminNavTab[];
}

/**
 * Agrupa as abas que o usuário pode ver. Abas visíveis que não estão em
 * nenhum grupo vão para "Sistema", para nada sumir do menu.
 */
export function groupAdminTabs(visibleTabs: readonly AdminNavTab[]): AdminNavVisibleGroup[] {
  const byKey = new Map(visibleTabs.map((t) => [t.key, t]));
  const placed = new Set<string>();
  const groups: AdminNavVisibleGroup[] = ADMIN_NAV_GROUPS.map((group) => {
    const items: AdminNavTab[] = [];
    for (const key of group.items) {
      const tab = byKey.get(key);
      if (tab && !placed.has(key)) {
        items.push(tab);
        placed.add(key);
      }
    }
    return { id: group.id, label: group.label, icon: group.icon, items };
  });
  const leftovers = visibleTabs.filter((t) => !placed.has(t.key));
  if (leftovers.length > 0) {
    const sistema = groups.find((g) => g.id === "sistema");
    if (sistema) sistema.items.push(...leftovers);
  }
  return groups.filter((g) => g.items.length > 0);
}

export function findAdminNavGroup(groups: readonly AdminNavVisibleGroup[], tabKey: string): AdminNavVisibleGroup | undefined {
  return groups.find((g) => g.items.some((t) => t.key === tabKey));
}
