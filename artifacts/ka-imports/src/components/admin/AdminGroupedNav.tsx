import React from "react";
import { IconLucide } from "@/components/ui/IconLucide";
import { findAdminNavGroup, groupAdminTabs, type AdminNavTab } from "@/components/admin/adminNav";

interface AdminGroupedNavProps {
  /** Abas que o usuário pode ver (já filtradas por permissão). */
  tabs: AdminNavTab[];
  activeTab: string;
  onSelect: (key: string) => void;
}

/**
 * Menu do admin em dois níveis: a linha de cima escolhe a área
 * (Vendas, Envios, Financeiro...) e a de baixo mostra as abas dessa área.
 */
export function AdminGroupedNav({ tabs, activeTab, onSelect }: AdminGroupedNavProps) {
  const groups = React.useMemo(() => groupAdminTabs(tabs), [tabs]);
  const activeGroup = findAdminNavGroup(groups, activeTab) ?? groups[0];

  if (!activeGroup) return null;

  return (
    <nav aria-label="Menu do admin" className="mb-6 bg-white rounded-xl border border-border/60 shadow-sm">
      <div role="tablist" aria-label="Áreas" className="flex gap-1 p-2 overflow-x-auto border-b border-border">
        {groups.map((group) => {
          const isActive = group.id === activeGroup.id;
          return (
            <button
              key={group.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => {
                if (!isActive) onSelect(group.items[0].key);
              }}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-semibold whitespace-nowrap transition-colors ${
                isActive ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <IconLucide name={group.icon} className="w-4 h-4" />
              {group.label}
            </button>
          );
        })}
      </div>
      {activeGroup.items.length > 1 || activeGroup.id !== "inicio" ? (
        <div role="tablist" aria-label={activeGroup.label} className="flex gap-0 overflow-x-auto">
          {activeGroup.items.map(({ key, label, icon, count }) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              onClick={() => onSelect(key)}
              className={`flex items-center gap-2 px-4 py-3 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${
                activeTab === key ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              <IconLucide name={icon} className="w-4 h-4" />
              {label}
              {count !== undefined && (
                <span className="ml-1 bg-primary/10 text-primary text-xs px-1.5 py-0.5 rounded-full">{count}</span>
              )}
            </button>
          ))}
        </div>
      ) : null}
    </nav>
  );
}
