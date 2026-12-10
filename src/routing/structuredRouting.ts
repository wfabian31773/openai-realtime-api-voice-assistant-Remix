/**
 * v311: STRUCTURED_ROUTING_MODE — the voice agent files through the ticketing
 * app's master routing table instead of choosing a department per line.
 *
 * WHAT CHANGES ON A STRUCTURED LINE
 *   - The filing tool still classifies the caller's words (its pair, its
 *     cross-queue reader), and `intakeFor` turns that into `request_type`
 *     and the fields around it.
 *   - The POST carries the structured fields (contract §2) and NO department:
 *     `departmentId`, `requestTypeId`, `requestReasonId` and `queue` are
 *     removed from the wire body. The table decides department, type, reason,
 *     assignee and priority (create-ticket in ROUTING_TABLE_MODE=live, set in
 *     production on 2026-12-06).
 *   - The voice-side department overrides do not run: Spanish-to-OCS (v297,
 *     the table's R-028/R-038 read `caller_language`), the surgeon tie (v307,
 *     the table's G6/R-031), and the per-line cross-queue department.
 *   - `filed:false` comes back as a don't-file code (DF-01..DF-11). The agent
 *     speaks the returned script, does not file again for that need, and does
 *     not promise a callback (contract §4.2). It is never queued for replay.
 *
 * THE FLAG, read on every filing so a rollback is an env change:
 *   STRUCTURED_ROUTING_MODE unset   -> the ready lines below
 *                           'off'   -> no line (today's legacy filing)
 *                           'all'   -> tech, optical, surgery
 *                           'tech,optical' -> exactly those lines
 *
 * LEGACY FALLBACK, logged: a line not on the table, a filing without a pair
 * (no classifier ran), or the flag off files exactly as before, with its own
 * department. Every such filing logs `[STRUCTURED ROUTING] legacy` with the
 * line and the reason, ids only.
 */
import type { CreateTicketParams, CreateTicketResponse } from '../../server/services/ticketingApiClient';
import { callLanguageFor } from '../services/callLanguage';
import { isSpanishLanguage } from '../services/spanishSchedulingToOcs';
import { DEPARTMENT_KEYS, type EntryLine, type TablePayload } from './tableContract';
import { intakeFor } from './requestTypeMap';

/**
 * Lines whose filing the table covers today, measured by the 30-day replay
 * (Nov 16 - Dec 10 2026, ids and counts in the PR).
 *   tech: on. Agreement with the department staff left the ticket in went
 *     from 93.1% to 93.6% (pre-surgery drops now reach Surgery, R-023).
 *   optical: on. 80.8% -> 79.8% outside Spanish scheduling; Spanish
 *     scheduling follows R-028 (OCS), the rule already live since v297.
 *   surgery: opt-in ('all' or a list). The table's surgeon gate (G6, DF-06,
 *     Wayne-approved wording Dec 5) gives 72 of 1,274 surgery-line calls no
 *     ticket where today they file to Surgery unassigned; that is a Wayne
 *     call before it is a default.
 *   records: off. The records lane files a request nobody identified
 *     (operator, 2026-09-27); the table answers that with DF-02, no ticket.
 *   after_hours_no_ivr: off. #564 (live cancel/confirm) changes this lane and
 *     ships first; its urgent and on-call flows are untouched either way.
 *   pcp: never. pcp-ticket is outside the table and `.strict()` (contract §6a).
 */
export const READY_LINES: readonly EntryLine[] = ['tech', 'optical'];
// Only lines whose filing path attaches a table payload. records and no-ivr
// are not wired yet (Codex P2 on #576), so the flag cannot name them.
const DESCRIBABLE_LINES: readonly EntryLine[] = ['tech', 'optical', 'surgery'];

