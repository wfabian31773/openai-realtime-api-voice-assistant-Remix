/**
 * Per-call tool timeline — FLEET-WIDE.
 *
 * Records one event per tool call (in memory, keyed by the OpenAI callId),
 * exposes the live timeline for the SD Pilot dashboard, and flushes the
 * finished timeline onto call_logs.tool_timeline + tool_call_count when the
 * call ends. Evidence of WHAT the agent did, not just what it said.
 *
 * Built for azul (hence the original name, `azulToolTimeline`), and azul-only
 * until 2026-08-01. That limit is what made D11 undiagnosable: on 07-31, 60
 * answering-service calls promised the caller a callback and no ticket was
 * ever created, and because tool_call_count and tool_timeline were NULL on
 * every non-azul row — 83% of the day's volume — there was no way to tell
 * whether create_ticket was never called, called and failed, or pre-empted by
 * a hangup. You cannot fix what you cannot see. Now every agent records.
 *
 * PHI discipline: tool names, an ALLOW-LISTED subset of arguments (appointment
 * type, intent, reason, department — never a name, DOB, phone, or free-text
 * description), and outcome-relevant result fields. The allow-list is the
 * safety mechanism: an argument key that is not listed is dropped, so a new
 * tool leaks nothing by default.
 */

import { db } from '../../server/db';
import { callLogs } from '../../shared/schema';
import { and, eq, sql } from 'drizzle-orm';
import { shadowTap } from '../shadow/tap'; // observation-only tap; no-op unless SHADOW_MODE_ENABLED
import { callMetadataForDB } from './callMetadataStore';
import type { DirectorAction } from '../director/director';
import { dobShape } from '../tools/dobParts';
import { suppliedArgNames } from '../tools/ticketToolOutcomes';
import { answeredWithoutTicket } from './answeredCallDisposition';
import { recordToolPayload, payloadFor } from './toolPayloads';
import { isTwilioCallSid } from '../tools/callSid';

export interface AzulToolEvent {
  at: string;               // ISO timestamp
  tool: string;             // tool name, e.g. sage_book
  args: Record<string, unknown>;   // REDACTED subset of arguments
  outcome: Record<string, unknown>; // outcome-relevant subset of the result
  ms: number;               // tool latency
}

/**
 * One director intervention, in the only form that may leave the call.
 *
 * PHI discipline, and it is the whole reason this is a separate type rather
 * than the DirectorAction itself: `DirectorAction.text` and `.speak` quote the
 * caller back to themselves — "The caller already gave their date of birth:
 * \"October 5th, 1983\"" — so both are PHI and NEITHER is stored. What lands
 * in the database is the verdict only: how hard we pushed, why, and on which
 * FIELD NAME. `topic` is a field name from ASK_TOPICS ('date of birth', 'last
 * name', 'bundled'), never a field value.
 */
export interface DirectorTimelineAction {
  at: string;                                        // ISO timestamp
  enforcement: 'inject' | 'author' | 'force_exit';   // how hard the director pushed
  code: string;                                      // why, e.g. reask_answered_field
  topic: string;                                     // WHICH FIELD, never its value
}

const timelines = new Map<string, {
  events: AzulToolEvent[];
  callSid?: string;
  callLogId?: string;
  /** Which agent produced these events — picks the classifier at flush time.
   *  Absent means azul, which is the only agent that recorded before
   *  2026-08-01. */
  agentSlug?: string;
  /** How many events the last successful DB write persisted. A flush is a
   *  no-op when this still equals events.length. */
  flushedCount?: number;
  /** Director interventions on this call (2026-08-03). Kept beside `events`
   *  rather than inside it so tool_call_count, the purpose/result classifiers,
   *  the graders and the shadow replay all keep counting tool calls only. */
  directorActions?: DirectorTimelineAction[];
  /** Flush idempotence for the director block, mirroring flushedCount. */
  flushedDirectorCount?: number;
  /**
   * The tail of this entry's flush chain, so two flushes for one call can
   * never be in flight at once (Codex P1, #320).
   *
   * `mediaStreamBridge.handleToolCall` dispatches every tool call in one model
   * response CONCURRENTLY, and the per-tool flush turned that into overlapping
   * UPDATEs on one row. The older write could land last, overwrite the newer
   * timeline, and then mark the LARGER event count durable — so the reaper saw
   * a complete entry over a truncated row and never repaired it. That is the
   * 2026-07-28 race (17 of 51 timelines gutted) with a much shorter fuse,
   * because this fires per TOOL rather than per call.
   */
  flushChain?: Promise<void>;
  /** When this entry was opened. The reaper used to date an entry by its first
   *  TOOL event, which leaks any entry that only ever held director actions. */
  startedAt: number;
}>();

type TimelineEntry = NonNullable<ReturnType<typeof timelines.get>>;

/** Get or open the entry for a call, and fold in whatever ids we were given. */
function entryFor(
  callId: string,
  ids?: { callSid?: string; callLogId?: string; agentSlug?: string },
): TimelineEntry {
  let entry = timelines.get(callId);
  if (!entry) {
    entry = { events: [], startedAt: Date.now() };
    timelines.set(callId, entry);
  }
  if (ids?.callSid) entry.callSid = ids.callSid;
  if (ids?.callLogId) entry.callLogId = ids.callLogId;
  if (ids?.agentSlug) entry.agentSlug = ids.agentSlug;
  return entry;
}

/** Argument keys that are safe to persist per tool (everything else dropped). */
const SAFE_ARG_KEYS = new Set([
  'intent', 'eventName', 'locationId', 'providerId', 'resourceId', 'daysAhead',
  'slotDateTime', 'handoffReason', 'method', 'reasonForCall', 'requestedLocation',
  'requestedTimeframe', 'urgencyScreenResult', 'includePast', 'reason', 'name',
  'coverageType', 'healthPlan', 'medicalGroup', 'pcpName',
  // Fleet tools (answering-service, no-ivr), 2026-08-01. Routing and shape
  // ONLY. Deliberately absent, and they must stay absent: first_name,
  // last_name, middle_initial, date_of_birth, callback_number, email,
  // subject, description, request_description, unresolved_info, value,
  // key_phrases — every one is either a direct identifier or free text the
  // caller's own words land in.
  'department_id', 'request_type_id', 'request_reason_id', 'priority',
  'confirmation_type', 'location_id', 'provider_id', 'decision_type',
  // PCP, 2026-08-14. `callPurpose` and `callerFacilityType` are closed enums
  // (PCP_CALL_PURPOSE_SLUGS / PCP_FACILITY_TYPES) that name a DESK, not a
  // person — the same class of routing value as department_id above. They are
  // the two fields that decide where a professional's request lands, and until
  // now neither was observable. Still absent, and staying absent: callerName,
  // callerOrganization, callerRole, callbackNumber, statedRelationship,
  // patientFirstName, patientLastName, patientDob, patientMrn, narrative.
  'callPurpose', 'callerFacilityType',
  /**
   * azul handoff ladder, 2026-08-17. A closed enum — 'yes' | 'no' |
   * 'not_established' — saying whether THIS LINE could have finished what the
   * caller wanted. Same class as the two above: it names a capability, not a
   * person.
   *
   * Without it the `sage_handoff_ladder` rows record only the handoff reason,
   * so "how many deflections were things we could have done ourselves?" — the
   * question the whole ladder was built to answer — stays unanswerable. Caught
   * on the fourth review pass, which also noticed my test passed anyway
   * because it only checked the source mentioned the field.
   */
  'schedulableHere',
  // v267: record_answered_question's own yes or no on whether anything is
  // still owed to the caller (afterHoursAnsweredQuestion.ts). A boolean.
  'follow_up_owed',
]);

