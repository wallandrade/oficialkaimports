// Script para trocar a senha de um admin existente.
// Uso: ADMIN_USERNAME=... ADMIN_NEW_PASSWORD=... pnpm tsx scripts/src/update-admin-password.ts
// Nunca escreva usuário ou senha no código: o repositório é público.

import { db, adminUsersTable } from "../../lib/db/src/index";
import { sql } from "drizzle-orm";
import { hashAdminPasswordSync, requireEnv } from "./admin-password-hash";

async function main() {
  const username = requireEnv("ADMIN_USERNAME");
  const password = requireEnv("ADMIN_NEW_PASSWORD");
  if (password.length < 12) {
    console.error("Use uma senha com pelo menos 12 caracteres.");
    process.exit(1);
  }
  const { passwordHash, salt } = hashAdminPasswordSync(password);

  // Busca ignorando case e espaços
  const [user] = await db.select().from(adminUsersTable)
    .where(sql`LOWER(TRIM(${adminUsersTable.username})) = LOWER(TRIM(${username}))`).limit(1);

  if (!user) {
    console.log("Usuário não encontrado para atualizar.");
    return;
  }

  await db.update(adminUsersTable)
    .set({ passwordHash, salt })
    .where(sql`id = ${user.id}`);

  console.log("Senha do admin atualizada com sucesso!");
}

main().catch((err) => {
  console.error("Erro ao atualizar senha:", err);
  process.exit(1);
});
