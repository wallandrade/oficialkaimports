/** Guarda do cartão só os 4 últimos dígitos. */
export function cardLastFourDigits(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 4) return null;
  return digits.slice(-4);
}

/** Mostra o CPF com só os dígitos do meio, como "***.456.789-**". */
export function maskCpfForPublic(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length !== 11) return "***";
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

export function firstNameForPublic(value: unknown): string {
  const name = String(value ?? "").trim();
  if (!name) return "";
  return name.split(/\s+/)[0];
}

export function cpfMatches(orderDocument: unknown, typedDocument: unknown): boolean {
  const expected = String(orderDocument ?? "").replace(/\D/g, "");
  const typed = String(typedDocument ?? "").replace(/\D/g, "");
  return expected.length === 11 && typed === expected;
}
