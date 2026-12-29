import "./lib/safe-log-install";
import app from "./app";
import { startReconciliationJob } from "./reconciliation";
import { ensureRuntimeSchema } from "./runtime-schema";
import { revokeSellerCustomerAffiliateCommissions } from "./lib/affiliates";
import { startRaffleExpiryJob } from "./raffle-expiry";
import { startFlashExpiryJob } from "./flash-expiry";
import { reconcilePendingOrderLogistics } from "./lib/order-logistics";
import { startYuryMotoboyCoverageSyncJob } from "./lib/motoboy-yury-sync-job";
import { startYuryInventorySyncJob } from "./lib/yury-inventory-sync-job";
import { startYuryLossSyncJob } from "./lib/loss-peer-sync-job";
import { marketingSpendJob } from "./lib/meta-ads";
import { startYuryMetaAdsSyncJob } from "./lib/meta-ads-sync-job";
import { startMetaAdsSyncJob } from "./meta-ads-job";
import { startWhatsappRecoveryJob } from "./lib/whatsapp-recovery-job";
import { startWhatsappGroupJob } from "./whatsapp-group-job";
import { startWhatsappOutboundJob } from "./whatsapp-outbound-job";
import { startWhatsappCampaignJob } from "./whatsapp-campaign-job";
import { startBackupWatchdogJob } from "./backup-watchdog-job";
import { startBancoMcpPixJob } from "./banco-mcp-pix-job";
import { syncOpenReshipmentsSentFromEnvioEcom } from "./lib/reshipments";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Prevent unhandled promise rejections from crashing the server
process.on("unhandledRejection", (reason) => {
  console.error("[Server] Unhandled Rejection:", reason);
});

// Prevent uncaught exceptions from crashing the server
process.on("uncaughtException", (err) => {
  console.error("[Server] Uncaught Exception:", err);
  // Do NOT exit — keep the server running
});

async function bootstrap(): Promise<void> {
  await ensureRuntimeSchema();
  try {
    await revokeSellerCustomerAffiliateCommissions();
  } catch (err) {
    console.error("[Affiliate] falha ao recalcular comissões de cliente de vendedor:", err);
  }

  app.listen(port, "0.0.0.0", () => {
    console.log(`Server listening on port ${port}`);
    console.log("[FlashOffer] rota /api/admin/flash-campaigns incluida neste build");
    startReconciliationJob();
    startRaffleExpiryJob();
    startFlashExpiryJob();
    startYuryMotoboyCoverageSyncJob();
    startYuryInventorySyncJob();
    startYuryLossSyncJob();
    if (marketingSpendJob(process.env) === "meta") startMetaAdsSyncJob();
    else startYuryMetaAdsSyncJob();
    startWhatsappRecoveryJob();
    startWhatsappGroupJob();
    startWhatsappOutboundJob();
    startWhatsappCampaignJob();
    startBackupWatchdogJob();
    startBancoMcpPixJob();
    void reconcilePendingOrderLogistics().catch((error) => {
      console.error("[OrderLogistics] Startup reconciliation failed:", error);
    });
    void syncOpenReshipmentsSentFromEnvioEcom().catch((error) => {
      console.error("[Reshipment] Varredura de etiqueta EnvioEcom falhou:", error);
    });
  });
}

void bootstrap();