/** Booleans derived from arguments we must NOT store verbatim. "Did the agent
 *  flag a gap?" is the diagnostic question; the caller's phrasing of the gap
 *  is PHI-adjacent free text and never leaves the call. */
/** The filing tools whose argument NAMES the timeline records as `supplied`
 *  (v198), beside every `file_*_ticket`. */
const SUPPLIED_NAME_TOOLS: ReadonlySet<string> = new Set([
  'create_ticket',
  'create_pcp_task',
  'handle_patient_medical_records_request',
  'handoff_to_pcp',
  'record_automated_resolution',
  'escalate_to_human',
]);

function derivedFlags(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (tool === 'create_ticket') {
    out.hasUnresolvedInfo = Boolean(args?.unresolved_info);
    // Whether the agent had the identity fields it needs, without storing them.
    out.hasPatientName = Boolean(args?.first_name && args?.last_name);
    out.hasCallbackNumber = Boolean(args?.callback_number);
  }
  /**
   * WHAT record_pcp_intake WAS TOLD — as field NAMES, never values.
   *
   * This is the tool the whole PCP line turns on, and until 2026-08-14 it was
   * completely invisible: every one of its arguments is an identifier, so the
   * allow-list dropped all of them, and its result is a PcpDirectorDecision
   * whose keys were not in the outcome list either. The timeline recorded
   * `{"args":{},"outcome":{}}`, nine times on one call, which is
   * indistinguishable from the model calling it empty.
   *
   * That mattered on CAf00cfcb4 (2026-08-14 06:45 PT): the agent asked the
   * caller his name twice and his professional relationship twice, and there
   * was no way to tell from the data whether the tool had been given the
   * answers and ignored the reply, or never given them at all.
   *
   * `recorded` is Object.keys — the NAMES of the fields the model passed. The
   * same discipline `missingFields` already uses in summarizeResult: a field
   * name is not a patient.
   */
  /**
   * WHY A DATE OF BIRTH WAS REFUSED — as a shape, never a value.
   *
   * The filing tools refuse with `missingFields: ["date_of_birth"]`, which is
   * two different failures wearing one name: the model sent nothing, or the
   * model sent something the parser would not take. They need opposite fixes,
   * and until now the timeline could not tell them apart, because
   * `date_of_birth` is correctly excluded from SAFE_ARG_KEYS and the row read
   * `"args": {}`.
   *
   * On 2026-09-03 that cost the answer to a live one: surgery refused a caller
   * four times for a date she had just confirmed back to the agent, and every
   * form the transcript makes plausible parses on the deployed build.
   *
   * dobShape() replaces digits with `#` and letters with `a`, so this records
   * "# # ##" or "(none)" — the same discipline as `recorded` above. A shape is
   * not a birthday.
   */
  if (tool === 'create_ticket' || /^file_[a-z_]+_ticket$/.test(tool)) {
    out.dobShape = dobShape(args?.date_of_birth);
  }
  /**
   * WHETHER EACH HALF OF THE NAME WAS PASSED — two booleans, never the name.
   *
   * v127. On CA63467308b45e3e7f9118cde1b67be7bf (2026-10-26) the caller spelled
   * the patient's last name and gave the first name later, and the
   * create-ticket POST carried neither. "Did the model drop them, or the
   * tool?" had no answer in this table: a filing tool's row recorded the
   * date's SHAPE and nothing about the name, and the tool blanks a half name
   * once its one ask is spent. With these two, the next one is a query.
   * `create_ticket` keeps its own combined `hasPatientName` above.
   */
  if (/^file_[a-z_]+_ticket$/.test(tool)) {
    out.hasFirstName = typeof args?.first_name === 'string' && args.first_name.trim() !== '';
    out.hasLastName = typeof args?.last_name === 'string' && args.last_name.trim() !== '';
  }
  /**
   * WHICH FIELDS EACH FILING TOOL WAS GIVEN — names, never values. v198.
   *
   * Operator, 2026-11-10, on PCP-82755: "we need to understand why these
   * fields are not being populated correctly", with a daily review of every
   * ticket. A field the caller gave and the ticket lacks has four causes: the
   * model never put it in a field (it went into the narrative, or nowhere),
   * the ticket filed before the caller was asked, the tool dropped it, or the
   * app did. The first two need to know what the tool RECEIVED, and only the
   * queue lanes' registry path recorded that (`ticket_tool_summary`, v166);
   * PCP's and the after-hours line's hand-built filing tools recorded only
   * the routing keys on the allow-list. `record_pcp_intake` already records
   * its own names as `recorded` below.
   */
  if (SUPPLIED_NAME_TOOLS.has(tool) || /^file_[a-z_]+_ticket$/.test(tool)) {
    out.supplied = suppliedArgNames(args ?? {});
  }
  if (tool === 'record_pcp_intake') {
    const keys = Object.keys(args ?? {}).filter((k) => args?.[k] != null && args[k] !== '');
    out.recorded = keys;
    out.recordedCount = keys.length;
    // The single question this exists to answer: was it called with nothing?
    out.empty = keys.length === 0;
  }
  return out;
}

function redactArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      Object.entries(args ?? {}).filter(([k, v]) => SAFE_ARG_KEYS.has(k) && v != null),
    ),
    ...derivedFlags(tool, args ?? {}),
  };
}

