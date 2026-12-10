/**
 * A SURGERY TICKET NEEDS A SURGEON, ON EVERY PATH (Dec 9 2026 Support Desk run).
 *
 * #562 enforced Wayne's Rule 2 (a Surgery ticket needs a surgeon tie) on the
 * surgery line's own paths only. Four Surgery tickets on Dec 9, all on v303,
 * showed the doors it left open:
 *   - VA-95755, VA-95626 (optical): the redirect carried the model's
 *     `provider`, the next-visit OPTOMETRIST, and the app took it as the surgeon.
 *   - VA-95724 (surgery line): the caller named an optometrist, and any
 *     provider that resolved was accepted.
 *   - VA-95838 (PCP patient path): no surgeon at all, and the refusal was
 *     retried with `routingAskExhausted`, the unassigned exit #562 removed
 *     everywhere else.
 *
 * This module is the one check, run at the shared filing point
 * (createTicketDurable) and on the PCP patient path, which posts directly.
 *
 *   1. A department-2 ticket whose provider the ticketing app types OD or
 *      Optometry carries no surgeon: the provider fields come off, so the app
 *      derives the held surgeon itself or refuses for one.
 *   2. A department-2 ticket that has spent the ask (`routingAskExhausted`)
 *      and has no surgeon is not Surgery: it refiles as an appointment request
 *      (noSurgeonConsult.ts; Spanish then moves to OCS at the filing point).
 *   3. A line that cannot ask for a surgeon (everything but the surgery line)
 *      refiles the same way when the app refuses for one.
 * Urgent filings never reach department 2 and are left alone.
 */
import type { CreateTicketParams } from '../../server/services/ticketingApiClient';
import { NO_SURGEON_FILING, noSurgeonNeedIsScheduling, refileWithoutSurgeon } from './noSurgeonConsult';

export const SURGERY_DEPARTMENT_ID = 2;

/** The ticketing app's `providers.specialty` values that are not surgeons. */
const OPTOMETRY_SPECIALTIES = new Set(['od', 'optometry', 'optometrist', 'o.d.']);
/** The values that are (DO is typed MD in the schedule; Brett Tompkins, DO). */
const SURGEON_SPECIALTIES = new Set(['md', 'ophthalmology', 'ophthalmologist', 'do', 'retina', 'm.d.']);

export function isOptometrySpecialty(specialty: string | null | undefined): boolean {
  return OPTOMETRY_SPECIALTIES.has((specialty ?? '').trim().toLowerCase());
}

export function isSurgeonSpecialty(specialty: string | null | undefined): boolean {
  return SURGEON_SPECIALTIES.has((specialty ?? '').trim().toLowerCase());
}

/** "Nayiri Abnous, OD", "Dr. X O.D.", "X (Optometrist)": the name says so. */
export function nameSaysOptometrist(name: string | null | undefined): boolean {
  const n = (name ?? '').trim();
  return /(?:,|\s)\s*o\.?\s?d\.?\s*\)?$/i.test(n) || /\boptometr/i.test(n);
}

/** What the ticketing app's /lookup answers about one provider name. */
export type ProviderSpecialtyLookup = (
  providerName: string,
) => Promise<{ providerId?: number | null; specialty?: string | null; unavailable?: boolean }>;

export const defaultSpecialtyLookup: ProviderSpecialtyLookup = async (providerName) => {
  const { ticketingApiClient, lookupWasUnavailable } = await import('../../server/services/ticketingApiClient');
  const res = await ticketingApiClient.lookupProviderAndLocation({ providerName });
  return {
    providerId: res.providerId ?? res.provider?.id ?? null,
    specialty: res.provider?.specialty ?? null,
    unavailable: lookupWasUnavailable(res),
  };
};

export type SurgeonTieOutcome = 'not_surgery' | 'urgent' | 'kept' | 'optometrist_removed' | 'no_surgeon_refiled';

function isUrgentFiling(p: CreateTicketParams): boolean {
  return p.priority === 'urgent' || p.requestTypeId === 34;
}

