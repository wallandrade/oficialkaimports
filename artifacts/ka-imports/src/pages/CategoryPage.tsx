import { useMemo, useRef } from "react";
import { useRoute, useLocation } from "wouter";
import { rememberSellerFromLink } from "@/lib/utils";
import { useGetProducts } from "@workspace/api-client-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { ProductCard } from "@/components/product/ProductCard";
import { ArrowLeft } from "lucide-react";
import { BrandLoader } from "@/components/BrandLoader";
import { Button } from "@/components/ui/button";
import { useLiveTracking } from "@/hooks/useLiveTracking";
import { sortCatalogProducts, topSellerRanks } from "@/lib/catalog-sales";
import { isPharmaCompactPreset, useStoreThemePreset } from "@/lib/store-theme";

export default function CategoryPage() {
  const [, setLocation] = useLocation();
  const [sellerMatch, sellerParams] = useRoute("/:seller/categoria/:categoryName");
  const [defaultMatch, defaultParams] = useRoute("/categoria/:categoryName");
  const isPharma = isPharmaCompactPreset(useStoreThemePreset());
  const { data, isLoading } = useGetProducts();

  useLiveTracking("catalog");

  const sellerSlug = sellerMatch ? sellerParams?.seller?.toLowerCase() : undefined;
  const sellerLinkMemory = useRef<string | null>(null);
  // Grava o vendedor neste render, antes de qualquer return. Slug vazio não apaga.
  sellerLinkMemory.current = rememberSellerFromLink(sellerSlug, sellerLinkMemory.current);
  const categoryParam = sellerMatch
    ? sellerParams?.categoryName
    : defaultParams?.categoryName;
  const categoryName = categoryParam ? decodeURIComponent(categoryParam) : "";
  const catalogHref = sellerSlug ? `/${encodeURIComponent(sellerSlug)}` : "/";

  const filteredProducts = useMemo(() => {
    if (!data?.products) return [];
    const categoryProducts = data.products.filter((product) => product.category === categoryName);
    return sortCatalogProducts(categoryProducts, categoryName);
  }, [data, categoryName]);

  const topSellerRankById = useMemo(
    () => topSellerRanks(filteredProducts),
    [filteredProducts],
  );

  if (!sellerMatch && !defaultMatch) {
    return null;
  }

  if (isLoading) {
    return (
      <AppLayout>
        <div className="flex items-center justify-center min-h-screen">
          <BrandLoader size="lg" />
        </div>
      </AppLayout>
    );
  }

  return (
    <AppLayout>
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        {/* Breadcrumb */}
        <div className="flex items-center gap-2 mb-8">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setLocation(catalogHref)}
            className="gap-2 text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="w-4 h-4" />
            Voltar ao catálogo
          </Button>
        </div>

        {/* Título */}
        <div className="mb-8">
          <h1 className="text-4xl font-display font-bold text-foreground">
            {categoryName}
          </h1>
          <p className="text-muted-foreground mt-2">
            {filteredProducts.length} {filteredProducts.length === 1 ? "produto" : "produtos"} encontrado{filteredProducts.length !== 1 ? "s" : ""}
          </p>
        </div>

        {/* Produtos */}
        {filteredProducts.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-96 text-center">
            <p className="text-lg text-muted-foreground mb-4">Nenhum produto encontrado nesta categoria.</p>
            <Button onClick={() => setLocation(catalogHref)} variant="outline">
              Explorar outros produtos
            </Button>
          </div>
        ) : (
          <div className={isPharma
            ? "grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3 items-stretch"
            : "grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-3 2xl:grid-cols-4 gap-4 sm:gap-6 items-stretch"}
          >
            {filteredProducts.map((product) => (
              <div key={product.id} className="flex">
                <ProductCard
                  product={product}
                  sellerSlug={sellerSlug}
                  priority={false}
                  topSellerRank={isPharma ? null : (topSellerRankById.get(product.id) ?? null)}
                  layout={isPharma ? "pharma" : "default"}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </AppLayout>
  );
}