/** Pull the outcome-relevant fields out of a tool's JSON result string. */
function summarizeResult(tool: string, resultJson: string): Record<string, unknown> {
  let parsed: any;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return { unparsed: true };
  }
  // THE ENVELOPE, third strike (2026-07-24 21:04 call classified a CONFIRMED
  // booking as "attempted"): the service wraps every response as
  // {tool, result} — unwrap before reading outcome fields, same as the two
  // parsers this already bit on 07-22.
  parsed = parsed?.result ?? parsed;
  const out: Record<string, unknown> = {};
  for (const k of [
    'decision', 'reason', 'booking_status', 'appointmentId', 'matchSignal',
    // The sweep reads this to catch a cancelled-but-not-rebooked reschedule
    // (and a confirmed one); without it neither was ever visible.
    'reschedule_status',
    'callback_id', 'error', 'cancelled', 'rules_version',
    'status', 'verified', 'identityVerified', 'matchCount', 'recentSurgicalContext',
    'earliest_bookable_date', 'eligibility_due_date', 'intakeId', 'new_patient_earliest_date',
    'ok', 'skipped', 'detail', 'transferred',
    // Fleet tools. ticket_number identifies the TICKET, not the patient, and
    // is the field D11 turns on: it is the difference between "the agent
    // promised a callback and filed it" and "promised and filed nothing".
    'success', 'ticket_number', 'ticketNumber', 'validationError',
    // A request the POST could not file and the outbox is now holding.
    // Without this key a captured request is indistinguishable in the
    // timeline from a filed one — success is true for both, and only this
    // says there is no ticket number because there is not one yet.
    'filed_pending',
    'department', 'requestType', 'escalated', 'patientFound',
    /**
     * HOW the patient was matched, and whether that counts as an identity.
     *
     * Neither is PHI — one is an enum from a fixed set
     * ('phone' | 'name' | 'dob' | 'name_and_dob'), the other a boolean — and
     * without them the timeline cannot answer the question that matters about
     * lookup_patient: 2,819 calls to it in the fourteen days to 2026-09-03
     * and not one of them says how the match was made.
     *
     * That blindness is why the name-only carry-forward hazard in
     * sharedPatientTools.ts could not be fixed on 2026-09-03: BACKEND_HANDOFF
     * forbids changing the ticket path on a number nobody can measure, so the
     * measurement had to come first.
     */
    'matched_by', 'identity_is_certain',
    /**
     * WHETHER THE LOOKUP FOUND ANYBODY, AND HOW MANY — the two fields that
     * separate the branches `identity_is_certain: false` collapses (CLAUDE.md,
     * the v28 row). `lookup_patient` answers false in three shapes: found
     * nobody, found one person nobody has confirmed, and found SEVERAL — and
     * only the last carries `candidate_count`. With neither key here, the
     * 2026-09-16 worksheet could not say how many of the 33 date-of-birth
     * refusals behind a matched lookup were the ambiguous branch (which
     * deliberately forgets the record) and how many were the no-entry gap,
     * so a safety-relevant fix was written and reverted for want of a number.
     * A boolean and a count: no PHI.
     */
    'found', 'candidate_count',
    /**
     * How many times this call's lookup missed on a name or date of birth the
     * caller had already given (sharedPatientTools.ts, LOOKUP_MISS_LIMIT). A
     * count, no PHI: it is what makes "the second miss ended the ask" a
     * number rather than a console line.
     */
    'lookup_misses',
    /**
     * WHY THE LOOKUP DID NOT RUN — RULE ZERO 2a's gate (operator ruling,
     * 2026-09-19). One string from a closed set, no PHI. It is here from the
     * start deliberately: v48 exists because `found` and `candidate_count`
     * were NOT on this list, so "how often is `identity_is_certain: false`
     * actually ambiguous?" answered 0 on every lane and that zero was the
     * instrument rather than the fleet. A gate nobody can count is a gate
     * nobody can tune, and this one has a dial the operator will want.
     */
    'suppressed',
    // The form at call time (2026-09-27): which channel the patient chose and
    // whether the ticketing app confirmed the link went out. Both PHI-free.
    'form_channel',
    'form_sent',
    // v103: a records filing ROUTED OUT of Medical Records answers
    // `form_applies: false`, so "how often is a routed-away caller offered a
    // link" is a count, not a transcript scan. A boolean, no PHI.
    'form_applies',
    // v153: a filing on a call that had already filed (`already_filed`) and
    // whether its details reached the ticket (`details_added`). Two booleans,
    // no PHI. The A1 test call's second filing was invisible in the timeline
    // but for its 101 ms; with these, how often a later filing adds something
    // is a count.
    'already_filed',
    'details_added',
    // v256: the priority a tech filing landed at (`high`, `medium`, or
    // `unknown` on a repeat whose first filing this process never saw) and
    // whether the agent may tell the caller it is marked urgent. A closed enum
    // and a boolean, no PHI: a caller told "urgent" on a medium ticket is then
    // a join against the transcript, not a lookup in the Support Center.
    'priority',
    'marked_urgent',
    // v246: what a returned NPX outreach call's re-check against the movable
    // list said (`current`, `off_list`, `gone`, `unavailable`, or `at_dial` /
    // `demo` where none ran). One string from a closed set, no PHI: an
    // Existing patient refused on a returned call is a count.
    'class_gate',
    // v127: a records filing the ticketing app refused, logged instead as a
    // general Medical Records ticket BEFORE the caller was told it was taken
    // (Codex P2 on #376). A boolean, no PHI — "how often does the app refuse
    // a records filing outright" is a count, not a log search.
    'recovered_after_refusal',
    // v225: a records filing or classification that is a correction to the
    // records or withdrawing a records request ('amendment' | 'cancellation',
    // a closed set, no PHI). Medical Records work off the CAP clock, so how
    // many there are is a count, not a transcript read.
    'records_work',
    // v232: file_records_ticket read the delivery method (true) from the
    // call, or found the destination was given on the call ('stated'; the
    // ticket then points at the recording, and no destination is read),
    // because the model did not pass it on. A boolean and a closed set, no
    // PHI: the count of answers the transcript carried to the ticket.
    'method_heard',
    'send_to_heard',
    // v218: how book_sooner_exam picked the slot it booked ('date_time' or
    // 'option'), and whether the option number the model also sent, read in
    // the last list as before v218, is another slot. No PHI: the count of
    // bookings the old option-only rule would have put on the wrong slot.
    'booked_by',
    'option_disagreed',
    // v229: what book_sooner_exam received, as fixed words: the date's form
    // ('iso' | 'unreadable' | 'none'), the time's ('read' |
    // 'unreadable' | 'none') and whether an option number came. Never the
    // values: "did the model send the date at all?" becomes a count.
    'received_date',
    'received_time',
    'received_option',
    // v222: whether the booking's Azul appointment was cancelled
    // ('cancelled' | 'not_cancelled') and, when not, the cancel's own
    // refusal code (outreachAzulCancel.ts). Fixed codes, no PHI.
    'azul_cancel',
    'azul_cancel_reason',
    // v226: cancel_sooner_booking. Whether the booking was undone on the
    // call, NPX's own outcome code, and whether the Azul appointment was
    // provably kept. Fixed codes and booleans, no PHI. azul_cancel may now
    // also read 'held': a call booking cancels nothing until the call ends.
    'booking_undone',
    'npx_cancel',
    'azul_kept',
    /**
     * WHY escalate_to_human was refused (one of the gate's three codes) and
     * whether the refusal FILED the ticket (2026-09-29). Both PHI-free. Until
     * now a refused escalation and a sanctioned one were byte-identical in
     * the timeline but for `success`, so "how many refusals left no ticket"
     * was a transcript read; with these two it is a count.
     */
    'refused',
    'ticket_filed',
    // escalate_to_human asked who the request is about before filing or
    // dialling (VA-76222 on a sanctioned escalation; 2026-11-16 on a refused
    // one). A boolean, no PHI: the asks become a count.
    'need_identity',
    /**
     * ONE CALL, ONE TICKET (2026-10-01): a PCP filing tool called again on a
     * call whose request is already filed through create-ticket answers with
     * the existing number and POSTs nothing. A boolean, no PHI — it is what
     * makes "the double ticket stopped" a count rather than a console line.
     */
    'alreadyFiled',
    /**
     * A PCP REQUEST WITH NO REQUEST IN IT IS NOT FILED (operator, 2026-11-11:
     * "tickets that are incomplete should not be filed"). `noRequestAsk` is
     * `ask` (nothing filed, the caller is asked once what they need) or
     * `spent` (still nothing, so nothing files and the call may end);
     * `askLatched` says whether the caller's ask for a person had latched
     * when a transfer was refused. A fixed word and a boolean, no PHI: they
     * make "person-only tickets stopped" and "the transfer was refused
     * because the ask never latched" counts rather than transcript reads.
     */
    'noRequestAsk',
    'askLatched',
    /**
     * WHAT THE IDENTITY CARRY-FORWARD WRITE DID: `stored` | `merged` |
     * `refused_sid` | `refused_name`, absent when the branch was not reached.
     *
     * A fixed word from a closed set, never caller data — the same class of
     * value as `matched_by` above it. It is here because the v58 store probe
     * cannot distinguish a refused write from one that never happened: all
     * three of `rememberVerifiedIdentity`'s early returns leave the map empty,
     * so `storeSize: 0` was the only thing 623 consecutive calls could say
     * (docs/observatory/SPEC-20260923.md). Without this key the question
     * stays unanswerable from SQL, which is the v28/v48 mistake.
     */
    'identity_write',
    /**
     * v179: how many charts one patient has when the person base answered with
     * one of several (same first name, date of birth and phone). A count.
     */
    'charts_on_file',
    /**
     * WHICH LANGUAGE `set_spoken_language` switched the call TO — the tag
     * `normalizeSpokenLanguage` produced ('es', 'tl', 'ko'), never the
     * caller's word for it (that is the ARGUMENT, and it stays dropped).
     *
     * Measured 2026-09-14..27, runtime queue lanes: 574 switch events, and
     * 76 of them on calls whose caller lines carry no Spanish cue — the
     * lane's WORST filing arm at 45.5% — and not one of the 574 says what it
     * switched to, because this key was not here. Without it the question
     * "what are the non-Spanish switches?" cannot be asked from SQL, which
     * is the v28/v48 mistake again.
     */
    'language',
    'say', // directive text — kept so the Phase 7 rubric can grade say-verbatim compliance
    /**
     * What a refused PCP gate told the model to do instead (src/pcp/refusals.ts).
     *
     * Fixed wording from a constant map, never the caller's data — the same
     * class of value as `error` beside it. Stored because the question it
     * answers is the one CA1de3229a could not: when a guard said no, was the
     * agent given a way out, and did it take that one or improvise?
     *
     * Deliberately NOT graded as speak-verbatim like `say` is. This text is
     * for the model and must never be spoken.
     */
    'guidance',
  ]) {
    if (parsed?.[k] !== undefined) out[k] = parsed[k];
  }
  // These outcome flags are booleans only, never caller-supplied text.
  // handoffFailed: escalate_to_human's transfer did not connect (rang or not).
  // dialAttempted: a dial to a person was actually placed; the on-call admin's
  // Calls tab lists only those (review of #520).
  for (const key of ['ticketCreated', 'callbackRequired', 'handoffFailed', 'dialAttempted']) {
    if (typeof parsed?.[key] === 'boolean') out[key] = parsed[key];
  }
  if (Array.isArray(parsed?.upcomingAppointments)) {
    out.upcomingCount = parsed.upcomingAppointments.length;
  }
  if (Array.isArray(parsed?.approved_types)) {
    out.approvedTypesOffered = parsed.approved_types.length;
  }
  if (tool === 'sage_availability') {
    const opts = parsed?.options;
    const arr = Array.isArray(opts) ? opts : Array.isArray(opts?.slots) ? opts.slots : null;
    out.optionCount = arr ? arr.length : (parsed?.options ? 'unknown' : 0);
  }
  if (tool === 'sage_handoff') {
    if (parsed?.method) out.method = parsed.method;
    if (parsed?.queueTeam ?? parsed?.queue_team) out.queue = parsed.queueTeam ?? parsed.queue_team;
    if (parsed?.transferNumber ?? parsed?.transfer_number) out.transferNumber = parsed.transferNumber ?? parsed.transfer_number;
  }
  if (tool === 'get_patient_appointments' && Array.isArray(parsed?.appointments)) {
    out.appointmentCount = parsed.appointments.length;
  }
  // Field NAMES only — the values are the caller's data.
  if (Array.isArray(parsed?.missingFields)) {
    out.missingFields = parsed.missingFields.map(String);
  }
  // v177: the fields a tool's own schema refused, before it ran — names only,
  // never what the model sent (toolInputRefusal.ts).
  if (Array.isArray(parsed?.invalidFields)) {
    out.invalidFields = parsed.invalidFields.map(String);
  }
  /**
   * WHY inherit did not fill date_of_birth — a closed enum, never a value.
   *
   * `dobShape` on args already answers "did the model send it?". This
   * answers the next question: if it did not, and the gate still fired,
   * was there an entry, did it hold a date, and did the name guard reject
   * it, or was the candidate uncertain? A string outside the enum is
   * dropped rather than stored — the allow-list is
   * the safety mechanism, same as every other outcome key.
   */
  if (
    typeof parsed?.carry === 'string'
    && ['fired', 'no_entry', 'entry_without_dob', 'uncertain_identity', 'name_mismatch', 'bad_call_sid'].includes(parsed.carry)
  ) {
    out.carry = parsed.carry;
  }
  /**
   * THE DIRECTOR'S VERDICT — the other half of the PCP blind spot.
   *
   * record_pcp_intake returns a PcpDirectorDecision, and none of its keys were
   * in the list above, so every reply summarized to `{}`. The decision is pure
   * policy: a FIELD NAME to ask next, a disposition slug, and four booleans.
   * Nothing in it is the caller's data.
   *
   * `nextQuestion.prompt` is deliberately NOT stored. It is fixed wording from
   * PROMPTS today, but it is the one field a future change could make quote the
   * caller back — the field name is the diagnostic, so store only that.
   *
   * With this, the sequence is finally readable end to end: what the model
   * recorded, what the director asked for next, and whether the agent then
   * asked that question or a different one.
   */
  if (parsed?.nextQuestion || parsed?.mayTerminate !== undefined || parsed?.handoffEligible !== undefined) {
    if (parsed?.nextQuestion?.field) out.nextField = String(parsed.nextQuestion.field);
    else if (parsed?.mayTerminate !== undefined) out.nextField = null; // intake complete
    // `askBudgetSpent` is an array of FIELD NAMES — no caller data — and it is
    // the signal that answers "did the line get stuck on a question?" from
    // SQL. The tool ceiling's own stops never reach this table and cannot be
    // counted at all; this one deliberately does not repeat that.
    for (const k of ['disposition', 'handoffEligible', 'mayTerminate', 'phiDisclosureAllowed', 'authoritativeToolAllowed', 'mustCreateFallbackTicket', 'askBudgetSpent']) {
      if (parsed?.[k] !== undefined) out[k] = parsed[k];
    }
    // `nextStep` is a fixed code (src/pcp/intakeNextStep.ts) saying the intake
    // was done with nothing on record and which next step the reply named. It
    // is what a count reads; the `guidance` beside it is fixed wording too and
    // is kept by the general allow-list above.
    if (parsed?.nextStep === 'connect_answer_or_file' || parsed?.nextStep === 'file') out.nextStep = parsed.nextStep;
  }
  return out;
}

