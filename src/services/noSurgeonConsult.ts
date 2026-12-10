/**
 * A SURGERY TICKET NEEDS A SURGEON. NO SURGEON, NO SURGERY TICKET.
 *
 * Wayne, 2026-12-07 (relayed by Support Desk):
 *
 *   Rule 1 - if the call does not give enough to complete the ticket, do not
 *            file it. Ask every question the request needs.
 *   Rule 2 - a Surgery ticket needs a surgeon tie: the consult surgeon, or the
 *            surgeon from a past surgery. With none it is not Surgery. File by
 *            the other need (a consult booking, HVA Hub type 32), or not at all.
 *
 * WHAT WENT WRONG (8 real calls replayed, 2026-12-08): the ticketing app's
 * routing gate refuses a department-2 ticket with no surgeon. Three Remix
 * paths turned that refusal into a ticket anyway:
 *   1. file_surgery_ticket's second attempt sent `routingAskExhausted`, so the
 *      app took the request UNASSIGNED into Surgery with an advisory
 *      ("no surgeon name could be established on this call"). 5 of the 8.
 *   2. The teardown sweep and the setup-failure floor sent the same flag up
 *      front, because nobody is left to ask. 1 of the 8 (a dropped call).
 *   3. The outbox replay of a held filing did the same on a surgeon refusal.
 * And a fourth that never reached the gate: the provider ladder's last rung
 * attached any clinician the patient saw, an optometrist included, so the app
 * accepted a Surgery ticket assigned to an OD. 2 of the 8.
 *
 * This module is the one place that says where such a request goes instead.
 */
import { SCHEDULING, SPECIALIST_CUES, fold } from '../tools/queueRouting';

/** HVA Hub, appointment request: the same pair #556 settled for reasons 146-149 and 152. */
export const NO_SURGEON_FILING = { departmentId: 9, departmentName: 'HVA Hub', requestTypeId: 32 } as const;

/** Reasons a no-surgeon request may carry. 150 (availability inquiry) is not one: this asks for a visit. */
const REASONS_THAT_ACT_ON_A_HELD_VISIT = new Set([147, 148, 149, 151]);

export interface NoSurgeonPair {
  requestReasonId: number;
  requestReason: string;
}

/**
 * The HVA reason the request earns: a visit the caller already holds keeps its
 * own reason (reschedule 147, cancel 148, confirm 149, same-day 151); a
 * specialist referral or cataract consult wording is 152, everything else is a new appointment request, 146.
 */
export function noSurgeonReason(text: string): NoSurgeonPair {
  const t = fold(text);
  for (const row of SCHEDULING) {
    if (REASONS_THAT_ACT_ON_A_HELD_VISIT.has(row.reasonId) && row.cues.some((c) => t.includes(fold(c)))) {
      return { requestReasonId: row.reasonId, requestReason: row.reason };
    }
  }
  if (SPECIALIST_CUES.some((c) => t.includes(fold(c)))) {
    return { requestReasonId: 152, requestReason: 'Specialist Referral Appointment' };
  }
  return { requestReasonId: 146, requestReason: 'New Appointment Request' };
}

/**
 * v313 (Wayne, 2026-12-10): ONLY A SCHEDULING NEED REFILES. A surgery-line
 * call with no surgeon that is about a visit (a consult, an appointment, a
 * booking, a reschedule or cancel) still files as an appointment request. One
 * that is not — a payment or deposit, a post-op question, a status check —
 * stays on the line's own Surgery ticket with the app's unassigned exit, so
 * the routing table, not this code, decides where it lands. Before this every
 * no-surgeon call was refiled to the HVA Hub (VA-95684 and 7 more on Dec 9).
 */
