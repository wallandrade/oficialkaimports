/** Telefone do canal e status da instância Z-API. Sem banco. */

import {
  CAMPAIGN_CONNECTION_RETRY_MS,
  CAMPAIGN_DISCONNECTED_PAUSE,
  campaignChannelLabel,
  campaignFallbackPhone,
  canonicalCampaignMobilePhone,
  type CampaignInstanceKey,
} from "./whatsapp-campaign-core";
import { zapiDryRun, zapiInstanceGet, zapiInstanceReady } from "./zapi-send";

export type CampaignConnectionState = "connected" | "disconnected" | "unknown";

export type CampaignConnectionCheck = (instance: CampaignInstanceKey) => Promise<{
  state: CampaignConnectionState;
  error?: string;
}>;

const PHONE_CACHE_MS = 60_000;
const STATUS_CACHE_MS = 8_000;
const CHANNEL_LOOKUP_MS = 1_200;
const STATUS_LOOKUP_MS = 2_500;

type CacheEntry<T> = { at: number; value: T };

const phoneCache = new Map<string, CacheEntry<string | null>>();
const statusCache = new Map<string, CacheEntry<CampaignConnectionState>>();

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function readZapiConnectedFlag(body: unknown): boolean | null {
  const row = asRecord(body);
  if (row.connected === true || row.connected === "true" || row.connected === 1) return true;
  if (row.connected === false || row.connected === "false" || row.connected === 0) return false;
  return null;
}

export function readZapiDevicePhone(body: unknown): string | null {
  const row = asRecord(body);
  return canonicalCampaignMobilePhone(row.phone || row.connectedPhone || row.number);
}

export function campaignConnectionDecision(input: {
  dryRun?: boolean;
  configured?: boolean;
  lookupOk: boolean;
  connected: boolean | null;
  httpStatus?: number;
  error?: string;
}): { state: CampaignConnectionState; error?: string } {
  if (input.dryRun) return { state: "connected" };
  if (input.configured === false) return { state: "unknown", error: "zapi_not_configured" };
  if (!input.lookupOk) {
    const status = Number(input.httpStatus || 0);
    if (status === 401 || status === 403) return { state: "disconnected", error: input.error || `http_${status}` };
    return { state: "unknown", error: input.error || "status_failed" };
  }
  if (input.connected === true) return { state: "connected" };
  if (input.connected === false) return { state: "disconnected" };
  return { state: "unknown", error: "status_unreadable" };
}

export async function checkCampaignInstanceConnection(
  instance: CampaignInstanceKey,
  input: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    now?: number;
    timeoutMs?: number;
  } = {},
): Promise<{ state: CampaignConnectionState; error?: string }> {
  const env = input.env ?? process.env;
  const now = input.now ?? Date.now();
  const cached = statusCache.get(instance);
  if (cached && now - cached.at < STATUS_CACHE_MS) return { state: cached.value };
  const lookup = await zapiInstanceGet({
    instance,
    suffix: "/status",
    timeoutMs: input.timeoutMs ?? STATUS_LOOKUP_MS,
    env,
    fetchImpl: input.fetchImpl,
  });
  const decision = campaignConnectionDecision({
    dryRun: zapiDryRun(env),
    configured: zapiInstanceReady(instance, env),
    lookupOk: lookup.ok,
    connected: readZapiConnectedFlag(lookup.body),
    httpStatus: lookup.status,
    error: lookup.error,
  });
  if (decision.state !== "unknown") statusCache.set(instance, { at: now, value: decision.state });
  return decision;
}

export async function resolveCampaignChannelPhone(
  instance: CampaignInstanceKey,
  input: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    now?: number;
    timeoutMs?: number;
  } = {},
): Promise<string | null> {
  const fallback = campaignFallbackPhone(instance);
  const env = input.env ?? process.env;
  const now = input.now ?? Date.now();
  const cached = phoneCache.get(instance);
  if (cached && now - cached.at < PHONE_CACHE_MS) return cached.value || fallback;
  if (!zapiInstanceReady(instance, env) || zapiDryRun(env)) {
    phoneCache.set(instance, { at: now, value: fallback });
    return fallback;
  }
  try {
    const lookup = await zapiInstanceGet({
      instance,
      suffix: "/device",
      timeoutMs: input.timeoutMs ?? CHANNEL_LOOKUP_MS,
      env,
      fetchImpl: input.fetchImpl,
    });
    const live = lookup.ok ? readZapiDevicePhone(lookup.body) : null;
    const phone = live || fallback;
    phoneCache.set(instance, { at: now, value: phone });
    return phone;
  } catch {
    return fallback;
  }
}

export async function campaignChannelList(input: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: number;
} = {}): Promise<Array<{ key: CampaignInstanceKey; label: string; ready: boolean; isDefault: boolean }>> {
  const env = input.env ?? process.env;
  const keys: CampaignInstanceKey[] = ["ka_bot", "main", "poly"];
  const phones = await Promise.all(keys.map(async (key) => {
    try {
      return await resolveCampaignChannelPhone(key, input);
    } catch {
      return campaignFallbackPhone(key);
    }
  }));
  return keys.map((key, index) => ({
    key,
    label: campaignChannelLabel(key, phones[index]),
    ready: zapiInstanceReady(key, env),
    isDefault: key === "ka_bot",
  }));
}

export function campaignDisconnectedPauseReason(): string {
  return CAMPAIGN_DISCONNECTED_PAUSE;
}

export function campaignConnectionRetryAt(now: number): number {
  return now + CAMPAIGN_CONNECTION_RETRY_MS;
}

export function resetCampaignChannelCache(): void {
  phoneCache.clear();
  statusCache.clear();
}
