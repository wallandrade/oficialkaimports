import { lazy, Suspense, Component, ReactNode, type ComponentType } from "react";
import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { BrandPageLoader } from "@/components/BrandLoader";
import { SitePasswordGate, useStorefrontWidgetsAllowed } from "@/components/SitePasswordGate";
import SocialProofWidget from "@/components/SocialProofWidget";
import { FlashOfferHost } from "@/components/flash/FlashOfferHost";
import { captureReferralFromCurrentUrl } from "@/lib/affiliate";
import { reportClientError } from "@/lib/client-error-reporting";
import { shouldShowMaintenancePage } from "@/lib/maintenance";
import { fetchPublicSiteSettings, loadStorefrontSettings } from "@/lib/public-settings";
import { fallbackSiteName } from "@/lib/store-host";
import { prefetchActiveSellerWhatsApp } from "@/lib/utils";
import { isMainStoreFromSettings } from "@/lib/store-theme-preset";
import { configuredStoreLogo, mainStoreShareImage } from "@/lib/store-logo";
import StoreConfiguringPage from "@/pages/StoreConfiguringPage";
import { resolveStoreThemePreset } from "@/lib/store-theme";
import Home from "@/pages/Home";
import MaintenancePage from "@/pages/MaintenancePage";
import CategoryPage from "@/pages/CategoryPage";
import OffersPage from "@/pages/OffersPage";
import SellerPage from "@/pages/SellerPage";
import Admin from "@/pages/Admin";

// ---------------------------------------------------------------------------
// React Error Boundary — prevents blank white page on uncaught render errors
// ---------------------------------------------------------------------------
class AppErrorBoundary extends Component<
  { children: ReactNode; locationKey?: string },
  { hasError: boolean; locationKey?: string }
> {
  constructor(props: { children: ReactNode; locationKey?: string }) {
    super(props);
    this.state = { hasError: false, locationKey: props.locationKey };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  static getDerivedStateFromProps(
    props: { children: ReactNode; locationKey?: string },
    state: { hasError: boolean; locationKey?: string }
  ) {
    if (state.hasError && props.locationKey !== state.locationKey) {
      return { hasError: false, locationKey: props.locationKey };
    }
    return { locationKey: props.locationKey };
  }
  componentDidCatch(error: Error, info: { componentStack: string }) {
    const message = error?.message ?? "";
    const isChunkLoadError = /ChunkLoadError|Loading chunk [\d]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|LAZY_MODULE_/i.test(message);

    reportClientError({
      type: "error_boundary",
      message: message || "error_boundary_unknown",
      stack: error?.stack,
      source: "AppErrorBoundary.componentDidCatch",
      componentStack: info?.componentStack,
      metadata: {
        chunkLoadError: isChunkLoadError,
      },
    });

    if (isChunkLoadError) {
      try {
        const reloadFlag = "ka_chunk_reload_once";
        const alreadyReloaded = sessionStorage.getItem(reloadFlag) === "1";
        if (!alreadyReloaded) {
          sessionStorage.setItem(reloadFlag, "1");
          window.location.reload();
          return;
        }
      } catch {
        // Ignore storage access errors and fall back to error UI.
      }
    } else {
      try {
        sessionStorage.removeItem("ka_chunk_reload_once");
      } catch {
        // Ignore storage access errors.
      }
    }

    console.error("[ErrorBoundary] Uncaught error:", error, info.componentStack);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex flex-col items-center justify-center p-6 text-center bg-background">
          <div className="max-w-sm space-y-4">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-red-100 mx-auto">
              <RefreshCw className="w-8 h-8 text-red-600" />
            </div>
            <h2 className="text-xl font-bold text-foreground">Algo deu errado</h2>
            <p className="text-muted-foreground text-sm">
              Ocorreu um erro inesperado. Por favor, recarregue a página e tente novamente.
            </p>
            <button
              onClick={() => window.location.reload()}
              className="w-full px-4 py-3 bg-primary text-primary-foreground rounded-xl font-semibold text-sm"
            >
              Recarregar página
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const Checkout            = lazy(() => import("@/pages/Checkout"));
const PixPayment          = lazy(() => import("@/pages/PixPayment"));
const Success             = lazy(() => import("@/pages/Success"));
const AdminLogin          = lazy(() => import("@/pages/AdminLogin"));
const CustomerLogin       = lazy(() => import("@/pages/CustomerLogin"));
const CustomerOrders      = lazy(() => import("@/pages/CustomerOrders"));
const PaymentLink         = lazy(() => import("@/pages/PaymentLink"));
const ProductDetail       = lazy(async () => {
  let modUnknown: unknown;

  try {
    modUnknown = await import("@/pages/ProductDetail");
  } catch {
    throw new Error("LAZY_MODULE_IMPORT_FAILED:/pages/ProductDetail");
  }

  if (!modUnknown || typeof modUnknown !== "object") {
    throw new Error("LAZY_MODULE_UNDEFINED:/pages/ProductDetail");
  }

  const mod = modUnknown as Record<string, unknown>;
  const fallback =
    (typeof mod.default === "function" ? mod.default : undefined)
    ?? (typeof mod.ProductDetail === "function" ? mod.ProductDetail : undefined)
    ?? Object.values(mod).find((value) => typeof value === "function");

  if (typeof fallback !== "function") {
    throw new Error(`LAZY_MODULE_INVALID:/pages/ProductDetail exports=[${Object.keys(mod).join(",")}]`);
  }

  return { default: fallback as ComponentType };
});
const SellerCheckoutPage  = lazy(() => import("@/pages/SellerCheckoutPage"));
const KYCPolicy           = lazy(() => import("@/pages/KYCPolicy"));
const KYCSubmit           = lazy(() => import("@/pages/KYCSubmit"));
const Support             = lazy(() => import("@/pages/Support"));
const FreightLookup       = lazy(() => import("@/pages/FreightLookup"));
const CorrigirEntrega     = lazy(() => import("@/pages/CorrigirEntrega"));
const RecuperarSenha      = lazy(() => import("@/pages/RecuperarSenha"));
const RaffleList          = lazy(() => import("@/pages/RaffleList"));
const RaffleDetail        = lazy(() => import("@/pages/RaffleDetail"));
const RafflePix           = lazy(() => import("@/pages/RafflePix"));
const RaffleConsulta      = lazy(() => import("@/pages/RaffleConsulta"));
const NotFound            = lazy(() => import("@/pages/not-found"));
const WhatsAppGroup2      = lazy(() => import("@/pages/WhatsAppGroup2"));
const DoseCalculatorPage  = lazy(() => import("@/pages/DoseCalculatorPage"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error: any) => {
        // Don't retry on 4xx errors, only on network errors and 5xx
        if (error?.status >= 400 && error?.status < 500) return false;
        return failureCount < 3;
      },
      refetchOnWindowFocus: false,
      staleTime: 60 * 1000, // 1 minute - keep data fresh but reduce requests
      gcTime: 5 * 60 * 1000, // 5 minutes - keep cached data longer
    },
  },
});

