/** Gancho da resposta automática no inbound de atendimento da instância principal. */

import { campaignFeatureEnabled } from "./whatsapp-campaign-core";
import { campaignAutoReplyInstanceId } from "./whatsapp-campaign-reply-core";
import {
  handleCampaignInbound,
  logCampaignInboundOutcome,
  type CampaignInboundResult,
  type CampaignReplyStore,
} from "./whatsapp-campaign-reply";
import { maskWhatsappPhone } from "./whatsapp-outbound-policy";
import { readCampaignInboundPhone } from "./whatsapp-campaign-reply-core";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function inboundPhoneMask(body: unknown): string | undefined {
  const phone = readCampaignInboundPhone(asRecord(body));
  return phone ? maskWhatsappPhone(phone) : undefined;
}

function shouldLogSupportCampaign(result: CampaignInboundResult): boolean {
  if (result.recorded || result.queued || result.yesAutoReply) return true;
  return result.ignore === "duplicate" || result.ignore === "wrong_instance";
}

export async function handleMainCampaignSupportHook(input: {
  body: unknown;
  tenantId: string;
  polyInstanceId?: string | null;
  store?: CampaignReplyStore;
  now?: number;
  random?: () => number;
  mainInstanceId?: string | null;
}): Promise<{ suppressSupport: boolean; result: CampaignInboundResult | null }> {
  if (!campaignFeatureEnabled(input.tenantId)) return { suppressSupport: false, result: null };
  const body = asRecord(input.body);
  const incoming = String(body.instanceId || "").trim();
  const polyId = String(input.polyInstanceId || "").trim();
  if (polyId && incoming && incoming === polyId) return { suppressSupport: false, result: null };
  const mainId = String(input.mainInstanceId ?? campaignAutoReplyInstanceId("main")).trim();
  if (mainId && incoming && incoming !== mainId) return { suppressSupport: false, result: null };
  try {
    const result = await handleCampaignInbound({
      body: input.body,
      store: input.store,
      now: input.now,
      random: input.random,
      instanceKey: "main",
      expectedInstanceId: mainId || null,
    });
    if (shouldLogSupportCampaign(result)) {
      logCampaignInboundOutcome({
        ...result,
        phoneMask: inboundPhoneMask(input.body),
      });
    }
    return { suppressSupport: result.yesAutoReply === true, result };
  } catch {
    console.warn("[WhatsApp disparo] inbound", { outcome: "support_hook_failed" });
    return { suppressSupport: false, result: null };
  }
}