export function recordAzulToolEvent(
  callId: string,
  tool: string,
  args: Record<string, unknown>,
  resultJson: string,
  ms: number,
  ids?: { callSid?: string; callLogId?: string; agentSlug?: string },
): void {
  if (!callId) return;
  const entry = entryFor(callId, ids);
  entry.events.push({
    at: new Date().toISOString(),
    tool,
    args: redactArgs(tool, args),
    outcome: summarizeResult(tool, resultJson),
    ms,
  });

  // Shadow tap (observation only, default off): copies the already-redacted
  // record. emit never throws or blocks; a shadow bug cannot break the call.
  const recorded = entry.events[entry.events.length - 1];
  shadowTap.emit(
    (recorded.outcome as Record<string, unknown>)?.error ? 'tool_failed' : 'tool_completed',
    callId,
    ids?.agentSlug ?? entry.agentSlug ?? 'unknown',
    { tool, args: recorded.args, outcome: recorded.outcome, ms },
    { sensitive: true, component: 'toolTimeline' },
  );

  /**
   * THE FULL ARGUMENTS AND RESULT, IN THEIR OWN STORE (v238). The event above
   * keeps the allow-listed subset every report reads; this keeps what the
   * tool was actually given and what it answered, scrubbed of credentials,
   * admin-only and kept 30 days (`toolPayloads.ts`). Fired and forgotten, so a
   * failure here costs a record and never a call.
   */
  try {
    const meta = callMetadataForDB.get(callId);
    const callSid =
      ids?.callSid ?? entry.callSid ?? meta?.twilioCallSid ?? (isTwilioCallSid(callId) ? callId : null);
    recordToolPayload({
      callId,
      callSid: callSid ?? null,
      callLogId: ids?.callLogId ?? entry.callLogId ?? meta?.dbCallLogId ?? null,
      agentSlug: ids?.agentSlug ?? entry.agentSlug ?? meta?.agentSlug ?? null,
      seq: entry.events.length - 1,
      tool,
      eventAt: recorded.at,
      ms: Number.isFinite(ms) ? Math.round(ms) : null,
      ...payloadFor({ args, resultJson }),
    });
  } catch {
    /* telemetry must never reach a patient's call */
  }
}

