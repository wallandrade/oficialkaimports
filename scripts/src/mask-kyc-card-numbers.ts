// Troca o número de cartão guardado nos KYCs antigos pelos 4 últimos dígitos.
// Por padrão só conta quantos registros mudariam. Para gravar, rode com --apply.
//   pnpm --filter @workspace/scripts run mask:kyc-cards           (só conta)
//   pnpm --filter @workspace/scripts run mask:kyc-cards -- --apply (grava)
import { db, kycDocumentsTable } from "../../lib/db/src/index";
import { eq, isNotNull } from "drizzle-orm";

function lastFour(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : null;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const rows = await db
    .select({ id: kycDocumentsTable.id, cardNumber: kycDocumentsTable.cardNumber })
    .from(kycDocumentsTable)
    .where(isNotNull(kycDocumentsTable.cardNumber));

  const toFix = rows.filter((row) => String(row.cardNumber ?? "").replace(/\D/g, "").length > 4);
  console.log(`KYCs com número de cartão maior que 4 dígitos: ${toFix.length}`);
  if (!apply) {
    console.log("Nada foi gravado. Rode com --apply para guardar só os 4 últimos dígitos.");
    return;
  }

  let updated = 0;
  for (const row of toFix) {
    await db
      .update(kycDocumentsTable)
      .set({ cardNumber: lastFour(String(row.cardNumber ?? "")) })
      .where(eq(kycDocumentsTable.id, row.id));
    updated += 1;
  }
  console.log(`KYCs atualizados: ${updated}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Erro ao mascarar cartões do KYC:", err instanceof Error ? err.message : "erro desconhecido");
    process.exit(1);
  });
