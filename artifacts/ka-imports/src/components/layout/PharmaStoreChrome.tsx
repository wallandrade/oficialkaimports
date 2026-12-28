import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { Link } from "wouter";
import { Calculator, ChevronDown, ChevronRight, Menu, MessageCircle, ShoppingBag, UserCircle2, X } from "lucide-react";
import { KIT_CATEGORY_LABEL, isKitCategoryKey, pharmaCategorySelected } from "@/lib/pharma-home-showcases";
import { StoreWordmark } from "@/components/layout/StoreWordmark";
import { buildCategoryMenu, parseCategoryGroups } from "@/lib/category-menu";

export function PharmaStoreChrome({
  siteName,
  logo,
  logoIsDefault = false,
  sellerHomeHref,
  offersHref,
  search,
  isLoggedIn,
  onOpenLogin,
  itemCount,
  onOpenCart,
  onOpenMenu,
  onOpenSupport,
  categories,
  categoryGroupsRaw,
  activeCategory,
  onSelectCategory,
}: {
  siteName: string;
  logo: string | null;
  logoIsDefault?: boolean;
  sellerHomeHref: string;
  offersHref: string;
  search: ReactNode;
  isLoggedIn: boolean;
  onOpenLogin: () => void;
  itemCount: number;
  onOpenCart: () => void;
  onOpenMenu: () => void;
  onOpenSupport: () => void;
  categories: string[];
  /** Grupos salvos no admin (store_category_groups). Vazio = lista simples. */
  categoryGroupsRaw?: string;
  activeCategory: string;
  onSelectCategory: (category: string) => void;
}) {
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  // left só no computador; no celular o painel ocupa a largura da tela.
  // maxHeight = espaço que sobra até o fim da tela, para a lista inteira dar para rolar.
  const [menuPos, setMenuPos] = useState<{ top: number; left?: number; maxHeight: number } | null>(null);
  const categoriesRef = useRef<HTMLDivElement>(null);
  const categoriesButtonRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; scroll: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  const hasKit = categories.some((category) => isKitCategoryKey(category));
  const kitSelected = hasKit && pharmaCategorySelected(KIT_CATEGORY_LABEL, activeCategory);
  // O Kit já tem botão próprio ao lado de Categorias; não repete nas outras listas.
  const listCategories = categories.filter((category) => !isKitCategoryKey(category));
  const categorySections = useMemo(
    () => buildCategoryMenu(
      parseCategoryGroups(categoryGroupsRaw),
      categories.filter((category) => !isKitCategoryKey(category)),
    ),
    [categoryGroupsRaw, categories],
  );

  function measureMenu(): boolean {
    const rect = categoriesButtonRef.current?.getBoundingClientRect();
    if (!rect) return false;
    const desktop = window.innerWidth >= 768;
    const top = rect.bottom + 8;
    const maxHeight = Math.max(160, Math.min(window.innerHeight * 0.7, window.innerHeight - top - 12));
    setMenuPos({ top, left: desktop ? Math.max(8, rect.left) : undefined, maxHeight });
    return true;
  }

  function openCategories() {
    if (measureMenu()) setCategoriesOpen(true);
  }

  function pickCategory(category: string) {
    onSelectCategory(category);
    setCategoriesOpen(false);
  }

  useEffect(() => {
    if (!categoriesOpen) return;
    function handlePointer(event: MouseEvent | TouchEvent) {
      const target = event.target as Node;
      if (categoriesRef.current && !categoriesRef.current.contains(target)) {
        setCategoriesOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointer);
    document.addEventListener("touchstart", handlePointer);
    return () => {
      document.removeEventListener("mousedown", handlePointer);
      document.removeEventListener("touchstart", handlePointer);
    };
  }, [categoriesOpen]);

  // A faixa de atalhos fica fora do cabeçalho fixo: ao rolar a página, o botão sobe
  // até o cabeçalho grudar no topo. O painel acompanha o botão.
  useEffect(() => {
    if (!categoriesOpen) return;
    const follow = () => { measureMenu(); };
    window.addEventListener("scroll", follow, { passive: true });
    window.addEventListener("resize", follow);
    return () => {
      window.removeEventListener("scroll", follow);
      window.removeEventListener("resize", follow);
    };
  }, [categoriesOpen]);

  useEffect(() => {
    if (!categoriesOpen) return;
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") setCategoriesOpen(false);
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [categoriesOpen]);

  useEffect(() => {
    const row = rowRef.current;
    if (!row || !categoriesOpen) return;
    const close = () => setCategoriesOpen(false);
    row.addEventListener("scroll", close, { passive: true });
    return () => row.removeEventListener("scroll", close);
  }, [categoriesOpen]);

  function onRowPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const row = rowRef.current;
    if (!row) return;
    dragRef.current = { x: event.clientX, scroll: row.scrollLeft, moved: false };
  }

  function onRowPointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    const row = rowRef.current;
    if (!drag || !row) return;
    const delta = event.clientX - drag.x;
    if (!drag.moved && Math.abs(delta) < 6) return;
    if (!drag.moved) {
      drag.moved = true;
      row.setPointerCapture(event.pointerId);
    }
    row.scrollLeft = drag.scroll - delta;
  }

  function endRowDrag() {
    if (dragRef.current?.moved) suppressClickRef.current = true;
    dragRef.current = null;
  }

  function onRowClickCapture(event: MouseEvent<HTMLDivElement>) {
    if (!suppressClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressClickRef.current = false;
  }

  return (
    <>
    {/* Atalhos no topo, acima da logo (rola junto com a página; o cabeçalho abaixo fica fixo). */}
    <div className="ka-pharma-quick-links w-full border-b border-black/5 bg-[#f6f7f9]">
      <div
        className="ka-pharma-chip-row flex items-center gap-2 overflow-x-auto px-3 py-1.5 md:justify-end"
        style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
      >
        <Link
          href="/calculadora"
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-neutral-200 bg-white px-3 text-xs font-semibold text-neutral-800"
        >
          <Calculator className="w-3.5 h-3.5 text-[var(--pharma-green-ink,#166534)]" />
          Calculadora
        </Link>
        <button
          type="button"
          onClick={onOpenSupport}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-neutral-200 bg-white px-3 text-xs font-semibold text-neutral-800"
        >
          <MessageCircle className="w-3.5 h-3.5 text-green-600" />
          Suporte
        </button>
      </div>
    </div>
    <div className="ka-pharma-header sticky top-0 z-40 w-full border-b border-black/5 bg-white">
      <div className="relative flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          className="md:hidden shrink-0 p-1.5 rounded-full text-neutral-700"
          onClick={onOpenMenu}
          aria-label="Menu"
        >
          <Menu className="w-5 h-5" />
        </button>
        <Link href={sellerHomeHref} className="shrink-0 flex items-center min-w-0 max-w-[34%]">
          {logo && logoIsDefault ? (
            <StoreWordmark src={logo} alt={siteName} variant="pharma" fetchPriority="high" />
          ) : logo ? (
            <img src={logo} alt={siteName} className="h-9 w-auto max-w-[8.5rem] object-contain" />
          ) : (
            <span className="truncate text-sm font-bold text-neutral-900">{siteName}</span>
          )}
        </Link>
        <div className="flex-1 min-w-0">{search}</div>
        {isLoggedIn ? (
          <Link
            href="/minha-conta/pedidos"
            className="shrink-0 inline-flex h-10 w-10 items-center justify-center rounded-full border border-neutral-200 text-neutral-700"
            aria-label="Minha conta"
          >
            <UserCircle2 className="w-5 h-5" />
          </Link>
        ) : (
          <button
            type="button"
            onClick={onOpenLogin}
            className="shrink-0 inline-flex h-10 w-10 items-center justify-center rounded-full border border-neutral-200 text-neutral-700"
            aria-label="Entrar"
          >
            <UserCircle2 className="w-5 h-5" />
          </button>
        )}
        <button
          type="button"
          onClick={onOpenCart}
          className="relative shrink-0 inline-flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--pharma-cart,#111111)] text-white"
          aria-label="Carrinho"
        >
          <ShoppingBag className="w-5 h-5" />
          {itemCount > 0 && (
            <span className="absolute -top-1.5 -right-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--pharma-green,#22c55e)] px-1 text-[10px] font-bold text-white">
              {itemCount}
            </span>
          )}
        </button>
      </div>

      <div ref={categoriesRef} className="px-3 pb-2.5">
        <div
          ref={rowRef}
          className="ka-pharma-chip-row flex cursor-grab items-center gap-2 overflow-x-auto active:cursor-grabbing"
          style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
          onPointerDown={onRowPointerDown}
          onPointerMove={onRowPointerMove}
          onPointerUp={endRowDrag}
          onPointerCancel={endRowDrag}
          onClickCapture={onRowClickCapture}
        >
          <button
            ref={categoriesButtonRef}
            type="button"
            onClick={() => (categoriesOpen ? setCategoriesOpen(false) : openCategories())}
            className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-[var(--pharma-green,#22c55e)] px-3.5 text-sm font-semibold text-white"
            aria-expanded={categoriesOpen}
          >
            Categorias
            <ChevronDown className={`w-4 h-4 transition-transform ${categoriesOpen ? "rotate-180" : ""}`} />
          </button>
          <Link
            href={offersHref}
            className="inline-flex h-9 shrink-0 items-center rounded-full bg-[var(--pharma-green-soft,#e8f8ee)] px-3 text-sm font-semibold text-[var(--pharma-green-ink,#166534)]"
          >
            🔥 Promoções 🔥
          </Link>
          {hasKit && (
            <button
              type="button"
              onClick={() => onSelectCategory(kitSelected ? "" : KIT_CATEGORY_LABEL)}
              className={`inline-flex h-9 shrink-0 items-center rounded-full border px-3 text-sm font-semibold ${kitSelected ? "border-[var(--pharma-green,#22c55e)] text-[var(--pharma-green-ink,#166534)]" : "border-neutral-200 bg-white text-neutral-800"}`}
            >
              Kits
            </button>
          )}
          {listCategories.map((category) => {
            const selected = pharmaCategorySelected(category, activeCategory);
            return (
              <button
                key={`chip-${category}`}
                type="button"
                onClick={() => onSelectCategory(selected ? "" : category)}
                className={`shrink-0 rounded-full border px-3 py-1.5 text-sm font-medium ${selected ? "border-[var(--pharma-green,#22c55e)] text-[var(--pharma-green-ink,#166534)]" : "border-neutral-200 bg-white text-neutral-700"}`}
              >
                {category}
              </button>
            );
          })}
        </div>
        {categoriesOpen && menuPos && (
          <div
            role="dialog"
            aria-label="Categorias"
            className="fixed left-3 right-3 z-50 overflow-y-auto overscroll-contain rounded-2xl border border-black/5 bg-white p-3 shadow-xl md:right-auto md:w-[22rem]"
            style={menuPos.left === undefined
              ? { top: menuPos.top, maxHeight: menuPos.maxHeight }
              : { top: menuPos.top, left: menuPos.left, maxHeight: menuPos.maxHeight }}
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-base font-bold text-neutral-900">Categorias</span>
              <button
                type="button"
                onClick={() => setCategoriesOpen(false)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-100"
                aria-label="Fechar"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="mb-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => pickCategory("")}
                className={`rounded-xl px-3 py-2.5 text-left text-sm font-semibold ${activeCategory ? "bg-neutral-50 text-neutral-800 hover:bg-neutral-100" : "bg-[var(--pharma-green,#22c55e)] text-white"}`}
              >
                Todos os produtos
              </button>
              {hasKit ? (
                <button
                  type="button"
                  onClick={() => pickCategory(kitSelected ? "" : KIT_CATEGORY_LABEL)}
                  className={`rounded-xl px-3 py-2.5 text-left text-sm font-semibold ${kitSelected ? "bg-[var(--pharma-green,#22c55e)] text-white" : "bg-neutral-50 text-neutral-800 hover:bg-neutral-100"}`}
                >
                  Kits
                </button>
              ) : (
                <Link
                  href={offersHref}
                  onClick={() => setCategoriesOpen(false)}
                  className="rounded-xl bg-neutral-50 px-3 py-2.5 text-left text-sm font-semibold text-neutral-800 hover:bg-neutral-100"
                >
                  Promoções
                </Link>
              )}
            </div>
            {categorySections.map((section, sectionIndex) => (
              <div key={`${sectionIndex}-${section.title ?? ""}`} className="mt-2 first:mt-0">
                {section.title ? (
                  <p className="rounded-lg bg-neutral-100 px-2.5 py-2 text-sm font-bold text-neutral-900">{section.title}</p>
                ) : (
                  <p className="px-1 pb-1 pt-2 text-[11px] font-bold uppercase tracking-wide text-neutral-400">Produtos</p>
                )}
                <div className={`divide-y divide-neutral-100 ${section.title ? "pl-2.5" : ""}`}>
                  {section.categories.map((category) => {
                    const selected = pharmaCategorySelected(category, activeCategory);
                    return (
                      <button
                        key={category}
                        type="button"
                        onClick={() => pickCategory(selected ? "" : category)}
                        className={`flex w-full items-center justify-between px-1 py-2.5 text-left text-sm ${selected ? "font-semibold text-[var(--pharma-green-ink,#166534)]" : "text-neutral-700"}`}
                      >
                        <span className="min-w-0 truncate">{category}</span>
                        <ChevronRight className="w-4 h-4 shrink-0 text-neutral-400" />
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
    </>
  );
}
