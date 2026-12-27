import { Router, type IRouter } from "express";
import { db, sellersTable } from "@workspace/db";
import { and, eq, isNull, or } from "drizzle-orm";
import { getAdminScope, requireAdminAuth } from "./admin-auth";
import { DEFAULT_TENANT_ID, requirePublicTenantId } from "../lib/tenant-context";
import {
  DEFAULT_WEEKLY_GOAL_TIERS,
  parseWeeklyGoalTiers,
  weeklyTierAllowedForTenant,
  type WeeklyGoalTier,
} from "../lib/seller-weekly-goal";

const router: IRouter = Router();

function canManageSellers(scope: ReturnType<typeof getAdminScope>): boolean {
  if (!scope) return false;
  return scope.hasGlobalAccess;
}

function sameSellerTenant(rowTenant: string | null | undefined, sessionTenant: string): boolean {
  const row = String(rowTenant || "").trim() || DEFAULT_TENANT_ID;
  const session = String(sessionTenant || "").trim() || DEFAULT_TENANT_ID;
  return row === session;
}

function sellerOwnedWhere(tenantId: string) {
  if (tenantId === DEFAULT_TENANT_ID) {
    return or(eq(sellersTable.tenantId, tenantId), isNull(sellersTable.tenantId), eq(sellersTable.tenantId, ""));
  }
  return eq(sellersTable.tenantId, tenantId);
}

function errorChain(err: unknown): object[] {
  const chain: object[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function isDuplicateKey(err: unknown): boolean {
  return errorChain(err).some((item) => {
    const record = item as { code?: unknown; errno?: unknown };
    return String(record.code || "") === "ER_DUP_ENTRY" || Number(record.errno) === 1062;
  });
}

function isSlugConflict(err: unknown): boolean {
  return errorChain(err).some((item) => item instanceof SellerSlugConflict || (item as { message?: unknown }).message === "SLUG_IN_OTHER_STORE");
}

class SellerSlugConflict extends Error {
  constructor() {
    super("SLUG_IN_OTHER_STORE");
  }
}

function sellerPayload(row: {
  slug: string;
  whatsapp: string;
  hasCommission: boolean;
  commissionRate: string | number | null;
  commissionMode?: string | null;
  weeklyGoalTiers?: unknown;
}, tenantId: string) {
  const storedMode = String(row.commissionMode || "flat") === "weekly_tier" ? "weekly_tier" : "flat";
  const commissionMode = weeklyTierAllowedForTenant(tenantId) ? storedMode : "flat";
  return {
    slug: row.slug,
    whatsapp: row.whatsapp,
    hasCommission: row.hasCommission,
    commissionRate: Number(row.commissionRate ?? 0),
    commissionMode,
    weeklyGoalTiers: commissionMode === "weekly_tier" ? parseWeeklyGoalTiers(row.weeklyGoalTiers) : null,
  };
}

async function saveSellerInOwnStore(input: {
  tenantId: string;
  slug: string;
  whatsapp: string;
  hasCommission: boolean;
  commissionRate: string;
  commissionMode?: "flat" | "weekly_tier";
  weeklyGoalTiers?: WeeklyGoalTier[] | null;
}) {
  const writeOwnRow = async (executor: Pick<typeof db, "update">) => {
    const patch: {
      whatsapp: string;
      hasCommission: boolean;
      commissionRate: string;
      updatedAt: Date;
      commissionMode?: string;
      weeklyGoalTiers?: WeeklyGoalTier[] | null;
    } = {
      whatsapp: input.whatsapp,
      hasCommission: input.hasCommission,
      commissionRate: input.commissionRate,
      updatedAt: new Date(),
    };
    if (input.commissionMode) {
      patch.commissionMode = input.commissionMode;
      patch.weeklyGoalTiers = input.commissionMode === "weekly_tier"
        ? (input.weeklyGoalTiers || DEFAULT_WEEKLY_GOAL_TIERS.map((tier) => ({ ...tier })))
        : input.weeklyGoalTiers ?? null;
    }
    await executor.update(sellersTable)
      .set(patch)
      .where(and(eq(sellersTable.slug, input.slug), sellerOwnedWhere(input.tenantId)));
  };

  try {
    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ tenantId: sellersTable.tenantId })
        .from(sellersTable)
        .where(eq(sellersTable.slug, input.slug))
        .limit(1);
      if (existing && !sameSellerTenant(existing.tenantId, input.tenantId)) {
        throw new SellerSlugConflict();
      }
      if (existing) {
        await writeOwnRow(tx);
        return;
      }
      await tx.insert(sellersTable).values({
        slug: input.slug,
        tenantId: input.tenantId,
        whatsapp: input.whatsapp,
        hasCommission: input.hasCommission,
        commissionRate: input.commissionRate,
        commissionMode: input.commissionMode || "flat",
        weeklyGoalTiers: input.commissionMode === "weekly_tier"
          ? (input.weeklyGoalTiers || DEFAULT_WEEKLY_GOAL_TIERS.map((tier) => ({ ...tier })))
          : null,
        updatedAt: new Date(),
      });
    });
  } catch (err) {
    if (isSlugConflict(err)) return false;
    if (!isDuplicateKey(err)) throw err;
    const [row] = await db
      .select({ tenantId: sellersTable.tenantId })
      .from(sellersTable)
      .where(eq(sellersTable.slug, input.slug))
      .limit(1);
    if (!row || !sameSellerTenant(row.tenantId, input.tenantId)) return false;
    await writeOwnRow(db);
  }
  return true;
}

