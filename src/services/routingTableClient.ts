import { getEnvironmentConfig } from '../config/environment';

export interface RoutingTableInput {
  agentUsed: string;
  description: string;
  requestReasonId?: number;
  locationId?: number;
  providerId?: number;
}

export interface RoutingTableDecision {
  mode: string;
  rulesetVersion: string | number;
  ruleId: string | number | null;
  intent: string;
  departmentId: number;
  requestTypeId: number;
  requestReasonId: number;
  spokenTeamName?: string | null;
}

const TIMEOUT_MS = 1500;
const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 500;
const cache = new Map<string, { expires: number; decision: RoutingTableDecision }>();
let connectionKey = '';

function isDecision(value: unknown): value is RoutingTableDecision {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return typeof r.mode === 'string' && typeof r.intent === 'string'
    && (typeof r.rulesetVersion === 'string' || (typeof r.rulesetVersion === 'number' && Number.isFinite(r.rulesetVersion)))
    && (r.ruleId === null || typeof r.ruleId === 'string' || (typeof r.ruleId === 'number' && Number.isFinite(r.ruleId)))
    && [r.departmentId, r.requestTypeId, r.requestReasonId].every(id => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
    && (r.spokenTeamName == null || typeof r.spokenTeamName === 'string');
}

/** Advisory only. Bound the entire fetch/body read, and never log request/error text. */
export async function resolveViaTable(input: RoutingTableInput): Promise<RoutingTableDecision | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Same configuration, base-URL normalization and auth as create-ticket.
    const { systemUrl, apiKey } = getEnvironmentConfig().ticketing;
    if (!systemUrl?.trim() || !apiKey?.trim()) {
      console.warn('[ROUTING TABLE] missing config');
      return null;
    }
    const baseUrl = systemUrl.replace(/\/$/, '');
    const connection = JSON.stringify([baseUrl, apiKey]);
    if (connection !== connectionKey) {
      cache.clear();
      connectionKey = connection;
    }
    const key = JSON.stringify([
      input.agentUsed, input.description.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase(),
      input.requestReasonId ?? null, input.locationId ?? null, input.providerId ?? null,
    ]);
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expires > now) return { ...hit.decision };
    cache.delete(key);

    const controller = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, TIMEOUT_MS);
    });
    const request = async (): Promise<RoutingTableDecision> => {
      const response = await fetch(`${baseUrl}/api/voice-agent/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
        body: JSON.stringify(input),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result: unknown = await response.json();
      if (!isDecision(result)) throw new Error('invalid response');
      return result;
    };
    const decision = await Promise.race([request(), timeout]);
    for (const [oldKey, entry] of cache) {
      if (entry.expires <= Date.now()) cache.delete(oldKey);
    }
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(key, { expires: Date.now() + TTL_MS, decision });
    return { ...decision };
  } catch {
    // Fetch/JSON errors can include patient text or URLs. Never print them.
    console.warn('[ROUTING TABLE] lookup failed; using local routing');
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
