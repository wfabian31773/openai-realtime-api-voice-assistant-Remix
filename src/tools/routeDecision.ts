import { resolveViaTable, type RoutingTableInput } from '../services/routingTableClient';
import { detectCrossQueue, type QueueRedirect } from './queueRouting';

interface RouteInput extends Omit<RoutingTableInput, 'agentUsed'> {
  line: string;
  homeDepartmentId: number;
  homeRequestTypeId: number;
  homeRequestReasonId: number;
  surgeryDateGiven?: boolean;
  /** Records supplies its own detector and document/no-name filing holds. */
  localDecision?: RouteDecision;
}

export interface RouteDecision {
  departmentId: number;
  requestTypeId: number;
  requestReasonId: number;
  redirect: QueueRedirect | null;
  spokenTeamName?: string;
  requestReason?: string;
}

function localRoute(input: RouteInput): RouteDecision {
  const redirect = detectCrossQueue(input.description, input.homeDepartmentId, { surgeryDateGiven: input.surgeryDateGiven });
  return {
    departmentId: redirect?.departmentId ?? input.homeDepartmentId,
    requestTypeId: redirect?.requestTypeId ?? input.homeRequestTypeId,
    requestReasonId: redirect?.requestReasonId ?? input.homeRequestReasonId,
    redirect,
  };
}

/** Lines the master routing table governs (ticketing lib/routing/intent.ts TABLE_LINES). */
export const TABLE_LINES = new Set(['optical', 'surgery', 'tech']);

/** Read the switch on every call; shadow never holds up the local filing path. */
export async function decideRoute(input: RouteInput): Promise<RouteDecision> {
  const local = input.localDecision ?? localRoute(input);
  const mode = process.env.ROUTING_TABLE_MODE;
  if (mode !== 'shadow' && mode !== 'live') return local;
  // The records line keeps its own decision (third-party holds, no-name holds,
  // recordsLineRedirect) until ticketing's table vendors that logic; ticketing
  // does not re-route records-line calls either.
  if (!TABLE_LINES.has(input.line)) return local;

  const pending = resolveViaTable({
    agentUsed: input.line,
    description: input.description,
    requestReasonId: input.requestReasonId ?? input.homeRequestReasonId,
    locationId: input.locationId,
    providerId: input.providerId,
  });
  if (mode === 'shadow') {
    void pending.then(table => {
      console.info('[ROUTING TABLE] shadow ' + JSON.stringify({
        local: { departmentId: local.departmentId, requestTypeId: local.requestTypeId, requestReasonId: local.requestReasonId },
        table: table ? { departmentId: table.departmentId, requestTypeId: table.requestTypeId, requestReasonId: table.requestReasonId } : null,
        intent: table?.intent ?? null,
        rulesetVersion: table?.rulesetVersion ?? null,
      }));
    });
    return local;
  }
  const table = await pending;
  if (!table) return local;
  const spokenTeamName = table.spokenTeamName?.trim() || undefined;
  return {
    departmentId: table.departmentId,
    requestTypeId: table.requestTypeId,
    requestReasonId: table.requestReasonId,
    spokenTeamName,
    requestReason: table.intent,
    redirect: table.departmentId === input.homeDepartmentId ? null : {
      departmentId: table.departmentId,
      departmentName: spokenTeamName || (table.departmentId === local.redirect?.departmentId ? local.redirect.departmentName : 'receiving'),
      requestTypeId: table.requestTypeId,
      requestReasonId: table.requestReasonId,
      requestReason: table.intent,
      note: 'Request taken on another line and routed by its subject.',
    },
  };
}
