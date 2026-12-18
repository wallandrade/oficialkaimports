
// Script para criar um admin diretamente no banco usando Drizzle ORM
// Basta rodar: pnpm tsx scripts/src/create-admin.ts



import { db, adminUsersTable } from "../../lib/db/src/index";
import crypto from "crypto";
import { hashAdminPasswordSync, requireEnv } from "./admin-password-hash";

async function main() {
  const username = requireEnv("ADMIN_USERNAME").toLowerCase();
  const password = requireEnv("ADMIN_PASSWORD");
  const isPrimary = true;
  const { passwordHash, salt } = hashAdminPasswordSync(password);
  const id = crypto.randomBytes(8).toString("hex");

  await db.insert(adminUsersTable).values({
    id,
    username,
    passwordHash,
    salt,
    isPrimary,
    createdBy: null,
    createdAt: new Date(),
  });
  console.log("Usuário admin criado com sucesso:", username);
}

main().catch((err) => {
  console.error("Erro ao criar admin:", err);
  process.exit(1);
});
