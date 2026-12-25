import { FormEvent, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { Loader2, Lock, Mail, User, CreditCard } from "lucide-react";
import { Button } from "@/components/ui/button";
import { saveCustomerToken } from "@/lib/customer-auth";
import { getStoredReferralCode } from "@/lib/affiliate";
import { fetchPublicSiteSettings } from "@/lib/public-settings";
import { isMainStoreFromSettings } from "@/lib/store-theme-preset";
import { resolveStoreLogo } from "@/lib/store-logo";
import { StoreWordmark } from "@/components/layout/StoreWordmark";
import { fallbackSiteName } from "@/lib/store-host";
import { toast } from "sonner";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type AuthMode = "login" | "register";

type AuthResponse = {
  token?: string;
  message?: string;
};

function formatCPF(value: string) {
  const d = value.replace(/\D/g, "").slice(0, 11);
  if (d.length <= 3) return d;
  if (d.length <= 6) return `${d.slice(0, 3)}.${d.slice(3)}`;
  if (d.length <= 9) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`;
  return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
}

export default function CustomerLogin() {
  const [, setLocation] = useLocation();
  const [mode, setMode] = useState<AuthMode>("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [document, setDocument] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [siteSettings, setSiteSettings] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem("siteSettings") || "{}"); } catch { return {}; }
  });

  useEffect(() => {
    fetchPublicSiteSettings()
      .then((data) => {
        if (!data) return;
        localStorage.setItem("siteSettings", JSON.stringify(data));
        setSiteSettings(data);
      })
      .catch(() => {});
  }, []);

  const branding = resolveStoreLogo(siteSettings);
  const showBrand = isMainStoreFromSettings(siteSettings) && Boolean(branding.src);
  const siteName = String(siteSettings.site_name || "").trim() || fallbackSiteName();

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();

    if (!email.trim() || !password.trim()) {
      toast.error("Preencha e-mail e senha.");
      return;
    }

    if (mode === "register" && !name.trim()) {
      toast.error("Preencha seu nome para criar a conta.");
      return;
    }

    if (mode === "register" && password.length < 8) {
      toast.error("A senha deve ter pelo menos 8 caracteres.");
      return;
    }

    const documentDigits = document.replace(/\D/g, "");
    if (documentDigits && documentDigits.length !== 11) {
      toast.error("Informe um CPF válido ou deixe em branco.");
      return;
    }

    setLoading(true);
    try {
      const endpoint = mode === "login" ? "/api/auth/login" : "/api/auth/register";
      const affiliateCode = getStoredReferralCode();
      const payload = mode === "login"
        ? { email: email.trim(), password, document: documentDigits || undefined }
        : {
          name: name.trim(),
          email: email.trim(),
          password,
          document: documentDigits || undefined,
          affiliateCode: affiliateCode || undefined,
        };

      const res = await fetch(`${BASE}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      let data: AuthResponse = {};
      try {
        data = (await res.json()) as AuthResponse;
      } catch {
        // Response was not JSON (e.g. server still deploying)
        toast.error("Serviço indisponível no momento. Tente novamente em segundos.");
        return;
      }

      if (!res.ok || !data.token) {
        toast.error(data.message || "Não foi possível autenticar.");
        return;
      }

      saveCustomerToken(data.token);
      toast.success(mode === "login" ? "Login realizado com sucesso!" : "Conta criada com sucesso!");
      setLocation("/minha-conta/pedidos");
    } catch {
      toast.error("Erro de conexão. Verifique sua internet e tente novamente.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-slate-100 to-slate-200 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-md bg-white border border-border rounded-3xl shadow-xl p-7 sm:p-8">
        <div className="text-center mb-6">
          {showBrand && branding.src ? (
            <div className="mb-4 flex justify-center">
              {branding.isDefault ? (
                <StoreWordmark src={branding.src} alt={siteName} variant="login" />
              ) : (
                <img src={branding.src} alt={siteName} className="h-auto max-h-14 w-auto max-w-[220px] object-contain" />
              )}
            </div>
          ) : null}
          <h1 className="text-2xl font-bold text-foreground">Entrar na sua conta</h1>
          <p className="text-sm text-muted-foreground mt-1">Acompanhe seus pedidos com segurança.</p>
        </div>

        <div className="grid grid-cols-2 gap-2 mb-6 p-1 bg-muted rounded-xl">
          <button
            type="button"
            onClick={() => setMode("login")}
            className={`h-10 rounded-lg text-sm font-semibold transition-colors ${mode === "login" ? "bg-white text-foreground shadow-sm" : "text-muted-foreground"}`}
          >
            Entrar
          </button>
          <button
            type="button"
            onClick={() => setMode("register")}
            className={`h-10 rounded-lg text-sm font-semibold transition-colors ${mode === "register" ? "bg-white text-foreground shadow-sm" : "text-muted-foreground"}`}
          >
            Criar conta
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === "register" && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-foreground">Nome</label>
              <div className="relative">
                <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Seu nome"
                  className="w-full h-11 pl-9 pr-3 rounded-xl border border-input bg-white text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/20 focus-visible:border-primary"
                />
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <label className="text-sm font-medium text-foreground">E-mail</label>
            <div className="relative">
              <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="voce@email.com"
                autoComplete="email"
                className="w-full h-11 pl-9 pr-3 rounded-xl border border-input bg-white text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/20 focus-visible:border-primary"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium text-foreground">CPF <span className="text-muted-foreground font-normal">(opcional)</span></label>
            <div className="relative">
              <CreditCard className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <input
                type="text"
                inputMode="numeric"
                value={document}
                onChange={(e) => setDocument(formatCPF(e.target.value))}
                placeholder="000.000.000-00"
                autoComplete="off"
                className="w-full h-11 pl-9 pr-3 rounded-xl border border-input bg-white text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/20 focus-visible:border-primary"
              />
            </div>
            <p className="text-[11px] text-muted-foreground">Se você comprou sem conta, o CPF ajuda a encontrar seus pedidos.</p>
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium text-foreground">Senha</label>
            <div className="relative">
              <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Digite sua senha"
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                className="w-full h-11 pl-9 pr-3 rounded-xl border border-input bg-white text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/20 focus-visible:border-primary"
              />
            </div>
          </div>

          <Button type="submit" className="w-full h-11 rounded-xl" disabled={loading}>
            {loading ? (
              <span className="inline-flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                Processando...
              </span>
            ) : mode === "login" ? "Entrar" : "Criar conta"}
          </Button>
        </form>

        {mode === "login" && isMainStoreFromSettings(siteSettings) ? (
          <div className="text-center mt-4">
            <Link href="/recuperar-senha" className="text-sm font-medium text-primary hover:underline">
              Esqueci minha senha
            </Link>
          </div>
        ) : null}

        <div className="text-center mt-6">
          <Link href="/" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
            Voltar para a loja
          </Link>
        </div>
      </div>
    </div>
  );
}
