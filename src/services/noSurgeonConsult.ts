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
import { callLanguageFor } from './callLanguage';

/** HVA Hub, appointment request: the same pair #556 settled for reasons 146-149 and 152. */
export const NO_SURGEON_FILING = { departmentId: 9, departmentName: 'HVA Hub', requestTypeId: 32 } as const;

/**
 * THE LANGUAGE RULE WINS (routing table R-028 and R-038; voice-table-contract.md
 * section 2.3 and 4.2: "Spanish calls are not a don't-file path ... appointment,
 * reschedule and consult requests file to OCS Hub"). A Spanish-speaking caller
 * with no surgeon gets the same appointment request, filed to the OCS Hub as
 * type 57, which the table sends with no reason (`taxonomy: ocs_hub: { requestTypeId: 57 }`).
 * Decided 2026-12-08: this defers to the language rule rather than keeping the
 * HVA Hub for Spanish, because the table is the contract Remix is moving onto.
 */
export const NO_SURGEON_FILING_SPANISH = { departmentId: 15, departmentName: 'OCS Hub', requestTypeId: 57 } as const;

/** The language tag the call was switched to (callLanguageFor), or words that are plainly Spanish. */
const SPANISH_WORDS = /\b(?:necesito|quiero|quisiera|cita|cirug[ií]a|cataratas?|para|mi|una?|el|la|los|las|que|con|por|favor|doctor|doctora|ojo|ojos|gracias|tengo|hacer|saber|fecha|llamar|llamada|n[uú]mero|hola)\b/g;
export function isSpanishCall(language: string | undefined, text: string): boolean {
  if (language && /^(?:es\b|spanish|espa)/i.test(language.trim())) return true;
  if (language && language.trim()) return false;
  const hits = (text.normalize('NFC').toLowerCase().match(SPANISH_WORDS) ?? []).length;
  const words = text.trim().split(/\s+/).length;
  return hits >= 3 && hits / Math.max(words, 1) >= 0.25;
}

export function noSurgeonDestination(language: 'es' | 'en') {
  return language === 'es' ? NO_SURGEON_FILING_SPANISH : NO_SURGEON_FILING;
}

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

/** Patient-facing safe: the description is an SMS body on the other side. */
export const NO_SURGEON_DESCRIPTION_NOTE =
  'Consult request - taken on the surgery line and routed here to book a consult.';

/** Staff-only, on callData.transcript. Never the description. */
export const NO_SURGEON_STAFF_NOTE =
  'SURGERY LINE, NO SURGEON: no cataract-consult surgeon or past-surgery surgeon could be established for this caller ' +
  '(Wayne, Dec 7: a Surgery ticket needs a surgeon tie). Filed as an appointment request (HVA Hub, or OCS Hub for a Spanish call), not to Surgery. ' +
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
function languageOfCall(params: { callSid?: string; callData?: { callSid?: string } }): string | undefined {
  const sid = params.callSid ?? params.callData?.callSid;
  return sid ? callLanguageFor(sid) : undefined;
}

export function refileWithoutSurgeon<T extends RefileParams>(
  params: T,
  text: string,
  options: { noteInDescription?: boolean; language?: string } = {},
): T {
  const { providerId: _p, lastProviderSeen: _l, routingAskExhausted: _r, ...rest } = params;
  // An explicit language tag decides; with none, the words themselves (the teardown
  // filers have only the transcript's text).
  const spanish = isSpanishCall(options.language ?? languageOfCall(params), text);
  const existing = params.callData?.transcript?.trim();
  const base = {
    ...rest,
    description: options.noteInDescription ? `${NO_SURGEON_DESCRIPTION_NOTE}\n\n${params.description}` : params.description,
    callData: { ...params.callData, transcript: existing ? `${existing}\n${NO_SURGEON_STAFF_NOTE}` : NO_SURGEON_STAFF_NOTE },
  };
  if (spanish) {
    // Table: type 57, no reason.
    const { requestReasonId: _r2, ...noReason } = base as typeof base & { requestReasonId?: number };
    return { ...noReason, departmentId: NO_SURGEON_FILING_SPANISH.departmentId, requestTypeId: NO_SURGEON_FILING_SPANISH.requestTypeId } as unknown as T;
  }
  const reason = noSurgeonReason(text);
  return {
    ...base,
    departmentId: NO_SURGEON_FILING.departmentId,
    requestTypeId: NO_SURGEON_FILING.requestTypeId,
    requestReasonId: reason.requestReasonId,
  } as unknown as T;
}
