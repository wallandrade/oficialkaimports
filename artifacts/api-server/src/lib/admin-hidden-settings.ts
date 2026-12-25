/**
 * Segredos de Sistema > Configuração que o admin grava mas nunca recebe de volta.
 * GET /admin/settings troca o valor por um marcador; PUT com o marcador mantém o valor gravado.
 */
export const ADMIN_HIDDEN_SETTING_KEYS = [
  "site_password",
  "payment_password",
  "outbound_webhook_secret",
  "n8n_whatsapp_support_token",
] as const;

export const ADMIN_HIDDEN_SETTING_PLACEHOLDER = "••••••••";

export function isAdminHiddenSettingKey(key: string): boolean {
  return (ADMIN_HIDDEN_SETTING_KEYS as readonly string[]).includes(key);
}

/** Troca cada segredo gravado pelo marcador. Vazio continua ausente/vazio, para a tela saber que não há valor. */
export function hideAdminSecretSettings(out: Record<string, string>): void {
  for (const key of ADMIN_HIDDEN_SETTING_KEYS) {
    if (String(out[key] ?? "").trim()) out[key] = ADMIN_HIDDEN_SETTING_PLACEHOLDER;
  }
}

/**
 * keep: veio o marcador sem mudança (manter o valor gravado).
 * invalid: o marcador foi editado (pontos misturados com texto), não dá para saber o valor.
 * write: valor novo digitado (ou vazio, que segue a regra normal de apagar).
 */
export function classifyHiddenSettingWrite(value: unknown): "keep" | "invalid" | "write" {
  const text = String(value ?? "").trim();
  if (!text.includes("•")) return "write";
  return text === ADMIN_HIDDEN_SETTING_PLACEHOLDER ? "keep" : "invalid";
}
