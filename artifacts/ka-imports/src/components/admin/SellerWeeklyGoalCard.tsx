import { formatCurrency } from "@/lib/utils";

export type SellerWeeklyGoalMarker = {
  amount: number;
  rate: number;
  positionPercent: number;
};

export type SellerWeeklyGoal = {
  enabled: boolean;
  sellerCode?: string;
  weekStart?: string;
  weekEnd?: string;
  weekLabel?: string;
  paidTotal?: number;
  orderCount?: number;
  rate?: number;
  estimatedCommission?: number;
  progressPercent?: number;
  maxTierReached?: boolean;
  nextTier?: { threshold: number; rate: number; remaining: number } | null;
  markers?: SellerWeeklyGoalMarker[];
};

function compactCurrency(value: number): string {
  if (value >= 1000) {
    const thousands = value / 1000;
    const digits = Number.isInteger(thousands) ? 0 : 1;
    return `R$ ${thousands.toFixed(digits).replace(".", ",")} mil`;
  }
  return formatCurrency(value);
}

export function SellerWeeklyGoalCard({ goal }: { goal: SellerWeeklyGoal }) {
  if (!goal.enabled) return null;
  const paidTotal = Number(goal.paidTotal || 0);
  const rate = Number(goal.rate || 0);
  const progress = Math.max(0, Math.min(100, Number(goal.progressPercent || 0)));
  const markers = goal.markers || [];
  const next = goal.nextTier;

  return (
    <div className="mb-5 rounded-2xl border border-amber-200 bg-gradient-to-br from-amber-50 via-white to-emerald-50 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-amber-700">Meta da semana</p>
          <p className="mt-1 text-sm text-amber-900">
            {goal.weekLabel || "Semana atual"}
            {goal.sellerCode ? ` · ${goal.sellerCode}` : ""}
            {typeof goal.orderCount === "number" ? ` · ${goal.orderCount} pedido${goal.orderCount === 1 ? "" : "s"} pago${goal.orderCount === 1 ? "" : "s"}` : ""}
          </p>
        </div>
        <span className="rounded-full bg-amber-600 px-3 py-1 text-sm font-bold text-white">
          {rate.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%
        </span>
      </div>

      <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-3xl font-bold text-emerald-800">{formatCurrency(paidTotal)}</p>
          <p className="text-xs text-emerald-700">Vendas pagas nesta semana</p>
        </div>
        <div className="text-right">
          <p className="text-xs font-semibold uppercase tracking-wide text-amber-700">Comissão estimada</p>
          <p className="text-2xl font-bold text-amber-800">{formatCurrency(Number(goal.estimatedCommission || 0))}</p>
        </div>
      </div>

      <div className="relative mt-5">
        <div className="h-3 overflow-hidden rounded-full bg-amber-100">
          <div
            className="h-full rounded-full bg-gradient-to-r from-amber-400 to-emerald-500 transition-all duration-500"
            style={{ width: `${progress}%` }}
          />
        </div>
        {markers.map((marker) => (
          <div
            key={`${marker.amount}-${marker.rate}`}
            className="absolute top-0 h-3 w-0.5 bg-amber-900/50"
            style={{ left: `${marker.positionPercent}%` }}
          />
        ))}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {markers.map((marker) => (
          <span key={`${marker.amount}-${marker.rate}`} className="rounded-full border border-amber-200 bg-white px-2.5 py-1 text-xs font-semibold text-amber-900">
            {compactCurrency(marker.amount)} · {marker.rate}%
          </span>
        ))}
      </div>

      <p className="mt-3 text-sm font-medium text-amber-950">
        {goal.maxTierReached || !next
          ? "Meta máxima atingida!"
          : `Faltam ${formatCurrency(next.remaining)} para ${next.rate}%`}
      </p>
      <p className="mt-1 text-xs text-amber-800/80">
        A taxa vale para todos os pedidos pagos desta semana e trava no fechamento, depois do domingo.
      </p>
    </div>
  );
}
