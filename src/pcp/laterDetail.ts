import type { CreateTicketParams } from '../../server/services/ticketingApiClient';

/**
 * A DETAIL THE CALLER GIVES AFTER A PCP-LINE PATIENT TICKET IS FILED (v319).
 *
 * The PCP line's patient door files through create-ticket. Since the
 * one-call-one-ticket latch (2026-10-01) every later `create_pcp_task` on that
 * patient was answered "ALREADY FILED ... anything the caller added is on the
 * call recording" and POSTed nothing, so a corrected callback number, a second
 * ask or a late-arrival note never reached the ticket, while the model told the
 * caller it had been added. The queue lanes stopped dropping these on
 * 2026-10-28 (`forwardRepeatFiling`, ticketing-app #414): a POST under the
 * ticket's own idempotency key is a replay, and the app adds what differs to
 * the ticket as a Contact History entry (`detailsAdded`). The patient door
 * already keys its POST on the call (`<sid>-pcp-patient[-pN]`), so it can do
 * the same.
 *
 * Measured 2026-11-27..12-10: 34 PCP calls ran a later `create_pcp_task` that
 * was answered already-filed with a new narrative, 27 of the 31 whose first
 * door can be read were this door; 9 of the 21 the Daybook scored were short a
 * detail the caller gave after filing (VA-96318, VA-96502, VA-96543, VA-96609
 * on 2026-12-10).
 *
 * What it never does: open a second ticket (same key, same department, type
 * and reason as the filing), re-send what already filed, or send more than
 * `MAX_LATER_DETAILS` additions for one filing.
 */
export const MAX_LATER_DETAILS = 3;

/** What a patient-door filing keeps so a later detail can be sent on. */
export type FiledPatientTicket = {
  payload: CreateTicketParams;
  /** The narrative and callback each sent POST carried, normalised. */
  sent: string[];
  /**
   * Reserved by a send still in flight, so a concurrent call neither repeats it
   * nor passes the cap (Codex P2 on #585). Released when the send settles.
   */
  pending?: string[];
};

function norm(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function digits(phone: string | undefined): string {
  return String(phone ?? '').replace(/\D/g, '').slice(-10);
}

/** The signature of one POST: what the caller said and where to call back. */
export function laterDetailSignature(narrative: string, callback: string | undefined): string {
  return `${norm(narrative)}|${digits(callback)}`;
}

export type LaterDetailPlan =
  | { send: false; why: 'nothing_new' | 'cap_reached' }
  | { send: true; params: CreateTicketParams; signature: string };

/**
 * The addition to send, or why nothing is sent. `description` says plainly
 * that this came later on the same call; a callback that differs from the one
 * filed is named on its own line so staff do not have to find it in prose.
 */
export function planLaterDetail(
  filed: FiledPatientTicket,
  narrative: string,
  callback: string | undefined,
  sanitize: (text: string) => string = (t) => t,
  /** A number the caller rejected on a read-back is never filed (#577). */
  rejected: (tenDigits: string) => boolean = () => false,
): LaterDetailPlan {
  const signature = laterDetailSignature(narrative, callback ?? filed.payload.patientPhone);
  // Nothing new means the same as the LATEST send (or one in flight), not any
  // earlier one: a callback changed A, B, then back to A must reach the
  // ticket as the last word (Codex P2 on #585). The cap bounds repeats.
  const pending = filed.pending ?? [];
  if (filed.sent[filed.sent.length - 1] === signature || pending.includes(signature)) {
    return { send: false, why: 'nothing_new' };
  }
  if (filed.sent.length + pending.length > MAX_LATER_DETAILS) return { send: false, why: 'cap_reached' };
  const newCallback = digits(callback);
  // Changed against the callback the ticket last heard, not only the filing's.
  const lastCallback = filed.sent[filed.sent.length - 1]?.split('|').pop() || digits(filed.payload.patientPhone);
  // The number this addition carries is the caller's current one whenever it is
  // usable, so a narrative-only addition after a correction never sends the
  // superseded number (Codex P2 on #585); the line names it only when it changed.
  const usable = newCallback.length === 10 && !rejected(newCallback);
  const callbackChanged = usable && newCallback !== lastCallback;
  const description = sanitize(
    [
      'Added on the same call after this ticket was filed.',
      callbackChanged ? `Callback number given after filing: ${newCallback}` : null,
      '',
      narrative.trim(),
    ].filter((l) => l !== null).join('\n'),
  );
  return {
    send: true,
    signature,
    params: {
      ...filed.payload,
      ...(usable ? { patientPhone: newCallback } : {}),
      description,
    },
  };
}