export function structuredLines(env: NodeJS.ProcessEnv = process.env): readonly EntryLine[] {
  const raw = (env.STRUCTURED_ROUTING_MODE ?? '').trim().toLowerCase();
  if (!raw || raw === 'on' || raw === 'ready') return READY_LINES;
  if (raw === 'off') return [];
  if (raw === 'all') return DESCRIBABLE_LINES;
  const asked = raw.split(',').map((s) => s.trim());
  return DESCRIBABLE_LINES.filter((l) => asked.includes(l));
}

export function structuredRoutingOn(line: EntryLine, env: NodeJS.ProcessEnv = process.env): boolean {
  return structuredLines(env).includes(line);
}

/** What a filing tool knows about the need, before any department is chosen. */
export interface StructuredFiling {
  line: EntryLine;
  /** The classifier's reading as a taxonomy pair (intent only). */
  pair: { requestTypeId?: number | null; requestReasonId?: number | null };
  /** The caller's words the classifier read (also `request_text`). */
  text: string;
  urgent?: boolean;
  /** Ticketing-app ids resolved by /api/voice-agent/lookup on this call. */
  surgeonProviderId?: number;
  homeLocationId?: number;
  /** P26. How the surgeon id was found; defaults to 'asked'. */
  surgeonSource?: TablePayload['surgeon_source'];
  /** P07. Leave unset when the tool does not know who is calling. */
  callerType?: TablePayload['caller_type'];
}

const isTwilioSid = (sid: unknown): sid is string => typeof sid === 'string' && /^CA[0-9a-f]{32}$/i.test(sid);