/** Fleet-neutral alias. New call sites should use this name; the azul-prefixed
 *  one is kept because it is threaded through the scheduling agent in a dozen
 *  places and renaming those adds risk without adding meaning. */
export const recordToolEvent = recordAzulToolEvent;

/** Wrap a tool's execute so the call is timed and recorded without every
 *  agent re-implementing the try/finally. Recording NEVER changes what the
 *  tool returns and never throws into the tool: a telemetry bug must not be
 *  able to break a patient's call. */
export function recordingExecute<A, R>(
  ctx: { callId?: string; callSid?: string; callLogId?: string; agentSlug: string },
  tool: string,
  fn: (args: A) => Promise<R> | R,
): (args: A) => Promise<R> {
  return async (args: A): Promise<R> => {
    const started = Date.now();
    let result: R;
    try {
      result = await fn(args);
    } catch (err) {
      try {
        recordToolEvent(
          ctx.callId ?? ctx.callSid ?? '',
          tool,
          (args ?? {}) as Record<string, unknown>,
          JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          Date.now() - started,
          { callSid: ctx.callSid, callLogId: ctx.callLogId, agentSlug: ctx.agentSlug },
        );
      } catch { /* telemetry must never mask the real error */ }
      /**
       * A TOOL THAT THREW IS STILL A TOOL THAT RAN, and its event is the one a
       * reader most wants (Codex P2, #320). This path records the failure and
       * rethrows, so without a flush here the error event depended on teardown
       * or the 2h reaper — exactly the durability gap this change closes,
       * surviving on the branch that matters most.
       */
      void flushAfterRecording(ctx.callId ?? ctx.callSid ?? '');
      throw err;
    }
    try {
      recordToolEvent(
        ctx.callId ?? ctx.callSid ?? '',
        tool,
        (args ?? {}) as Record<string, unknown>,
        typeof result === 'string' ? result : JSON.stringify(result ?? {}),
        Date.now() - started,
        { callSid: ctx.callSid, callLogId: ctx.callLogId, agentSlug: ctx.agentSlug },
      );
    } catch (e) {
      console.error(`[TOOL-TIMELINE] record failed for ${tool}:`, e);
    }
    /**
     * PERSIST HERE, so that RECORDING AND PERSISTING ARE ONE ACT.
     *
     * They were two, and the split was invisible: `realtimeAdapter` flushed
     * after every tool, so the four queue lanes were durable within seconds,
     * while pcp, no-ivr and answering-service wire `recordingExecute`
     * THEMSELVES and never flushed at all. Their only route to the database
     * was the 2h reaper — and `timelines` is an in-memory Map, so every deploy
     * or restart inside that window destroyed the record outright.
     *
     * Measured 2026-09-16: `tool_call_count` NULL on 90.9% of substantive PCP
     * calls against 16-26% on the adapter-built lanes, and PCP itself read
     * 36.8% / 31.7% on the two preceding days — the swing is how many times
     * the process restarted, which is not a property anybody should be
     * measuring the fleet through.
     *
     * Putting it here rather than at each call site is the point: an agent
     * cannot wire recording and forget persistence, because there is no longer
     * a way to have one without the other. Fire-and-forget and swallowing,
     * exactly as the adapter's copy is — telemetry must never delay or break a
     * patient's call.
     */
    void flushAfterRecording(ctx.callId ?? ctx.callSid ?? '');
    return result;
  };
}

/** The flush `recordingExecute` fires. Never throws into the tool. */
async function flushAfterRecording(key: string): Promise<void> {
  if (!key) return;
  try {
    await flushAzulTimeline(key);
  } catch (e) {
    console.warn('[TOOL-TIMELINE] flush after record failed (call unaffected):', e);
  }
}

/**
 * Record a director intervention so it survives the call.
 *
 * Until now the director only console.warn'd, which meant the single question
 * that matters on the morning it went live — "is it actually ruling on turns?"
 * — could only be answered by scrolling a deploy log. Now every intervention
 * lands on the call row next to the tool timeline.
 *
 * Same contract as the tool recorder: never throws, never blocks, and cannot
 * change what the director did. This runs AFTER the action has been applied to
 * the session, so a telemetry failure costs a record, not an intervention.
 */
export function recordDirectorAction(
  callId: string,
  agentSlug: string,
  action: Pick<DirectorAction, 'enforcement' | 'code' | 'topic'>,
): void {
  try {
    if (!callId) return;
    // A call whose director fired before its first tool call has no entry yet,
    // and a director-only call never gets one from the tool path at all — so
    // resolve the ids here or the flush has nothing to write against.
    const meta = callMetadataForDB.get(callId);
    const entry = entryFor(callId, {
      callSid: meta?.twilioCallSid,
      callLogId: meta?.dbCallLogId,
      agentSlug: agentSlug || meta?.agentSlug,
    });
    (entry.directorActions ??= []).push({
      at: new Date().toISOString(),
      enforcement: action.enforcement,
      code: action.code,
      topic: action.topic,
    });
  } catch (e) {
    console.error('[DIRECTOR] timeline record failed:', e);
  }
}