function normalizeHexColor(value: string): string | null {
  const raw = String(value || "").trim();
  if (!/^#?[0-9a-fA-F]{6}$/.test(raw)) return null;
  return raw.startsWith("#") ? raw.toUpperCase() : `#${raw.toUpperCase()}`;
}

function getReadableForeground(hexColor: string): string {
  const hex = hexColor.replace("#", "");
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? "#0F172A" : "#FFFFFF";
}

function applyThemePresetFromSettings(settings: Record<string, string>): void {
  const root = document.documentElement;
  const preset = resolveStoreThemePreset(String(settings.store_theme_preset || ""), { settings });

  if (preset === "default") {
    root.removeAttribute("data-store-theme");
    return;
  }

  root.setAttribute("data-store-theme", preset);
}

function applyPrimaryColorFromSettings(settings: Record<string, string>): void {
  const root = document.documentElement;
  const primary = normalizeHexColor(String(settings.store_primary_color || ""));

  if (!primary) {
    root.style.removeProperty("--color-primary");
    root.style.removeProperty("--color-primary-foreground");
    root.style.removeProperty("--color-ring");
    root.style.removeProperty("--color-accent");
    root.style.removeProperty("--color-accent-foreground");
    return;
  }

  const foreground = getReadableForeground(primary);
  root.style.setProperty("--color-primary", primary);
  root.style.setProperty("--color-primary-foreground", foreground);
  root.style.setProperty("--color-ring", primary);
  root.style.setProperty("--color-accent", primary);
  root.style.setProperty("--color-accent-foreground", foreground);
}

function applyStoreThemeFromSettings(settings: Record<string, string>): void {
  applyThemePresetFromSettings(settings);
  applyPrimaryColorFromSettings(settings);
}

function clearStoreThemeOverrides(): void {
  const root = document.documentElement;
  root.removeAttribute("data-store-theme");
  root.style.removeProperty("--color-primary");
  root.style.removeProperty("--color-primary-foreground");
  root.style.removeProperty("--color-ring");
  root.style.removeProperty("--color-accent");
  root.style.removeProperty("--color-accent-foreground");
}

function upsertMetaTag(
  attr: "name" | "property",
  key: string,
  content: string,
): void {
  const selector = `meta[${attr}="${key}"]`;
  let meta = document.head.querySelector(selector) as HTMLMetaElement | null;
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute(attr, key);
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", content);
}

function applyStoreBrandingFromSettings(settings: Record<string, string>): void {
  const siteName = String(settings.site_name || "").trim() || fallbackSiteName();
  document.title = siteName;

  const currentUrl = window.location.href;
  upsertMetaTag("property", "og:title", siteName);
  upsertMetaTag("property", "og:site_name", siteName);
  upsertMetaTag("property", "og:url", currentUrl);
  upsertMetaTag("name", "twitter:title", siteName);

  const description = `Confira os produtos da loja ${siteName}.`;
  upsertMetaTag("name", "description", description);
  upsertMetaTag("property", "og:description", description);
  upsertMetaTag("name", "twitter:description", description);

  if (!isMainStoreFromSettings(settings)) return;
  const shareImage = configuredStoreLogo(settings) || mainStoreShareImage(settings) || "";
  if (!shareImage) return;
  const absolute = /^https?:\/\//i.test(shareImage)
    ? shareImage
    : new URL(shareImage, window.location.origin).href;
  upsertMetaTag("property", "og:image", absolute);
  upsertMetaTag("name", "twitter:image", absolute);
}

function PageLoader() {
  return <BrandPageLoader />;
}

function ReferralShortLink() {
  const [, setLocation] = useLocation();

  useEffect(() => {
    captureReferralFromCurrentUrl();
    setLocation("/");
  }, [setLocation]);

  return <PageLoader />;
}

function useSiteProtection() {
  useEffect(() => {
    const preventDefault = (e: Event) => e.preventDefault();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F12") { e.preventDefault(); return; }
      if (e.ctrlKey && e.shiftKey && ["I", "J", "C", "K"].includes(e.key.toUpperCase())) { e.preventDefault(); return; }
      if (e.ctrlKey && ["U", "S", "P"].includes(e.key.toUpperCase())) { e.preventDefault(); return; }
      if (e.metaKey && e.altKey && ["I", "J"].includes(e.key.toUpperCase())) { e.preventDefault(); return; }
    };

    document.addEventListener("contextmenu", preventDefault);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("contextmenu", preventDefault);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);
}

function Router() {
  useSiteProtection();
  return (
    <Suspense fallback={<PageLoader />}>
      <Switch>
        <Route path="/"                 component={Home} />
        <Route path="/ofertas"          component={OffersPage} />
        <Route path="/categoria/:categoryName" component={CategoryPage} />
        <Route path="/checkout"         component={Checkout} />
        <Route path="/pix/:id"          component={PixPayment} />
        <Route path="/success"          component={Success} />
        <Route path="/admin/login"      component={AdminLogin} />
        <Route path="/admin"            component={Admin} />
        <Route path="/login"            component={CustomerLogin} />
        <Route path="/recuperar-senha"  component={RecuperarSenha} />
        <Route path="/minha-conta/pedidos" component={CustomerOrders} />
        <Route path="/r/:code"          component={ReferralShortLink} />
        <Route path="/pagamento"        component={PaymentLink} />
        <Route path="/payment-link"     component={PaymentLink} />
        <Route path="/kyc"              component={KYCPolicy} />
        <Route path="/kyc/:orderId"     component={KYCSubmit} />
        <Route path="/suporte"          component={Support} />
        <Route path="/frete"            component={FreightLookup} />
        <Route path="/calculadora"      component={DoseCalculatorPage} />
        <Route path="/corrigir-entrega" component={CorrigirEntrega} />
        <Route path="/rifas/consulta"   component={RaffleConsulta} />
        <Route path="/rifas/pix/:id"    component={RafflePix} />
        <Route path="/rifas/:id"        component={RaffleDetail} />
        <Route path="/rifas"            component={RaffleList} />
          <Route path="/grupo2"           component={WhatsAppGroup2} />
        <Route path="/:seller/produto/:id" component={ProductDetail} />
        <Route path="/produto/:id"      component={ProductDetail} />
        <Route path="/:seller/checkout" component={SellerCheckoutPage} />
        <Route path="/:seller/ofertas"  component={OffersPage} />
        <Route path="/:seller/categoria/:categoryName" component={CategoryPage} />
        <Route path="/:seller"          component={SellerPage} />
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

function StorefrontWidgets() {
  const allowed = useStorefrontWidgetsAllowed();
  const [location] = useLocation();
  if (!allowed) return null;
  return (
    <>
      {!location.startsWith("/admin") && <SocialProofWidget />}
      <FlashOfferHost />
    </>
  );
}

function AppInner() {
  const [location] = useLocation();
  const isAdmin = location.startsWith("/admin");

  useEffect(() => {
    captureReferralFromCurrentUrl();
  }, [location]);

  useEffect(() => {
    if (isAdmin) return;
    void prefetchActiveSellerWhatsApp();
  }, [location, isAdmin]);

  useEffect(() => {
    let active = true;

    if (isAdmin) {
      clearStoreThemeOverrides();
      return;
    }

    const applyTenantColor = async () => {
      try {
        try {
          const cached = JSON.parse(localStorage.getItem("siteSettings") || "{}") as Record<string, string>;
          applyStoreThemeFromSettings(cached);
          applyStoreBrandingFromSettings(cached);
        } catch {
          // ignore invalid cache
        }

        const settings = await fetchPublicSiteSettings();
        if (!active) return;
        if (!settings) return;
        localStorage.setItem("siteSettings", JSON.stringify(settings));
        applyStoreThemeFromSettings(settings);
        applyStoreBrandingFromSettings(settings);
      } catch {
        // Keep default theme when settings are unavailable.
      }
    };

    const handleSettingsUpdated = (event: Event) => {
      const custom = event as CustomEvent<Record<string, string>>;
      const detail = custom.detail || {};
      applyStoreThemeFromSettings(detail);
      applyStoreBrandingFromSettings(detail);
    };

    const handleStorageSync = (event: StorageEvent) => {
      if (event.key !== "siteSettings") return;
      try {
        const parsed = JSON.parse(String(event.newValue || "{}")) as Record<string, string>;
        applyStoreThemeFromSettings(parsed);
        applyStoreBrandingFromSettings(parsed);
      } catch {
        // ignore parse errors
      }
    };

    void applyTenantColor();
    window.addEventListener("ka-site-settings-updated", handleSettingsUpdated as EventListener);
    window.addEventListener("storage", handleStorageSync);
    return () => {
      active = false;
      window.removeEventListener("ka-site-settings-updated", handleSettingsUpdated as EventListener);
      window.removeEventListener("storage", handleStorageSync);
    };
  }, [isAdmin]);

  return (
    <AppErrorBoundary locationKey={location}>
      <SitePasswordGate>
        <Router />
        <StorefrontWidgets />
      </SitePasswordGate>
    </AppErrorBoundary>
  );
}

function StorefrontGate({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const isAdmin = location.startsWith("/admin");
  const [status, setStatus] = useState<"pending" | "ready" | "unconfigured">("pending");

  useEffect(() => {
    if (isAdmin) return;

    let active = true;
    setStatus("pending");
    loadStorefrontSettings()
      .then((result) => {
        if (!active) return;
        if (result.state === "unconfigured") {
          try {
            localStorage.removeItem("siteSettings");
          } catch {
            // ignore storage errors
          }
          document.title = "Loja em configuração";
          setStatus("unconfigured");
          return;
        }
        setStatus("ready");
      })
      .catch(() => {
        if (active) setStatus("ready");
      });

    return () => {
      active = false;
    };
  }, [isAdmin]);

  if (isAdmin) return <>{children}</>;
  if (status === "unconfigured") return <StoreConfiguringPage />;
  if (status !== "ready") {
    return <div style={{ minHeight: "100vh", background: "#f7f7f8" }} />;
  }
  return <>{children}</>;
}

function AppOrMaintenance() {
  const [location] = useLocation();
  if (shouldShowMaintenancePage(location)) {
    return <MaintenancePage />;
  }

  return (
    <StorefrontGate>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AppInner />
        <Toaster position="top-center" richColors theme="light" />
      </TooltipProvider>
    </QueryClientProvider>
    </StorefrontGate>
  );
}

function App() {
  return (
    <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      <AppOrMaintenance />
    </WouterRouter>
  );
}

export default App;