/**
 * Páginas da loja criadas depois que já havia vendedores cadastrados: o link
 * ka-imports.com/<nome> abre a página, não o vendedor, então o nome não pode
 * virar código de vendedor novo.
 */
const STORE_ROUTE_SLUGS: ReadonlySet<string> = new Set(["calculadora"]);

/** GET /api/sellers — public, returns all sellers [{slug, whatsapp}] */
router.get("/sellers", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req, res);
    if (!tenantId) return;
    const rows = await db.select({
      slug:     sellersTable.slug,
      whatsapp: sellersTable.whatsapp,
    }).from(sellersTable).where(eq(sellersTable.tenantId, tenantId));
    res.json({ sellers: rows });
  } catch {
    res.json({ sellers: [] });
  }
});

/** GET /api/sellers/:slug — public, returns single seller or 404 */
router.get("/sellers/:slug", async (req, res) => {
  try {
    const tenantId = await requirePublicTenantId(req, res);
    if (!tenantId) return;
    const slug = String(req.params.slug);
    const rows = await db.select({
      slug:     sellersTable.slug,
      whatsapp: sellersTable.whatsapp,
    }).from(sellersTable).where(and(eq(sellersTable.tenantId, tenantId), eq(sellersTable.slug, slug.toLowerCase())));
    if (!rows[0]) { res.status(404).json({ error: "NOT_FOUND" }); return; }
    res.json(rows[0]);
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** GET /api/admin/sellers — admin only, returns full seller settings */
router.get("/admin/sellers", requireAdminAuth, async (req, res) => {
  try {
    const scope = getAdminScope(req);
    if (!canManageSellers(scope)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para gerenciar vendedores." });
      return;
    }
    const tenantId = scope?.tenantId || DEFAULT_TENANT_ID;
    const rows = await db.select({
      slug: sellersTable.slug,
      whatsapp: sellersTable.whatsapp,
      hasCommission: sellersTable.hasCommission,
      commissionRate: sellersTable.commissionRate,
      commissionMode: sellersTable.commissionMode,
      weeklyGoalTiers: sellersTable.weeklyGoalTiers,
    }).from(sellersTable).where(eq(sellersTable.tenantId, tenantId));
    res.json({
      sellers: rows.map((row) => sellerPayload(row, tenantId)),
    });
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** POST /api/admin/sellers — admin only, upsert seller */
router.post("/admin/sellers", requireAdminAuth, async (req, res) => {
  try {
    const scope = getAdminScope(req);
    if (!canManageSellers(scope)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para gerenciar vendedores." });
      return;
    }
    const tenantId = scope?.tenantId || DEFAULT_TENANT_ID;
    const { slug, whatsapp, hasCommission, commissionRate, commissionMode, weeklyGoalTiers } = req.body as {
      slug?: string;
      whatsapp?: string;
      hasCommission?: boolean;
      commissionRate?: number;
      commissionMode?: string;
      weeklyGoalTiers?: unknown;
    };
    if (!slug?.trim()) { res.status(400).json({ error: "MISSING_SLUG" }); return; }
    const clean = slug.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    if (!clean) { res.status(400).json({ error: "INVALID_SLUG" }); return; }
    if (STORE_ROUTE_SLUGS.has(clean)) {
      res.status(400).json({ error: "RESERVED_SLUG", message: "Esse nome já é uma página da loja. Escolha outro código." });
      return;
    }
    const wNum = (whatsapp || "").replace(/\D/g, "");
    const hasCommissionValue = hasCommission !== false;
    const normalizedRate = hasCommissionValue ? Math.max(0, Number(commissionRate ?? 5)) : 0;
    const requestedMode = commissionMode === undefined
      ? undefined
      : (String(commissionMode) === "weekly_tier" ? "weekly_tier" : "flat");
    if (requestedMode === "weekly_tier" && !weeklyTierAllowedForTenant(tenantId)) {
      res.status(400).json({
        error: "WEEKLY_TIER_DISABLED",
        message: "A meta semanal não está disponível nesta loja.",
      });
      return;
    }
    const parsedTiers = weeklyGoalTiers === undefined ? undefined : parseWeeklyGoalTiers(weeklyGoalTiers);
    if (requestedMode === "weekly_tier" && weeklyGoalTiers !== undefined && !parsedTiers) {
      res.status(400).json({ error: "INVALID_TIERS", message: "Faixas da meta semanal inválidas." });
      return;
    }
    const saved = await saveSellerInOwnStore({
      tenantId,
      slug: clean,
      whatsapp: wNum,
      hasCommission: hasCommissionValue,
      commissionRate: String(normalizedRate),
      commissionMode: requestedMode,
      weeklyGoalTiers: parsedTiers,
    });
    if (!saved) {
      res.status(409).json({
        error: "SLUG_IN_OTHER_STORE",
        message: "Este identificador de vendedor já existe em outra loja.",
      });
      return;
    }
    const [stored] = await db.select({
      slug: sellersTable.slug,
      whatsapp: sellersTable.whatsapp,
      hasCommission: sellersTable.hasCommission,
      commissionRate: sellersTable.commissionRate,
      commissionMode: sellersTable.commissionMode,
      weeklyGoalTiers: sellersTable.weeklyGoalTiers,
    }).from(sellersTable).where(and(eq(sellersTable.slug, clean), sellerOwnedWhere(tenantId))).limit(1);
    res.json({
      ok: true,
      seller: stored
        ? sellerPayload(stored, tenantId)
        : {
            slug: clean,
            whatsapp: wNum,
            hasCommission: hasCommissionValue,
            commissionRate: normalizedRate,
            commissionMode: requestedMode || "flat",
            weeklyGoalTiers: requestedMode === "weekly_tier" ? (parsedTiers || DEFAULT_WEEKLY_GOAL_TIERS) : null,
          },
    });
  } catch (err) {
    console.error("[Sellers] POST error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** DELETE /api/admin/sellers/:slug — admin only */
router.delete("/admin/sellers/:slug", requireAdminAuth, async (req, res) => {
  try {
    const scope = getAdminScope(req);
    if (!canManageSellers(scope)) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para gerenciar vendedores." });
      return;
    }
    const tenantId = scope?.tenantId || DEFAULT_TENANT_ID;
    const slug = String(req.params.slug);
    await db.delete(sellersTable).where(and(eq(sellersTable.tenantId, tenantId), eq(sellersTable.slug, slug.toLowerCase())));
    res.json({ ok: true });
  } catch (err) {
    console.error("[Sellers] DELETE error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