/** Live view of director interventions (active calls + tests). */
export function getDirectorActions(callIdOrSid: string): DirectorTimelineAction[] {
  const direct = timelines.get(callIdOrSid);
  if (direct) return direct.directorActions ?? [];
  for (const entry of timelines.values()) {
    if (entry.callSid === callIdOrSid || entry.callLogId === callIdOrSid) {
      return entry.directorActions ?? [];
    }
  }
  return [];
}

/** Live view for the SD Pilot dashboard (active calls). */
export function getAzulTimeline(callIdOrSid: string): AzulToolEvent[] | null {
  const direct = timelines.get(callIdOrSid);
  if (direct) return direct.events;
  for (const entry of timelines.values()) {
    if (entry.callSid === callIdOrSid || entry.callLogId === callIdOrSid) return entry.events;
  }
  return null;
}

/** Derive the call's purpose + headline result from its timeline. */
export function classifyAzulCall(events: AzulToolEvent[]): { purpose: string; result: string } {
  const intake = events.find((e) => e.tool === 'sage_new_patient_intake');
  const booked = events.find((e) => e.tool === 'sage_book' && e.outcome.booking_status === 'confirmed');
  if (intake) {
    const registered = intake.outcome.status === 'created';
    const suffix = booked ? ' + booked' : registered ? ' (booking pending eligibility window)' : '';
    return {
      purpose: 'New patient registration',
      result: registered ? `Registered${suffix}` : `Registration ${String(intake.outcome.status ?? 'attempted').replace(/_/g, ' ')}`,
    };
  }
  if (booked) return { purpose: 'Schedule appointment', result: `Booked (${booked.args.eventName ?? 'appointment'})` };
  const bookTried = events.find((e) => e.tool === 'sage_book');
  if (bookTried) return { purpose: 'Schedule appointment', result: `Booking ${bookTried.outcome.booking_status ?? 'attempted'}` };
  const cancelled = events.find((e) => e.tool === 'cancel_appointment' && e.outcome.cancelled !== false && !e.outcome.error);
  if (cancelled) return { purpose: 'Cancel appointment', result: 'Cancelled' };
  const handoff = events.find((e) => e.tool === 'sage_handoff');
  if (handoff) {
    const reason = String(handoff.args.handoffReason ?? 'handoff').replace(/_/g, ' ');
    return { purpose: `Handoff — ${reason}`, result: handoff.outcome.transferNumber ? 'Transferred' : 'Callback created' };
  }
  const searched = events.find((e) => e.tool === 'sage_availability' || e.tool === 'sage_decision');
  if (searched) return { purpose: 'Schedule appointment', result: 'No booking completed' };
  const appts = events.find((e) => e.tool === 'get_patient_appointments');
  if (appts) return { purpose: 'Appointment question', result: 'Answered' };
  const info = events.find((e) => ['lookup_location', 'list_locations', 'lookup_provider', 'get_provider_locations'].includes(e.tool));
  if (info) return { purpose: 'General information', result: 'Answered' };
  return { purpose: 'Unclassified', result: events.length ? `${events.length} tool call(s)` : 'No tools used' };
}

/** Purpose + result for the ticket-filing agents (answering-service, no-ivr).
 *
 *  The distinction this exists to draw is D11's: an agent that TOLD the caller
 *  it would file something and then did not. "Promised, not filed" is a
 *  different failure from "nothing to file", and the old azul classifier
 *  called both of them "Unclassified". */
export function classifyFleetCall(events: AzulToolEvent[]): { purpose: string; result: string } {
  const ticket = [...events].reverse().find((e) => e.tool === 'create_ticket');
  const filed = events.find(
    (e) => e.tool === 'create_ticket' && ((e.outcome.success === true && e.outcome.ticketCreated !== false) || e.outcome.ticket_number || e.outcome.ticketNumber),
  );
  const escalated = events.find((e) => e.tool === 'escalate_to_human' && !e.outcome.error);
  if (filed) {
    const num = filed.outcome.ticket_number ?? filed.outcome.ticketNumber;
    return { purpose: 'Patient request', result: `Ticket filed${num ? ` (${num})` : ''}` };
  }
  if (answeredWithoutTicket({ events })) {
    return { purpose: 'Answered question', result: 'Answered, no ticket needed' };
  }
  if (ticket) {
    // Attempted and failed — the args/outcome say why (validationError,
    // missingFields), which is exactly what a callback-with-no-ticket needs.
    const why = ticket.outcome.validationError
      ? `validation: ${Array.isArray(ticket.outcome.missingFields) ? (ticket.outcome.missingFields as string[]).join(', ') : 'missing fields'}`
      : String(ticket.outcome.error ?? 'unknown error');
    return { purpose: 'Patient request', result: `Ticket FAILED — ${why}` };
  }
  if (escalated) return { purpose: 'Escalation', result: 'Escalated to a human' };
  const classified = events.find((e) => e.tool === 'classify_request');
  if (classified) {
    // Got as far as working out WHERE the request belongs, then stopped.
    return { purpose: 'Patient request', result: 'Classified but NO ticket created' };
  }
  const looked = events.find((e) => e.tool === 'lookup_schedule' || e.tool === 'check_open_tickets');
  if (looked) return { purpose: 'Appointment/ticket question', result: 'Answered from lookup, no ticket' };
  const terminated = events.find((e) => e.tool === 'terminate_call');
  if (terminated) return { purpose: 'Ghost/robot/spam', result: `Terminated (${terminated.args.reason ?? 'unspecified'})` };
  return { purpose: 'Unclassified', result: events.length ? `${events.length} tool call(s)` : 'No tools used' };
}

/** Agent-appropriate classifier. */
function classifyForAgent(agentSlug: string | undefined, events: AzulToolEvent[]) {
  return agentSlug && agentSlug !== 'azul-scheduling'
    ? classifyFleetCall(events)
    : classifyAzulCall(events);
}

/** Persist the finished timeline on the call log and free the memory.
 *  Accepts the OpenAI callId, the Twilio callSid, or the callLogId. */
export async function flushAzulTimeline(callIdOrSid: string): Promise<void> {
  /**
   * SERIALIZED PER ENTRY. See `flushChain`. Queueing behind the entry's own
   * tail is what makes "last write wins" true again; the snapshot discipline
   * inside `writeTimeline` is the belt to this braces, and both are needed —
   * serializing alone still lets a write mark a count it did not persist if a
   * later tool lands mid-await.
   */
  const entryForChain = findEntry(callIdOrSid);
  if (!entryForChain) return;
  const run = () => writeTimeline(callIdOrSid);
  entryForChain.flushChain = (entryForChain.flushChain ?? Promise.resolve()).then(run, run);
  return entryForChain.flushChain;
}

/** Resolve an entry by call id, call sid or call log id. */
function findEntry(callIdOrSid: string) {
  const direct = timelines.get(callIdOrSid);
  if (direct) return direct;
  for (const v of timelines.values()) {
    if (v.callSid === callIdOrSid || v.callLogId === callIdOrSid) return v;
  }
  return undefined;
}