/** Surgery reasons that are not a visit: pre-op drops and forms, arrival and transport, deposit or balance, status, post-op. */
const NOT_SCHEDULING_REASON_IDS: ReadonlySet<number> = new Set([46, 51, 529, 530, 532, 533, 534]);
const NOT_SCHEDULING_WORDS =
  /\b(?:pay(?:ment|ing)?|paid|bill(?:ing)?|balance|deposit|invoice|refund|charge|cost|price|post[- ]?op\w*|after (?:(?:my|the|her|his) )?(?:surgery|procedure)|drops?|medication|pago|cobro|factura)\b/;
const CHANGES_A_VISIT = /\b(?:reschedul\w*|cancel\w*|new appointment|book\w*|consult(?:ation)?s?|cita|consulta)\b/;

/**
 * True unless the need is plainly not a visit. The default stays Wayne's
 * Dec 7 rule (refile as an appointment request); only a payment, a post-op
 * question or a logistics reason keeps the Surgery ticket.
 */
export function noSurgeonNeedIsScheduling(text: string, reasonId?: number | null): boolean {
  const t = fold(text);
  // The purpose wins over a visit word: "pay my consultation deposit" is a
  // payment (Codex P2 on #577). Only a reschedule or cancel beats it.
  if (/\b(?:reschedul\w*|cancel\w*)\b/.test(t)) return true;
  if (NOT_SCHEDULING_WORDS.test(t)) return false;
  if (CHANGES_A_VISIT.test(t)) return true;
  if (reasonId != null && NOT_SCHEDULING_REASON_IDS.has(reasonId)) return false;
  return true;
}

/** Patient-facing safe: the description is an SMS body on the other side. */
export const NO_SURGEON_DESCRIPTION_NOTE =
  'Consult request - taken on the surgery line and routed here to book a consult.';

/** Staff-only, on callData.transcript. Never the description. */
export const NO_SURGEON_STAFF_NOTE =
  'SURGERY LINE, NO SURGEON: no cataract-consult surgeon or past-surgery surgeon could be established for this caller ' +
  '(Wayne, Dec 7: a Surgery ticket needs a surgeon tie). Filed as an appointment request (HVA Hub; a Spanish call moves to the OCS Hub at the shared filing point), not to Surgery. ' +
  'Book the consult; the surgeon\'s coordinator takes it from there.';

interface RefileParams {
  callSid?: string;
  departmentId: number;
  requestTypeId?: number;
  requestReasonId?: number;
  providerId?: number;
  lastProviderSeen?: string;
  routingAskExhausted?: boolean;
  description: string;
  callData?: { transcript?: string; callSid?: string };
}

/**
 * The same ticket, filed where its need belongs. Drops everything that only a
 * Surgery ticket carries (the surgeon fields and the unassigned exit) and adds
 * the staff note. `text` is what the caller asked for; it picks the reason.
 */
export function refileWithoutSurgeon<T extends RefileParams>(
  params: T,
  text: string,
  options: { noteInDescription?: boolean; takenOn?: string } = {},
): T {
  const { providerId: _p, lastProviderSeen: _l, routingAskExhausted: _r, ...rest } = params;
  const existing = params.callData?.transcript?.trim();
  // Another line's request (Dec 9 2026: optical, PCP) says which line took it.
  const note = options.takenOn && options.takenOn !== 'surgery'
    ? NO_SURGEON_STAFF_NOTE.replace(/^SURGERY LINE/, `${options.takenOn.toUpperCase()} LINE, SENT TO SURGERY`)
    : NO_SURGEON_STAFF_NOTE;
  const base = {
    ...rest,
    description: options.noteInDescription ? `${NO_SURGEON_DESCRIPTION_NOTE}\n\n${params.description}` : params.description,
    callData: { ...params.callData, transcript: existing ? `${existing}\n${note}` : note },
  };
  const reason = noSurgeonReason(text);
  return {
    ...base,
    departmentId: NO_SURGEON_FILING.departmentId,
    requestTypeId: NO_SURGEON_FILING.requestTypeId,
    requestReasonId: reason.requestReasonId,
  } as unknown as T;
}