function isoDob(p: CreateTicketParams): string | undefined {
  const y = p.patientBirthYear?.trim();
  const m = p.patientBirthMonth?.trim();
  const d = p.patientBirthDay?.trim();
  if (!y || !m || !d || !/^\d{4}$/.test(y) || !/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(d)) return undefined;
  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const t = new Date(`${iso}T12:00:00Z`);
  return Number.isFinite(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : undefined;
}

function language(sid: string | undefined): TablePayload['caller_language'] {
  return sid && isSpanishLanguage(callLanguageFor(sid)) ? 'es' : 'en';
}

const IDENTITY_KEYS = ['patient_first_name', 'patient_last_name', 'patient_dob', 'patient_match_status', 'dob_source', 'callback_number'] as const;

/**
 * Who the caller is, from the params. Run again on the params as sent:
 * createTicket resolves the validated patient and the record's own names
 * after the tool built the filing (Codex P2 on #576).
 */
function identityFields(params: CreateTicketParams): Partial<TablePayload> {
  const sid = params.callData?.callSid;
  const validated = params.validatedPatient;
  const dob = isoDob(params);
  return {
    ...(params.patientFirstName ? { patient_first_name: params.patientFirstName.slice(0, 100) } : {}),
    ...(params.patientLastName ? { patient_last_name: params.patientLastName.slice(0, 100) } : {}),
    ...(dob ? { patient_dob: dob } : {}),
    ...(validated && isTwilioSid(sid) && validated.callSid === sid
      ? { patient_match_status: 'matched' as const, dob_source: 'record' as const }
      : { patient_match_status: 'not_found' as const, ...(dob ? { dob_source: 'spoken' as const } : {}) }),
    ...(params.patientPhone ? { callback_number: params.patientPhone.slice(0, 32) } : {}),
  };
}

/** P01-P52 for one filing. Pure apart from the call's spoken language. */
export function tablePayloadFor(params: CreateTicketParams, filing: StructuredFiling): TablePayload {
  const sid = params.callData?.callSid;
  const intake = intakeFor({ line: filing.line, pair: filing.pair, text: filing.text, urgent: filing.urgent });
  const payload: TablePayload = {
    entry_line: filing.line,
    caller_language: language(sid),
    request_type: intake.request_type,
    ...(intake.secondary_request_type ? { secondary_request_type: intake.secondary_request_type } : {}),
    ...(intake.surgery_status ? { surgery_status: intake.surgery_status } : {}),
    request_text: (filing.text || params.description || '').trim().slice(0, 2000),
    // Role only when the tool knows it; unknown is omitted, never assumed a patient (Codex P2 on #576).
    ...(filing.callerType ? { caller_type: filing.callerType } : {}),
    ...(isTwilioSid(sid) ? { call_sid: sid } : {}),
    ...identityFields(params),
    ...(filing.urgent ? { urgent_symptom: true } : {}),
  };
  if (filing.homeLocationId) {
    payload.home_location_id = filing.homeLocationId;
    payload.location_source = params.locationIdSource === 'history' ? 'record_last_visit' : 'asked';
  }
  if (filing.surgeonProviderId) {
    payload.surgeon_provider_id = filing.surgeonProviderId;
    payload.surgeon_source = filing.surgeonSource ?? 'asked';
  }
  return payload;
}

/**
 * Mark a legacy filing as a structured one. The legacy fields stay on the
 * params (the outbox replays them and the flag can be switched off between
 * a write and its replay); the wire body is decided when it is sent.
 */
export function withStructuredRouting(params: CreateTicketParams, filing: StructuredFiling): CreateTicketParams {
  if (!structuredRoutingOn(filing.line)) {
    console.info(`[STRUCTURED ROUTING] legacy line=${filing.line} reason=flag_off`);
    return params;
  }
  return { ...params, tablePayload: tablePayloadFor(params, filing) };
}

/**
 * The JSON body create-ticket receives. Structured: the table fields and the
 * legacy identity fields, never a department. Legacy: unchanged (and never
 * the table fields, so an `entry_line` + `caller_language` pair cannot reach
 * the server without its `request_type`).
 */
export function wireBodyFor(params: CreateTicketParams, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const { tablePayload, ...legacy } = params as CreateTicketParams & { tablePayload?: TablePayload };
  if (!tablePayload || !structuredRoutingOn(tablePayload.entry_line, env)) return legacy;
  const body: Record<string, unknown> = { ...legacy, ...tablePayload };
  for (const key of IDENTITY_KEYS) delete body[key];
  Object.assign(body, identityFields(legacy as CreateTicketParams));
  // The office is read from the params as sent, after the facility filter
  // (Codex P2 on #576): an id the filter dropped never reaches the table.
  if (typeof legacy.locationId === 'number' && legacy.locationId > 0) {
    body.home_location_id = legacy.locationId;
    body.location_source ??= 'asked';
  } else {
    delete body.home_location_id;
    delete body.location_source;
  }
  for (const key of DEPARTMENT_KEYS) delete body[key];
  delete body.routingAskExhausted; // a legacy gate flag; the table has its own gates
  return body;
}

export function isStructured(params: CreateTicketParams, env: NodeJS.ProcessEnv = process.env): boolean {
  const tp = (params as CreateTicketParams & { tablePayload?: TablePayload }).tablePayload;
  return !!tp && structuredRoutingOn(tp.entry_line, env);
}

/**
 * The tool result for `filed:false` (contract §4.2). DF-04/DF-05 are live
 * read-backs and DF-09/DF-11 are instructions, not sentences; the others are
 * spoken exactly as the table wrote them.
 */
export function notFiledToolResult(res: CreateTicketResponse, toolName: string) {
  const code = res.reasonCode ?? 'DF-01';
  console.warn(`[STRUCTURED ROUTING] not filed tool=${toolName} code=${code} rule=${res.ruleId ?? 'none'}`);
  const instruction = code === 'DF-09' || code === 'DF-11';
  return {
    success: false as const,
    error: `not filed: ${code}`,
    filed: false,
    retryable: false,
    reason_code: code,
    ...(instruction ? {} : { say_exactly: res.script }),
    message: instruction
      ? 'No ticket was created for this request. Close the call politely. Do not say a request was taken and do not promise a callback.'
      : 'No ticket was created for this request. Say the say_exactly sentence to the caller word for word. ' +
        'Do not file this request again on this call, do not say a ticket or request was created, and do not promise a callback.',
  };
}