async function writeTimeline(callIdOrSid: string): Promise<void> {
  let key = callIdOrSid;
  let entry = timelines.get(key);
  if (!entry) {
    for (const [k, v] of timelines.entries()) {
      if (v.callSid === callIdOrSid || v.callLogId === callIdOrSid) {
        key = k;
        entry = v;
        break;
      }
    }
  }
  if (!entry) return;
  if (!entry.callLogId && !entry.callSid) return;
  // NEVER delete the entry here. This used to `timelines.delete(key)` before
  // writing, which made the flush destructive in a way that silently gutted a
  // THIRD of the pilot's QA record (17 of 51 timelines on 2026-07-28).
  //
  // Two flushes race for every azul call: the lifecycle coordinator's
  // 'call-ended' backstop, and the observeCall teardown which first runs the
  // terminal sweep (up to 25s). Whichever lost the race found no entry, so the
  // late recorders — file_location_ticket from the sweep, transfer_to_office
  // from the async transfer callback — created a BRAND-NEW one-event entry,
  // and the second flush overwrote the complete timeline with it.
  //
  // The signature was a call with tool_call_count = 1 and events
  // [file_location_ticket], on a 4-minute call that had really verified
  // identity and run three availability searches. Read at face value it looks
  // exactly like an agent speaking PHI with no tool call behind it, and that
  // is how it was first read. The events were never lost in memory — only the
  // row was. Keeping the entry means late events append and every subsequent
  // flush writes a superset. The 2h reaper below owns deletion.
  const directorCount = entry.directorActions?.length ?? 0;
  if (entry.flushedCount === entry.events.length && (entry.flushedDirectorCount ?? 0) === directorCount) {
    return; // nothing new since last write
  }
  /**
   * THE COUNT THAT GETS MARKED IS THE ONE THAT WAS WRITTEN.
   *
   * `entry.events` is live and the write below is awaited, so reading its
   * length AFTERWARDS marks a count this write did not persist — and the
   * entry then reads as durable at a size the row does not hold (Codex P1,
   * #320). Snapshot here, mark this.
   */
  const eventsSnapshot = entry.events.slice();
  const eventsWritten = eventsSnapshot.length;
  try {
    const { purpose, result } = classifyForAgent(entry.agentSlug, eventsSnapshot);
    // A/B carriage arm (Phase 7): stamped on call metadata at session
    // creation; persisted here so per-arm grade comparison reads one field.
    let abArm: string | undefined;
    try {
      const { callMetadataForDB } = await import('./callMetadataStore');
      abArm = (callMetadataForDB.get(key) as { abArm?: string } | undefined)?.abArm;
    } catch { /* optional */ }
    // Director block. Present only when the director actually intervened, so
    // `tool_timeline->'director' IS NOT NULL` is the "did the reasoning layer
    // do anything on this call?" query, and `maxEnforcement` is the severity
    // to sort a review queue by.
    const director = directorCount
      ? {
          count: directorCount,
          maxEnforcement: ['inject', 'author', 'force_exit'].reduce(
            (worst, level) =>
              entry!.directorActions!.some((a) => a.enforcement === level) ? level : worst,
            'inject',
          ),
          topics: [...new Set(entry.directorActions!.map((a) => a.topic))],
          actions: entry.directorActions,
        }
      : null;
    const payload = {
      // THE SNAPSHOT, not the live array. `entry.events` keeps growing while
      // this write is awaited, so a reference here writes a set of events the
      // marked count does not describe.
      events: eventsSnapshot,
      purpose,
      result,
      toolCallCount: eventsWritten,
      ...(entry.agentSlug ? { agentSlug: entry.agentSlug } : {}),
      ...(abArm ? { abArm } : {}),
      ...(director ? { director } : {}),
    };
    /**
     * A WRITE THAT TOUCHED NO ROW IS NOT A FLUSH, and marking it one is how
     * this timeline goes missing permanently.
     *
     * `callRecord.ts` has described the defect since PR #227 without it ever
     * being fixed: the UPDATE runs `WHERE call_sid = ?`, and if the call's row
     * has not been opened yet it matches NOTHING — but `flushedCount` was set
     * regardless, so the entry read as durable, the 2h reaper skipped it, and
     * the events died in memory. The earlier the flush, the likelier the row is
     * not there yet, which is precisely the direction this module is moving in.
     *
     * `.returning()` is what makes the difference observable; leaving
     * `flushedCount` alone on a zero-row write leaves the entry DIRTY, so the
     * next tool call — or the reaper — writes it again once the row exists.
     */
    let rowsTouched = 0;
    if (entry.callLogId) {
      const touched = await db.update(callLogs)
        .set({ toolTimeline: payload, toolCallCount: eventsWritten })
        .where(eq(callLogs.id, entry.callLogId))
        .returning({ id: callLogs.id });
      rowsTouched = touched.length;
    } else if (entry.callSid) {
      const touched = await db.update(callLogs)
        .set({ toolTimeline: payload, toolCallCount: eventsWritten })
        .where(eq(callLogs.callSid, entry.callSid))
        .returning({ id: callLogs.id });
      rowsTouched = touched.length;
    }
    if (rowsTouched === 0) {
      console.warn(
        `[TOOL-TIMELINE] ${entry.agentSlug ?? 'azul-scheduling'}: write touched NO row yet ` +
          `(${entry.events.length} event(s) still held) — the call row is not open. ` +
          `Left dirty so a later flush retries.`,
      );
      return;
    }
    // Never `entry.events.length` — see eventsWritten above.
    entry.flushedCount = Math.max(entry.flushedCount ?? 0, eventsWritten);
    entry.flushedDirectorCount = Math.max(entry.flushedDirectorCount ?? 0, directorCount);
    console.info(
      `[TOOL-TIMELINE] ${entry.agentSlug ?? 'azul-scheduling'}: flushed ${entry.events.length} tool event(s) (${purpose} → ${result})` +
        (director ? ` + ${director.count} director action(s), max ${director.maxEnforcement}` : ''),
    );
    // Phase 7: rubric pass with the just-persisted events. Forced because
    // grade-then-flush ordering would otherwise leave a rubric graded with an
    // empty timeline; the gradeCall-side pass is forced too, so whichever
    // runs LAST folds in complete data (deterministic — re-runs are cheap).
    try {
      let rubricCallLogId = entry.callLogId;
      if (!rubricCallLogId && entry.callSid) {
        const row = await db.select({ id: callLogs.id }).from(callLogs).where(eq(callLogs.callSid, entry.callSid)).limit(1);
        rubricCallLogId = row[0]?.id ?? null;
      }
      if (rubricCallLogId) {
        const { callGradingService } = await import('./callGradingService');
        await callGradingService.runAndPersistDeterministicGraders(rubricCallLogId, true);
      }
    } catch (err) {
      console.error('[AZUL-TIMELINE] post-flush rubric pass failed:', err);
    }
  } catch (err) {
    console.error('[AZUL-TIMELINE] Flush failed:', err);
  }
}

