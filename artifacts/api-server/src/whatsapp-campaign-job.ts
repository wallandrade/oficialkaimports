import { runWhatsappCampaignTick } from "./lib/whatsapp-campaign-store";
import { runCampaignAutoReplyTick } from "./lib/whatsapp-campaign-reply";

const TICK_MS = 15_000;

export function startWhatsappCampaignJob(): void {
  let ticking = false;
  const tick = () => {
    if (ticking) return;
    ticking = true;
    void runWhatsappCampaignTick()
      .catch(() => {
        console.warn("[WhatsApp disparo] ciclo falhou");
      })
      .then(() => runCampaignAutoReplyTick())
      .catch(() => {
        console.warn("[WhatsApp disparo] resposta automática falhou");
      })
      .finally(() => {
        ticking = false;
      });
  };
  setInterval(tick, TICK_MS);
  console.info("[WhatsApp disparo] conferência a cada 15s. O ritmo de cada campanha fica no banco.");
}