/** Does the payload's provider belong to an optometrist? Fails open on an outage. */
async function providerIsOptometrist(p: CreateTicketParams, lookup: ProviderSpecialtyLookup): Promise<boolean> {
  const name = p.lastProviderSeen?.trim();
  if (nameSaysOptometrist(name)) return true;
  if (!name) return false;
  try {
    const found = await lookup(name);
    if (found.unavailable) return false;
    if (p.providerId && found.providerId && found.providerId !== p.providerId) return false;
    return isOptometrySpecialty(found.specialty);
  } catch {
    return false;
  }
}

/**
 * The payload as it should be sent. Steps 1 and 2 above; step 3 is
 * `refileAfterSurgeonRefusal`, because only the app's answer can say it.
 */
export async function guardSurgeonTie(
  params: CreateTicketParams,
  options: { lookup?: ProviderSpecialtyLookup; requestText?: string } = {},
): Promise<{ params: CreateTicketParams; outcome: SurgeonTieOutcome }> {
  if (params.departmentId !== SURGERY_DEPARTMENT_ID) return { params, outcome: 'not_surgery' };
  if (isUrgentFiling(params)) return { params, outcome: 'urgent' };
  let p = params;
  let outcome: SurgeonTieOutcome = 'kept';
  // Only a provider id assigns the ticket; a bare name is not looked up (it
  // would spend a /lookup on every unresolved surgeon, inside the tool's budget).
  if (p.providerId && (await providerIsOptometrist(p, options.lookup ?? defaultSpecialtyLookup))) {
    const { providerId: _id, lastProviderSeen: _name, ...rest } = p;
    p = rest as CreateTicketParams;
    outcome = 'optometrist_removed';
    console.warn('[surgeon tie] department 2 provider is an optometrist - removed; the app derives the surgeon or refuses');
  }
  // v313: only a scheduling need refiles (noSurgeonNeedIsScheduling); any
  // other no-surgeon need stays Surgery with the unassigned exit.
  if (!p.providerId && p.routingAskExhausted && noSurgeonNeedIsScheduling(options.requestText ?? p.description, p.requestReasonId)) {
    console.warn(
      `[surgeon tie] no surgeon after the ask - filing to the ${NO_SURGEON_FILING.departmentName} as an appointment request`,
    );
    return { params: refileWithoutSurgeon(withoutSurgeryRedirectNote(p), options.requestText ?? p.description, { takenOn: lineOf(p) }), outcome: 'no_surgeon_refiled' };
  }
  return { params: p, outcome };
}

/** The redirect's own line ("Surgery request — taken on another line...") is wrong once it is not Surgery. */
const SURGERY_REDIRECT_NOTE = /^Surgery request — taken on another line and routed here\.\n?/m;
function withoutSurgeryRedirectNote(p: CreateTicketParams): CreateTicketParams {
  return SURGERY_REDIRECT_NOTE.test(p.description) ? { ...p, description: p.description.replace(SURGERY_REDIRECT_NOTE, '') } : p;
}

function lineOf(p: CreateTicketParams): string {
  return p.callData?.agentUsed ?? 'unknown';
}

/**
 * Step 3. The app refused a department-2 ticket for its surgeon, and the line
 * that filed it has no way to ask for one (only the surgery line does, and it
 * refiles on its own after the ask). Returns the appointment-request payload,
 * or null when this refusal is not that.
 */
export function refileAfterSurgeonRefusal(
  params: CreateTicketParams,
  refusedField: string | undefined,
  requestText?: string,
  /** Routing fields that mean the same here (the PCP path sends no surgeon, so an office refusal is one too). */
  alsoFor: readonly string[] = [],
): CreateTicketParams | null {
  if (params.departmentId !== SURGERY_DEPARTMENT_ID || isUrgentFiling(params)) return null;
  if (refusedField !== 'surgeon' && !alsoFor.includes(refusedField ?? '')) return null;
  if (lineOf(params) === 'surgery') return null;
  console.warn(`[surgeon tie] the app refused a ${lineOf(params)}-line Surgery ticket for its surgeon - refiling as an appointment request`);
  return refileWithoutSurgeon(withoutSurgeryRedirectNote(params), requestText ?? params.description, { takenOn: lineOf(params) });
}