/**
 * v223 — A SECOND TICKET IS ON THE CALL'S TIMELINE.
 *
 * `submitSimplifiedTicket` with `secondTicketOnThisCall` files a ticket BESIDE
 * the one the call already holds (the urgent transfer record and the urgent
 * ring-out record, both after-hours) and deliberately never writes it back
 * to `call_logs.ticket_number`, so the caller's request stays the call's
 * ticket for the post-call sync. That filing is not a tool, so until v223 the
 * second number was nowhere on the call row and the Observatory could not
 * show it. This puts one PHI-free event on the timeline:
 * `{ tool: 'second_ticket_filed', args: { reason: <key suffix> },
 *    outcome: { success: true, ticket_number } }`, which the call-log API
 * reads back (server/callTicketNumbers.ts). `reason`, `success` and
 * `ticket_number` are all on the allow-lists above; nothing else is written.
 *
 * IT NEVER OPENS A NEW ENTRY, and that is the safety property. A flush writes
 * an entry's events as the WHOLE timeline, so an entry opened here, keyed on
 * the CallSid while the agent's events sit under another key, would replace
 * the call's real timeline with this one event: the 2026-07-28 gutting (17 of
 * 51 timelines) by a new door. So:
 *
 *   1. the call's EXISTING entry, found by call id, CallSid or row id, gets
 *      the event and is flushed through its own serialised chain;
 *   2. with no entry in this process (a restart since the call's tools ran),
 *      the event is APPENDED to the row in SQL, and only where the row does
 *      not already hold it — the row's other events are never rewritten.
 *
 * Never throws: it answers what it did, and the filing it reports on has
 * already succeeded whatever happens here.
 */
export const SECOND_TICKET_TOOL = 'second_ticket_filed';

export type SecondTicketRecord = 'appended' | 'appended_to_row' | 'already_there' | 'no_row' | 'failed';

/** The key of the call's existing entry, by call id, CallSid or row id. */
function existingKeyFor(callIdOrSid: string): string | undefined {
  if (timelines.has(callIdOrSid)) return callIdOrSid;
  for (const [k, v] of timelines.entries()) {
    if (v.callSid === callIdOrSid || v.callLogId === callIdOrSid) return k;
  }
  return undefined;
}

/**
 * How long to keep trying when the call's row is not there yet (Codex P2 on
 * #473). The caller fires this and forgets it, so a `no_row` answered once
 * would leave a ticket that exists off the call log for good. The row is opened
 * at call setup and written again at teardown; about two minutes covers a
 * setup write that has not landed. Each try is guarded so it appends once.
 */
export const SECOND_TICKET_RETRY_MS = [1_000, 3_000, 10_000, 30_000, 90_000];

export async function recordSecondTicketOnTheCall(
  input: {
    callSid: string;
    ticketNumber: string;
    /** Which second ticket: the filing's idempotency-key suffix ('urgent-transfer', 'urgent-ringout'). */
    kind: string;
  },
  opts: { retryDelaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<SecondTicketRecord> {
  const delays = opts.retryDelaysMs ?? SECOND_TICKET_RETRY_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let result = await recordSecondTicketOnce(input);
  for (const ms of delays) {
    if (result !== 'no_row') break;
    await sleep(ms);
    result = await recordSecondTicketOnce(input);
  }
  if (result === 'no_row') {
    console.warn(`[TOOL-TIMELINE] second ticket ${input.ticketNumber} not on the call log: not written to the row for ${input.callSid} after ${delays.length + 1} tries (the ticket stands; an in-memory event is left for the reaper)`);
  }
  return result;
}

async function recordSecondTicketOnce(input: {
  callSid: string;
  ticketNumber: string;
  kind: string;
}): Promise<SecondTicketRecord> {
  try {
    const { callSid, ticketNumber, kind } = input;
    if (!callSid || !ticketNumber) return 'failed';
    const resultJson = JSON.stringify({ success: true, ticket_number: ticketNumber });
    const key = existingKeyFor(callSid);
    if (key) {
      const entry = timelines.get(key)!;
      // Is the event on the row, not only in memory? A flush that touched no
      // row, or hit a database error, leaves flushedCount where it was, so the
      // event sits past it. Answering `appended` then would skip the retry and
      // leave the ticket off the call log until the 2h reaper, or for good on
      // a restart (Codex P2 on #473). So the answer is read from flushedCount,
      // and an event already held but not yet written is flushed again rather
      // than recorded twice.
      const onTheRow = (index: number) => (entry.flushedCount ?? 0) > index;
      let index = entry.events.findIndex(
        (e) => e.tool === SECOND_TICKET_TOOL && e.outcome.ticket_number === ticketNumber,
      );
      if (index >= 0 && onTheRow(index)) return 'already_there';
      if (index < 0) {
        // No agentSlug: the entry's own slug picks its classifier and must not move.
        recordToolEvent(key, SECOND_TICKET_TOOL, { reason: kind }, resultJson, 0, { callSid });
        index = entry.events.length - 1;
      }
      await flushAzulTimeline(key);
      return onTheRow(index) ? 'appended' : 'no_row';
    }
    const event: AzulToolEvent = {
      at: new Date().toISOString(),
      tool: SECOND_TICKET_TOOL,
      args: redactArgs(SECOND_TICKET_TOOL, { reason: kind }),
      outcome: summarizeResult(SECOND_TICKET_TOOL, resultJson),
      ms: 0,
    };
    const already = JSON.stringify([{ tool: SECOND_TICKET_TOOL, outcome: { ticket_number: ticketNumber } }]);
    const touched = await db
      .update(callLogs)
      .set({
        toolTimeline: sql`jsonb_set(COALESCE(${callLogs.toolTimeline}, '{}'::jsonb), '{events}', COALESCE(${callLogs.toolTimeline} -> 'events', '[]'::jsonb) || ${JSON.stringify([event])}::jsonb)`,
        toolCallCount: sql`COALESCE(${callLogs.toolCallCount}, 0) + 1`,
      })
      .where(
        and(
          eq(callLogs.callSid, callSid),
          sql`NOT (COALESCE(${callLogs.toolTimeline} -> 'events', '[]'::jsonb) @> ${already}::jsonb)`,
        ),
      )
      .returning({ id: callLogs.id });
    return touched.length > 0 ? 'appended_to_row' : 'no_row';
  } catch (err) {
    console.warn('[TOOL-TIMELINE] second ticket not recorded on the timeline (the ticket stands):', err);
    return 'failed';
  }
}

/** Backstop + reaper. Flushes anything older than 2h that never made it to the
 *  DB, then frees it — the flush itself no longer deletes (see above), so this
 *  is now the ONLY thing that bounds the map. */
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [callId, entry] of timelines.entries()) {
    // Age by when the entry was OPENED, not by its first tool event: an entry
    // holding only director actions has no tool event to date it by, and the
    // old `!first → continue` left it in the map forever.
    if (entry.startedAt >= cutoff) continue;
    if (
      entry.flushedCount === entry.events.length &&
      (entry.flushedDirectorCount ?? 0) === (entry.directorActions?.length ?? 0)
    ) {
      timelines.delete(callId); // already durable — just free it
    } else {
      void flushAzulTimeline(callId).finally(() => timelines.delete(callId));
    }
  }
}, 15 * 60 * 1000).unref?.();
