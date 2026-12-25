import { FormEvent, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { Loader2, Lock, Mail } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { saveCustomerToken } from "@/lib/customer-auth";
import { fetchPublicSiteSettings } from "@/lib/public-settings";
import { isMainStoreFromSettings } from "@/lib/store-theme-preset";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const MIN_PASSWORD = 8;

const TOKEN_STORAGE_KEY = "passwordResetToken";

/**
 * O link do e-mail traz o token no fragmento (#token=...).
 * Ele vai para o sessionStorage desta aba e sai da barra do navegador.
 * Se a página desmontar e voltar (por exemplo, depois da senha do site),
 * o token continua lá até a senha nova ser salva ou o link ser recusado.
 */
function takeResetTokenFromLocation(): string {
  if (typeof window === "undefined") return "";
  const hash = String(window.location.hash || "").replace(/^#/, "");
  const fromHash = new URLSearchParams(hash).get("token")?.trim() || "";
  if (fromHash) {
    try { sessionStorage.setItem(TOKEN_STORAGE_KEY, fromHash); } catch { /* sem storage: fica só na memória */ }
  }
  if (hash) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }
  if (fromHash) return fromHash;
  try { return sessionStorage.getItem(TOKEN_STORAGE_KEY)?.trim() || ""; } catch { return ""; }
}

function forgetResetToken(): void {
  try { sessionStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* nada a limpar */ }
}

type ApiAnswer = { ok?: boolean; token?: string; message?: string; error?: string };

async function postJson(path: string, body: unknown): Promise<{ status: number; data: ApiAnswer | null }> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as ApiAnswer | null;
  return { status: res.status, data };
}

const inputClass =
  "w-full h-11 pl-9 pr-3 rounded-xl border border-input bg-white text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/20 focus-visible:border-primary";

export default function RecuperarSenha() {
  const [, setLocation] = useLocation();
  const [token] = useState(takeResetTokenFromLocation);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [sentMessage, setSentMessage] = useState("");
  const [linkError, setLinkError] = useState("");
  const [siteSettings, setSiteSettings] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem("siteSettings") || "{}"); } catch { return {}; }
  });
  const isMainStore = isMainStoreFromSettings(siteSettings);

  useEffect(() => {
    fetchPublicSiteSettings()
      .then((data) => {
        if (!data) return;
        localStorage.setItem("siteSettings", JSON.stringify(data));
        setSiteSettings(data);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    document.title = token ? "Criar senha nova" : "Esqueci minha senha";
  }, [token]);

  async function requestLink(event: FormEvent) {
    event.preventDefault();
    if (!email.trim()) {
      toast.error("Informe o e-mail da sua conta.");
      return;
    }
    setLoading(true);
    try {
      const { status, data } = await postJson("/api/auth/password-reset/request", { email: email.trim() });
      if (status === 200 && data?.ok) {
        setSentMessage(data.message || "Se existir uma conta com esse e-mail, enviamos um link.");
        return;
      }
      if (data?.error === "PASSWORD_RESET_UNAVAILABLE") {
        setLinkError(data.message || "Esta loja não tem recuperação de senha por e-mail. Fale com a loja.");
        return;
      }
      toast.error(data?.message || "Não foi possível pedir o link agora. Tente de novo.");
    } catch {
      toast.error("Erro de conexão. Verifique sua internet e tente novamente.");
    } finally {
      setLoading(false);
    }
  }

  async function saveNewPassword(event: FormEvent) {
    event.preventDefault();
    if (password.length < MIN_PASSWORD) {
      toast.error(`A senha deve ter pelo menos ${MIN_PASSWORD} caracteres.`);
      return;
    }
    if (password !== confirm) {
      toast.error("As duas senhas não são iguais.");
      return;
    }
    setLoading(true);
    try {
      const { status, data } = await postJson("/api/auth/password-reset/confirm", { token, password });
      if (status === 200 && data?.ok && data.token) {
        forgetResetToken();
        saveCustomerToken(data.token);
        toast.success("Senha nova salva. Você já está na sua conta.");
        setLocation("/minha-conta/pedidos");
        return;
      }
      if (data?.error === "INVALID_RESET_LINK") {
        forgetResetToken();
        setLinkError(data.message || "Este link não vale mais. Peça um novo.");
        return;
      }
      toast.error(data?.message || "Não foi possível salvar a senha agora. Tente de novo.");
    } catch {
      toast.error("Erro de conexão. Verifique sua internet e tente novamente.");
    } finally {
      setLoading(false);
    }
  }

  const showNewPasswordForm = Boolean(token) && !linkError;
  // Fora da loja principal não existe envio de e-mail; um link já recebido ainda pode ser usado.
  const unavailable = !isMainStore && !token;

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-slate-100 to-slate-200 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-md bg-white border border-border rounded-3xl shadow-xl p-7 sm:p-8">
        <div className="text-center mb-6">
          <h1 className="text-2xl font-bold text-foreground">
            {showNewPasswordForm ? "Criar senha nova" : "Esqueci minha senha"}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            {showNewPasswordForm
              ? "Escolha uma senha com pelo menos 8 caracteres."
              : "Informe o e-mail da sua conta e enviamos um link para criar uma senha nova."}
          </p>
        </div>

        {linkError ? (
          <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{linkError}</div>
        ) : null}

        {showNewPasswordForm ? (
          <form onSubmit={saveNewPassword} className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-foreground">Senha nova</label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  placeholder="Pelo menos 8 caracteres"
                  className={inputClass}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-foreground">Repita a senha nova</label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  autoComplete="new-password"
                  placeholder="Digite de novo"
                  className={inputClass}
                />
              </div>
            </div>
            <Button type="submit" className="w-full h-11 rounded-xl" disabled={loading}>
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : "Salvar senha nova"}
            </Button>
          </form>
        ) : unavailable ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 text-sm text-amber-800">
            Esta loja ainda não tem recuperação de senha por e-mail. Fale com a loja para trocar sua senha.
          </div>
        ) : sentMessage ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-3 text-sm text-emerald-800">{sentMessage}</div>
            <p className="text-xs text-muted-foreground text-center">
              Não chegou em alguns minutos? Confira o e-mail digitado ou fale com a loja.
            </p>
          </div>
        ) : (
          <form onSubmit={requestLink} className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-foreground">E-mail</label>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                  placeholder="voce@email.com"
                  className={inputClass}
                />
              </div>
            </div>
            <Button type="submit" className="w-full h-11 rounded-xl" disabled={loading}>
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : "Enviar link"}
            </Button>
          </form>
        )}

        <div className="text-center mt-6 space-y-2">
          <div>
            <Link href="/login" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
              Voltar para o login
            </Link>
          </div>
          <div>
            <Link href="/" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
              Voltar para a loja
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
