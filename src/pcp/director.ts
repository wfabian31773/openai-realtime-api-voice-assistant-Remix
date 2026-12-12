import {
  getPcpCallPurpose,
  type PcpCallPurposeSlug,
  type PcpDisposition,
  type PcpVerificationStatus,
} from './policy';
import { isLunchClosure } from '../utils/timeAware';
import { filingForPatient, hasIdentity, nameKey, samePatient, type PatientIdentity } from './samePatient';

export const PCP_FACILITY_TYPES = [
  'pcp_office', 'referring_provider', 'health_plan', 'ipa_medical_group',
  'hospital_medical_facility', 'pharmacy', 'pharmaceutical_representative',
  'other_healthcare_organization',
] as const;
import type { FiledPatientTicket } from './laterDetail';

export type PcpFacilityType = (typeof PCP_FACILITY_TYPES)[number];

/** One filing on a call: which door it went through, and who it was about. */
export type FiledTicket = {
  door: 'pcp' | 'create_ticket';
  ticketNumber?: string;
  patient: PatientIdentity;
  /** The disposition recorded for this patient, restored when the call comes back to them. */
  disposition?: PcpDisposition;
  /** v319: the patient door's filed payload, so a later detail is sent on (`laterDetail.ts`). */
  patientFiling?: FiledPatientTicket;
};

/**
 * v204: two filing calls this close together are one response's batch, not a
 * second answer from the caller (the records lane's 2 s, measured on
 * 2026-09-28: sibling calls 3–1,178 ms apart, the first genuine re-ask 4.8 s).
 */
export const NO_REQUEST_BATCH_WINDOW_MS = 2_000;

export interface PcpConversationState {
  callerName?: string;
  callerRole?: string;
  callerOrganization?: string;
  callerFacilityType?: PcpFacilityType;
  callbackNumber?: string;
  /**
   * TRUE while `callbackNumber` is only the inbound caller ID, and nobody has
   * said it is a line that answers.
   *
   * Traced 2026-09-24 from a referral coordinator's own complaint. Her office's
   * calls all filed; on one of them a staffer tried the number on the ticket
   * and resolved it "Processed callback but line is unavailable. Closing the
   * ticket as little to no information provided." The number was her ANI — an
   * out-of-state area code on a Southern California referral office, i.e. a trunk
   * identifier and not a desk. Nobody asked her for a number on any of eight
   * calls (`asked_callback` false on all eight), because the seed above makes
   * the field read ANSWERED and the intake then skips it silently.
   *
   * `record_pcp_intake` clears this the moment the caller states a number, so
   * a stated value is never labelled unverified.
   *
   * WHAT THIS DELIBERATELY DOES NOT DO: add a question. v37 measured 18 of 25
   * PCP calls ENDING on a pre-filing question with 10 leaving NO ticket of any
   * provenance, and the teardown sweep did not catch them — so a new pre-filing
   * ask is the one change here that could cost more requests than it saves.
   * Whether to CONFIRM the number, and before or after the ticket, is an open
   * question for the operator; this flag is what makes either answer
   * measurable and is useful on its own, because the staffer who hit an
   * unreachable number was never told it was unverified.
   */
  callbackFromCallerIdOnly?: boolean;
  /**
   * HOW THIS CALLER WANTS THE ANSWER BACK — the operator's fifth field, and
   * the one that makes his fourth redundant.
   *
   * Operator, 2026-09-16, on the two we used to ask separately: "I think four
   * and five are completely redundant too, right? What's the best number to
   * reach you, and then how would you like us to get back to you?"  They are.
   * `pcpAgent.ts` already seeds `callbackNumber` from caller ID on every call,
   * so asking for it spends a turn on something we are holding. The channel is
   * the only part we do not know.
   *
   * And on which channel: "a lot of these people are calling from offices. So
   * that's why I wouldn't use SMS as a way to confirm that the ticket has been
   * logged. I would probably use email. I would try to get the email for
   * everyone that's on there, because if they're professionals, they have to
   * have an email."
   *
   * TWO FIELDS, ONE QUESTION. `callerEmail` is what the question funnels
   * toward, because it is what we want and RULE ZERO 2c says shape the
   * question so the answer arrives in the field's format.
   * `deliveryPreference` catches the caller who answers it with something
   * else — "fax is better", "just call the front desk" — and SATISFIES the
   * same slot, so answering the question a different way is still answering
   * it. Without that, a caller who says "no email, fax us" would be asked for
   * an email again.
   */
  callerEmail?: string;
  deliveryPreference?: string;
  statedRelationship?: string;
  callPurpose?: PcpCallPurposeSlug;
  /**
   * THE MODEL'S OWN READ OF WHETHER THE REQUEST IS ABOUT A SPECIFIC PATIENT.
   * v235. The purpose cannot say it: `service_inquiry` is the catch-all the
   * model reaches for, and of the 36 professional tickets of 2026-11-12/13 the
   * daily review flagged on a purpose whose policy row asks no patient
   * (service_inquiry 22, provider_information 5, pharmaceutical_representative
   * 4, plan_participation 2, unclassified_call 2, disability_accommodation 1),
   * 25 were about one patient: a pharmacy's prescription, an authorization, a
   * pre-op question, a glasses order. Classification is the model's job
   * (standing instruction 3); see `requestConcernsAPatient`.
   */
  requestIsAboutAPatient?: boolean;
  patientFirstName?: string;
  patientLastName?: string;
  patientDob?: string;
  patientMrn?: string;
  verificationStatus: PcpVerificationStatus;
  toolFailures: Record<string, number>;
  completedTools: string[];
  /**
   * HOW MANY TIMES WE HAVE PUT EACH FIELD TO THE CALLER — see
   * MAX_ASKS_PER_FIELD. Written only by `noteAsked`, which only the intake
   * tool calls, because that is the one place a question is actually spoken.
   */
  askCounts?: Partial<Record<keyof PcpConversationState, number>>;
  dispositionRecorded?: PcpDisposition;
  /**
   * v313: A NEW REQUEST WAS STATED AFTER THIS CALL'S FIRST ONE WAS RECORDED.
   *
   * CAe9cf1a57307578663c2d81a8066921d5, 2026-12-09: a clinic's first patient
   * was answered (`record_automated_resolution`), the caller moved on to a
   * second request, and because the first disposition was on the record the
   * director put the after-filing enrichment (title, then email, twice) ahead
   * of the second patient's name. About 50 s later the name was given, the
   * lookup missed, and the caller hung up with nothing filed for patient two.
   * While this is set the enrichment block waits, and the next question is who
   * the new request is about. Cleared by a patient name or a new disposition.
   */
  anotherRequestOpen?: boolean;
  /** The "who is this next request about" question was put once (v313). */
  anotherRequestNameAsked?: boolean;
  /**
   * v313: appointment lookups for the current patient that matched nobody.
   * CA8d64a2770445775a6ee2b7981b4df389, 2026-12-09: the intake said "file",
   * two lookups missed, the agent asked for a record number no field asks
   * for, and the caller hung up. Reset when the call moves to another patient.
   */
  lookupMisses?: number;
  handoffStatus?: 'HANDOFF_UNAVAILABLE' | 'NO_ANSWER' | 'FAILED' | 'CONNECTED';
  handoffFailureReason?: string;
  /**
   * The caller asked, in words, for a person. Operator directive 2026-08-09:
   * on this line that reaches the office queue during business hours, whatever
   * the call is about and whatever intake is still missing — the staffer who
   * picks up collects what they need. Interviewing a surgery-center nurse
   * before connecting her is the behavior being removed.
   */
  callerRequestedHuman?: boolean;
  /**
   * THE CALLER WAS WARNED AND CHOSE THE QUEUE, so no ticket is coming.
   *
   * Operator ruling, 2026-09-13: *"We Will Not create tickets for anyone that
   * chooses to be transferred. if they drop off, their record is lost. Their
   * choice."*
   *
   * This exists for ONE reader — `sweepPcpUnfiledCall`. On the blind path the
   * redirect ends the media stream, so teardown begins while `handoff_to_pcp`
   * is still awaiting its dial. The sweep's own early exits do not cover this
   * caller: no disposition was recorded (that is the point), and
   * `handoffStatus` is not yet `CONNECTED` (it never will be — a queue is not
   * a person). Without this flag the sweep would file "CALLER HUNG UP BEFORE
   * THE REQUEST WAS COMPLETE" for exactly the caller we promised not to file
   * for, and the promise would be broken by the safety net rather than by the
   * rule.
   *
   * Set BEFORE the dial, not after, because the race is with the dial itself.
   * Cleared again if the dial fails, which re-arms the sweep — a caller whose
   * transfer never happened is owed the ticket after all.
   */
  callerChoseTheQueue?: boolean;
  /**
   * WHY NO DIAL WENT OUT — two latches, read by ONE consumer: the
   * `handoffNotAttemptedReason` the ticket carries. See
   * `src/pcp/handoffNotAttempted.ts` for the whole rule.
   *
   * SERVER-OWNED, and that is the point of putting them here rather than in a
   * tool argument. The v17 P1 is the worked example: a guard that read
   * `create_pcp_task`'s `disposition` was reading a MODEL argument with
   * `.default('CREATE_TASK')`, so the model could satisfy it by accident. The
   * model can neither set nor clear either of these.
   *
   * TRUE LATCHES, unlike `callerChoseTheQueue` above, which is reversible
   * because it is set before a dial and withdrawn when the dial fails. These
   * two record something that HAPPENED on the call, and a call on which the
   * caller declined the queue does not stop being one.
   */
  callerDeclinedTheQueue?: boolean;
  /**
   * `handoff_to_pcp` ran and the director refused it as ineligible — so the
   * agent asked to dial and was told it could not. Distinct from
   * `callerDeclinedTheQueue` (the caller said no) and from never asking at all,
   * and it is latched rather than recomputed because the ticket may be filed
   * several turns later by `create_pcp_task`, on state that has moved.
   */
  handoffRefusedAsIneligible?: boolean;
  /**
   * v204: THE CALLER ASKED ONLY FOR A PERSON, AND SAID NOTHING ABOUT WHAT THEY
   * NEED. Operator, 2026-11-11: "tickets that are incomplete should not be
   * filed." On 2026-11-10, 18 PCP tickets said only that the caller wanted a
   * person; a staffer cannot work one except by ringing back to ask what it
   * was about.
   *
   * `create_pcp_task` and `handoff_to_pcp` refuse to file when the model says
   * `callerStatedARequest: false`. The first refusal asks the caller what they
   * need (`requestNotStatedAskedAt`); a later one, outside the batch window,
   * spends the ask (`requestNotStatedSpent`), files nothing, and lets the call
   * end (`mayTerminate`). Per call, not per patient: a patient switch means a
   * patient was named, and the model then reports a request.
   */
  requestNotStatedAskedAt?: number;
  requestNotStatedSpent?: boolean;
  /** The purpose held when the no-request ask was made; a different one recorded later answers it. */
  requestNotStatedPurpose?: PcpCallPurposeSlug;
  /**
   * THIS CALL ALREADY HAS ITS TICKET, AND THIS IS THE DOOR IT WENT THROUGH.
   *
   * Operator, 2026-10-01: *"fix the PCP double ticket."* Measured the same
   * evening over the PCP calls of 2026-09-17..10-01: 61 of 793 calls with an
   * agent ticket carried two or more, 72 surplus tickets in all, and NOT ONE
   * of them was a queue transfer. Three shapes, one cause — every later
   * `create_pcp_task` re-ran every routing door, so a call that had filed
   * through one door filed again through another:
   *
   *   35  a PCP ticket, then a Medical Records ticket — the enrichment
   *       question (the caller's title) arrived after the first filing, and
   *       the title is what lets the professional records route identify
   *       the caller, so the SECOND call took the records door;
   *   11  a PCP ticket, then a create-ticket ticket in another department;
   *   15  the patient path filing again on every call (worst: ten tickets on
   *       one call, CA743da180, four seconds apart).
   *
   * The pcp-ticket endpoint upserts on `callSid`, so a second POST there is
   * ENRICHMENT; create-ticket has no such upsert, so a second POST there is a
   * second ticket. That difference is why the latch records the door, not
   * just the fact: `pcp` means a later filing may land on the same row,
   * `create_ticket` means a later filing must not POST at all.
   *
   * FIRST WRITE WINS. Server-owned for the v17 reason — the model can
   * neither set nor clear it.
   */
  ticketFiled?: FiledTicket;
  /**
   * EVERY FILING ON THIS CALL, ONE PER PATIENT, oldest first — since
   * 2026-10-16. `ticketFiled` above is the first of them and stays for
   * readers that only ask whether the call filed at all; the doors ask
   * `filedForCurrentPatient`, which reads this list. See `samePatient.ts`
   * for the nine-patient call that made one latch per call wrong.
   */
  ticketsFiled?: FiledTicket[];
  /**
   * HOW MANY TIMES THE CALL HAS MOVED ON TO ANOTHER PATIENT. Codex P1, #351.
   *
   * The create-ticket doors key their POSTs on the call: the patient door on
   * `<sid>-pcp-patient` and Medical Records on `call-<sid>`. With one
   * filing per patient, a second patient through the same door would send the
   * same key, and the app would hand back the first patient's ticket as a
   * retry. `patientKeySuffix` appends this count, so each patient gets their
   * own key while retries for one patient keep theirs. It is a count, not the
   * patient: nothing about who they are goes into a key. Unset (0) until the
   * first switch, so every single-patient call sends exactly the key it
   * always has.
   */
  patientOrdinal?: number;
  /**
   * Patient create-ticket filings whose unassigned routing retry was refused.
   * Keyed by a hash of the routed payload (including the patient-scoped
   * idempotency key). If the unassigned retry still names the same missing
   * routing field, a priority-only change also stops before either POST.
   * Server-owned; never accepted from tool arguments.
   */
  patientRoutingRefusals?: Record<string, string>;
  /**
   * THE CALLER IS THE PATIENT, and it stays true once established.
   *
   * `callPurpose` is not safe to read for this. The records tool reclassifies
   * it to `patient_medical_records_request` the moment it runs, so a patient
   * asking for their OWN records stops looking like a patient at exactly the
   * point the ticket requirements check whether we know who the call is about
   * — and they get asked separately for "the patient's name". Set ONLY by
   * the model's explicit signal — `patient_caller` covers "a patient or their
   * family", and a family member is not the patient. It survives a purpose
   * change because nothing else writes it; the model may still correct it.
   */
  callerIsThePatient?: boolean;
  /**
   * WHERE THE RECORDS GO, and how. Operator, 2026-09-08, after his own test
   * call took a records request without ever asking:
   *
   *   "if you want medical records, how would you like to receive them by
   *    fax? What's the fax number? By email. What's your email? ... gathering
   *    the information as we go, sort of filling out a form."
   *
   * The callback number does NOT answer this. It is seeded from caller ID
   * because a clinic's switchboard is the one contact detail we never have to
   * ask for — but it is not somewhere you send a medical record.
   */
  recordsDeliveryMethod?: PcpRecordsDeliveryMethod;
  recordsDeliveryDestination?: string;
}

export interface PcpDirectorDecision {
  nextQuestion?: { field: keyof PcpConversationState; prompt: string };
  /** Fields still unset that we have stopped asking for — see MAX_ASKS_PER_FIELD. */
  askBudgetSpent?: string[];
  /**
   * The director's OWN required fields for this call reason that are still
   * unanswered (`stillUnset`). This is the one list the ticket's
   * "[Intake incomplete ...]" note is built from, so a field the director no
   * longer asks for (role on a handoff purpose, facility type, relationship,
   * DOB) can never be reported as missing. Field names only, no caller data.
   */
  intakeMissing: string[];
  disposition?: PcpDisposition;
  phiDisclosureAllowed: boolean;
  authoritativeToolAllowed: boolean;
  handoffEligible: boolean;
  mustCreateFallbackTicket: boolean;
  mayTerminate: boolean;
  /**
   * Whether an explicit ask for a person would be granted right now: not a
   * patient, no failed transfer on this call, not the lunch closure. It is
   * `eligibleByAsk` without the ask itself, which only `handoff_to_pcp` can
   * latch. `intakeNextStep.ts` reads it so a done intake never sends the model
   * to `handoff_to_pcp` when that tool would only file its own fallback ticket
   * and skip `create_pcp_task`'s routing (Codex P2 on #427).
   */
  transferOnAsk?: boolean;
  /**
   * No one can be put through on this call right now, whoever is calling:
   * the lunch closure, or a transfer already failed on it. v215: with nothing
   * stated beyond an ask for a person, `create_pcp_task` then asks what the
   * caller needs and does not send the model to `handoff_to_pcp`, which could
   * only refuse again and spend the one ask (CAc976c6fb, 2026-11-11 12:51).
   */
  transferClosed?: boolean;
}

/**
 * WHY `callPurpose` IS FIRST, and what it cost to have it last.
 *
 * It used to be sixth of six here and third of three in PATIENT_INTAKE_ORDER —
 * the LAST thing collected. It is also the field that FOUR tools refuse to run
 * without: handoff_to_pcp, create_pcp_task, lookup_patient_appointments and
 * record_automated_resolution. So the agent had to complete a six-question
 * interview before it was permitted to do anything at all, and until it did,
 * every tool it reached for came back `call_purpose_required`.
 *
 * Measured over the ten days to 2026-08-16: handoff_to_pcp was called 240
 * times and refused 211 of them — 88%. On 08-07 alone, 207 attempts, 199
 * refused, 180 of those on the missing purpose. The day before, with lighter
 * traffic through the same code, it was 23 attempts and 2 refusals. That
 * Friday is the one the operator described as "the disasters I was seeing",
 * and the line came off the following morning.
 *
 * There is a second cost, and it is the one a caller feels. `next()` decides
 * whether it is speaking to a PATIENT by `callPurpose === 'patient_caller'`.
 * With the purpose collected last, the director could not know a patient was a
 * patient until AFTER it had asked them their role, their organisation and
 * their facility type. The final call this line ever took (bd89b226, 08-14)
 * was a woman asking how long she could go without her serum drops; she was
 * asked "What is your role at Optum Clinic?"
 *
 * The greeting already asks "How can I help you today?" and callers already
 * answer it — every transcript reviewed states the purpose in the opening
 * sentence. Asking for it first costs nothing and unblocks everything.
 */
/**
 * How a requester can receive records. Fax and email are the operator's own
 * two; mail is the obvious third and is flagged for his confirmation rather
 * than assumed silently. Nothing here decides POLICY about who may receive
 * what — it only records what the caller asked for, for the staffer who
 * fulfils it.
 */
export const PCP_RECORDS_DELIVERY_METHODS = ['fax', 'email', 'mail', 'unspecified'] as const;
export type PcpRecordsDeliveryMethod = (typeof PCP_RECORDS_DELIVERY_METHODS)[number];

/**
 * Asked ONLY on a records request, and appended to the same `required` list
 * every other field goes through — so they come out one at a time, in order,
 * like the rest of the form.
 */
export const RECORDS_FIELDS: Array<keyof PcpConversationState> = [
  'recordsDeliveryMethod', 'recordsDeliveryDestination',
];

/**
 * A QUESTION THE CALLER HAS NOT ANSWERED TWICE IS NOT ASKED A THIRD TIME.
 *
 * Operator, 2026-09-16, naming this as one of his three priorities for the
 * line: *"being able to quickly identify when we have an issue on the line
 * like that, one that asks somebody something seven times or something like
 * that, like that shouldn't be possible, right?"*
 *
 * SEVEN IS THE MEASURED NUMBER, NOT A FIGURE OF SPEECH.
 * `CA908f93dae322ed0e0dd862673ebf77fb`, 2026-09-15, 150 seconds, no ticket of
 * any provenance:
 *
 *   CALLER: Representative?
 *   AGENT:  What is the patient's first name?
 *     ... seven times, then the caller was gone
 *
 * NOTHING EXISTING COULD STOP IT, and that is the point of putting the bound
 * here rather than anywhere else:
 *
 *  - `toolCeiling`'s `identicalFailures` (3) and `perToolFailures` (6) count
 *    FAILURES. Every one of those `record_pcp_intake` calls SUCCEEDED — the
 *    model kept re-recording `statedRelationship` from the same word — so a
 *    success cleared the counters by design. `tool_call_count` reached 15,
 *    nowhere near `perCallDispatches` (40).
 *  - `ticketRequirements.MAX_BLOCKS` (3) bounds how many times a FILING may be
 *    HELD. No filing tool was ever called on that call, so that budget was
 *    never touched. It is a different question and stays untouched here.
 *
 * What was missing was a bound on the INTAKE FORM repeating itself, and that
 * is this. Two is a judgement, not a measurement: once to ask, once in case
 * the first answer was mis-heard. It is deliberately not 1 — a genuine ASR
 * drop on the first pass is common on this line and a second ask recovers it.
 *
 * WHAT IT DOES NOT DO. An exhausted field is skipped as a QUESTION; it is not
 * invented, and it does not become "answered". It rides onto the ticket as
 * NOT CAPTURED through the annotation path that already exists, which is the
 * #288 unassigned-exit shape the operator has already approved elsewhere: a
 * request that files short beats a request that never files.
 */
export const MAX_ASKS_PER_FIELD = 2;

/**
 * A FIELD MAY BE WORTH LESS THAN A SECOND ASK. Operator, 2026-09-16, on the
 * email question: "cut the email question to one ask."
 *
 * `MAX_ASKS_PER_FIELD` is two because a genuine ASR drop on the first pass is
 * common on this line and a second ask recovers it. That reasoning is about
 * the ANSWER being mis-heard. It does not hold for a field whose usual reply
 * is not a mis-hearing at all: an email address is spelled out letter by
 * letter, so a second ask is a second spelling, and the callers who have no
 * email to give ("I don't have access to email" — CA782b4da236a6cc80a485c50e55f4b2a1,
 * 2026-09-16) do not have one the second time either.
 *
 * ONE TABLE, THREE READERS. `noteAsked` and both filters in `next()` compare
 * against this, so a per-field budget cannot be enforced in one place and not
 * the other — which is how the two noun lists in `explicitAsk.ts` drifted.
 */
export const ASKS_FOR_FIELD: Partial<Record<keyof PcpConversationState, number>> = {
  callerEmail: 1,
  /**
   * The date of birth is asked ONCE (v235). The operator chose to ask it before
   * the request files, knowing a hang-up on that question can cost the request
   * (2026-11-14). A caller reading a chart either has the date or does not, so
   * a second ask is a second chance to hang up, not a second chance to hear it.
   */
  patientDob: 1,
};

export function askBudgetFor(field: keyof PcpConversationState): number {
  return ASKS_FOR_FIELD[field] ?? MAX_ASKS_PER_FIELD;
}

/**
 * THIS LINE IS AN ANSWERING SERVICE, NOT A FORM. Operator, 2026-09-16:
 *
 *   "ensure that the PCP line acts as a literal answering service. Meaning
 *    that it gathers the required fields, who is calling, what are you calling
 *    about, where are you calling from, who is this in regards to, and how
 *    would you like to receive the information. I think that is the crux of
 *    any request."
 *
 * MEASURED FIRST, over all 369 substantive PCP calls of 2026-09-14/15.
 *
 * **The order was inverted and the attrition proves it.** Where the call died,
 * by the last question the agent asked:
 *
 *   caller role      26 calls, 6 filed      organisation   11 calls, 2 filed
 *   caller name      23 calls, 2 filed      facility type   9 calls, 6 filed
 *   date of birth    20 calls, 1 filed      relationship    3 calls, 0 filed
 *   THE PATIENT       5 calls, 0 filed
 *
 * **97 calls died inside the caller-credential block and 17 filed — 17.5%.**
 * Almost nobody died on the patient questions because almost nobody survived
 * long enough to be asked one. We collected five facts about the CALLER before
 * asking who the call was ABOUT, so attrition ate the one field a staffer
 * cannot work without.
 *
 * **And these callers speak in fragments.** Median first utterance under five
 * words; 53% say three words or fewer. "Referrals." "Appointment."
 * "Representative?" Average 3.8 caller lines for a 138-second call. Every
 * question spent on a credential is a question not spent on the request.
 *
 * CAd00fa911 (1,148 seconds, no ticket) is the whole argument:
 *
 *   CALLER: Get, um, diagnosis codes and CPT codes.   <- the purpose, unasked
 *   AGENT:  May I have your full name?
 *   CALLER: Karina from Optum Medical Clinics.        <- name AND organisation
 *   AGENT:  What is your role?                        <- she just said
 *   CALLER: Medical receptionist.
 *   AGENT:  Is that a doctor's office or provider, a health plan...
 *   CALLER: Doctor office.
 *   AGENT:  And how are you involved in this patient's care?
 *   CALLER: Speak to representative.                  <- she quits
 *
 * She gave purpose, name, organisation and role. We asked four more questions
 * and never once asked which patient.
 *
 * WHAT IS NO LONGER ASKED, and why each one goes:
 *
 * - `callerRole` — the single biggest killer, 26 dead calls for 6 tickets.
 *   Callers volunteer it inside the name answer ("Karina from Optum Medical
 *   Clinics", "Jackie Pena, MA from Valentine Medical Clinic"). Extraction is
 *   the model's job, not a question's — standing instruction 3.
 * - `callerFacilityType` — an eight-value enum read aloud to somebody who has
 *   already named their organisation. The records route reads it FIRST but
 *   falls back to prose (`statedRelationship`, role, organisation) by design,
 *   so dropping the QUESTION does not drop the route.
 * - `statedRelationship` — drew the same answer as role, which this file has
 *   recorded twice.
 * - `patientDob` — 20 dead calls for 1 ticket. On a professional line the
 *   caller is reading a chart and gives an ID or nothing.
 *
 * NONE OF THEM IS DELETED FROM THE STATE. Each is still recorded when the
 * caller volunteers it, still travels on the ticket, and still feeds the
 * records route. What changes is that we stop SPENDING A TURN on it.
 */
export const PROFESSIONAL_FIELDS: Array<keyof PcpConversationState> = [
  'callPurpose', 'callerName', 'callerOrganization',
];
/**
 * THE SAME INTERVIEW, ASKED AFTER WE KNOW WHO THE CALL IS ABOUT — and the
 * split is the whole correction the operator made on 2026-09-16.
 *
 *   "I think that that was pretty hasteful of you to just go by and create the
 *    interview like that. Because we know who's calling... the medical
 *    assistants, referral coordinators, things of that nature. We have to
 *    tailor this around them... obviously, who's calling, what's your title,
 *    what organization are you calling from, who is this request in regards
 *    to, and then how would you like to receive this information."
 *
 * HE IS RIGHT AND MY FIRST ANSWER WAS WRONG. The measurement behind the
 * previous version (2026-09-14/15: `callerRole` last-asked on 26 calls for 6
 * tickets, the single biggest killer) says what KILLS a call. It does not say
 * what a staffer NEEDS, and I deleted a field on the first reading alone.
 *
 * What the measurement actually indicts is the POSITION, not the field. Role
 * was question two, so a caller who quit on it took the whole request with
 * them. Asked here — after purpose, name, organisation and the patient are
 * already in hand — the same hang-up costs a job title on a ticket that files
 * anyway. Nothing is gated on these; they are the part of the interview we
 * can afford to lose.
 *
 * NOT ASKED OF A CALLER HEADED FOR A PERSON. See `next()`: a purpose that
 * allows HAND_OFF skips this block entirely, so the dial is never waiting on
 * somebody's email address, and `handoffEligible`'s intake arm reads exactly
 * the value it read before.
 *
 * `callbackNumber` sits here rather than in the block above because
 * `pcpAgent.ts` seeds it from caller ID at the top of every call: in the
 * normal case it is already answered and this list skips it silently. A
 * withheld or blocked caller ID is the case where it is genuinely unknown,
 * and then it is asked — last, where a hang-up is cheapest — with the filing
 * gate's own three-strike budget still behind it as the backstop.
 */
export const PROFESSIONAL_ENRICHMENT: Array<keyof PcpConversationState> = [
  'callerRole', 'callerEmail', 'callbackNumber',
];
/**
 * ASKED AFTER THE TICKET EXISTS, NOT BEFORE IT.
 *
 * v35 put the enrichment block last on the reasoning that "by the time they
 * are asked, purpose, name, organisation and the patient are already in hand
 * and the request files whether or not the caller stays". THE SECOND HALF OF
 * THAT WAS NOT TRUE, and 2026-09-16 is the measurement that says so: of 25
 * substantive PCP calls asked for an email, 18 ENDED on that question and
 * **10 left no ticket of any provenance** — checked against `tickets` by
 * call SID, not inferred from `call_logs`. Three of the ten had spelled a
 * complete address out loud first.
 *
 * The request files when the model runs out of questions, so a question
 * standing in front of the filing is a gate whatever the filing tool is
 * willing to accept. `FILING_MAY_BE_HELD = false` opened the gate on the
 * TOOL; this opens it on the INTERVIEW, which is where these ten died.
 *
 * WHAT MAKES IT SAFE TO ASK AFTERWARDS: ticketing-app #275 makes a second
 * POST on the same `callSid` ENRICH the row rather than answer `cached` and
 * discard it, and `pcpCallerRole` / `pcpCallerEmail` are both in that
 * enrichment set (`lib/pcp/pcp-ticket.ts`). So a title or an email collected
 * after the ticket exists still lands on it.
 *
 * `callbackNumber` IS DELIBERATELY NOT IN THIS LIST. The prompt's own rule is
 * "THE NUMBER COMES BEFORE THE TICKET, ALWAYS" (standing instruction 12):
 * confirming a callback number after filing is not confirming it. It is
 * seeded from caller ID on every call with an E.164 ANI, so in the normal
 * case it is already answered and nobody is asked anything.
 *
 * WHAT IT COSTS: a caller who hangs up immediately after the ticket files is
 * never asked their title or their email, where today they are asked and the
 * request is lost. A job title is the cheaper thing to lose.
 */
export const ENRICHMENT_AFTER_FILING: Array<keyof PcpConversationState> = [
  'callerRole', 'callerEmail',
];
/**
 * ONE SLOT, TWO PLACES THE ANSWER CAN LAND.
 *
 * The question funnels toward an email because that is the channel the
 * operator wants on a professional line. A caller who answers it with a
 * different channel has still answered it, and asking again would be the
 * `statedRelationship` mistake — putting the same question twice because the
 * reply went into a field we were not looking at.
 *
 * `recordsDeliveryMethod` IS THAT MISTAKE, CAUGHT BY ITS OWN TEST. A records
 * request is already asked "How would you like to receive the records — by
 * fax, by email, or by mail?", which is the operator's fifth question in
 * almost his own words. Without this entry the first draft asked it and then
 * asked for an email address as well, on the one purpose that had already
 * answered. `recordsDeliveryIntake.test.ts` went red rather than me noticing.
 */
export const SATISFIED_BY: Partial<Record<keyof PcpConversationState, Array<keyof PcpConversationState>>> = {
  callerEmail: ['deliveryPreference', 'recordsDeliveryMethod'],
};
/**
 * Who the call is ABOUT — and nothing else. `patientDob` and
 * `statedRelationship` were here and are not asked any more; see above.
 *
 * `patientLastName` stays a separate field so that a caller who answers the
 * one question with a full name fills BOTH and is never asked again, while a
 * caller who gives only a first name is still asked for the rest. The question
 * invites the whole name; the field list catches the half-answer.
 */
export const PATIENT_FIELDS: Array<keyof PcpConversationState> = ['patientFirstName', 'patientLastName'];
/**
 * What the director asks a PATIENT for, in order — and what `next()` itself
 * uses, so the two cannot disagree.
 *
 * Exported so the PROMPT can render the same list. Until 2026-08-14 the prompt
 * told the model "ask the single next question record_pcp_intake gives you"
 * and never showed it the order — so the model invented one, the director
 * corrected it a turn later, and the caller heard both. The operator, on a
 * live call: "the sequencing is off... this is just all over the place."
 *
 * `next()` used to carry its own inline copy of this list. Two literals for
 * one order is the drift this file already warns about elsewhere; there is now
 * one.
 */
export const PATIENT_INTAKE_ORDER: Array<keyof PcpConversationState> = ['callPurpose', 'callerName', 'patientDob', 'callbackNumber'];
/**
 * THE PURPOSES A PERSON IN THE HVA HUB WORKS FROM THE TICKET ALONE, and so the
 * ones where who the call is about is asked before the request files. v200,
 * 2026-11-11.
 *
 * Operator, 2026-11-11: "Staff are working too hard chasing down the right
 * person for the tickets and without the proper information on the tickets,
 * it makes it that much harder." Measured over the 21 days to 2026-11-11, PCP
 * tickets the agent filed to the HVA Hub, by what the ticket carried: no
 * patient name, 284 of 287 sent back to PCP Support; a name, 29 of 83; a name
 * and a date of birth, 6 of 24. The Hub cannot book a patient it cannot find.
 *
 * These three allow HAND_OFF, which is why `connectsToHuman` skipped the
 * patient block on them since v17. The exemption was for a caller headed for
 * a PERSON, and it still holds for one (`headedForAPerson` in `next()`); a
 * caller whose request is going to be filed now gets the patient's name and
 * date of birth asked first.
 */
export const SCHEDULING_PURPOSES: ReadonlySet<string> = new Set([
  'schedule_appointment', 'reschedule_appointment', 'cancel_appointment',
]);
/**
 * IS THIS REQUEST ABOUT A PATIENT? v235, operator 2026-11-14: for a PCP
 * request about a patient, the patient's name and date of birth are asked
 * before the request files ("Ask before filing").
 *
 * Any one of these says yes:
 * - the purpose's policy row requires patient context (scheduling, referrals,
 *   appointment checks, records, grievances, peer-to-peer, plan visits);
 * - the caller is the patient on the patient purpose (`patient_caller`);
 * - the model says the request is about a specific patient
 *   (`requestIsAboutAPatient`), whatever purpose it chose;
 * - a patient's name or date of birth is already on record.
 *
 * WHAT NAMES NO PATIENT is a request about the practice itself, and the
 * corpus says the purpose cannot find it: of 36 professional tickets on a
 * purpose that asks no patient, 25 concerned one patient and 11 did not
 * (provider-directory checks, plans the practice takes, a wheelchair question,
 * callers who asked only for a named person). So the purpose alone never
 * says no; without the model's flag or a name, those purposes still ask no
 * patient, exactly as before.
 */
export function requestConcernsAPatient(state: PcpConversationState): boolean {
  const purpose = state.callPurpose ? getPcpCallPurpose(state.callPurpose) : undefined;
  return Boolean(purpose?.patientContextRequired)
    || state.callPurpose === 'patient_caller'
    || state.requestIsAboutAPatient === true
    // v291: a pharmacy calls about one patient's prescription (22 of the 24
    // nameless pharmacy tickets of 2026-11-21..12-04 were), and the model
    // rarely set the flag on them. Its explicit false still wins.
    || (state.callerFacilityType === 'pharmacy' && state.requestIsAboutAPatient !== false)
    || Boolean(state.patientFirstName || state.patientLastName || state.patientDob);
}
/**
 * RULE ZERO 2b/2c — THE FORMAT GOES IN THE QUESTION.
 *
 *   "Everything else that we need, we create a funnel towards — in the
 *    questioning — towards that answer in the way that we need it."
 *
 * Three of these were rewritten on 2026-09-15 against the PCP line's first
 * full day. None of them removes a question or changes which fields are
 * required — that is the interrogation, a POLICY matter and the operator's
 * under standing instruction 1. Only the wording moved.
 *
 * `callerFacilityType` is an EIGHT-VALUE ENUM (`PCP_FACILITY_TYPES`) and was
 * asked as an open question, so callers could not tell it was a multiple
 * choice. At least six answered with the ORGANISATION NAME AGAIN on 2026-09-14
 * — Regal Medical Group four times, Children's Surgery Centers, Optum. It now
 * names the common options; the list is deliberately short of all eight
 * because a spoken question that recites eight categories is not a question
 * anybody answers, and `other_healthcare_organization` is the catch-all the
 * classifier already has.
 *
 * `patientDob` was the one lane asking bare. CLAUDE.md's compliance table
 * records Rule 2b as satisfied on "all four lanes — opticalAgent.ts:193,
 * surgeryAgent.ts:203, techAgent.ts:189, recordsAgent.ts:192, plus no-ivr and
 * answering-service", and PCP is simply absent from that list. Month, then
 * day, then year is what makes the answer arrive parseable; `dobParts.ts`
 * records what the alternative costs.
 *
 * `statedRelationship` followed `callerRole` closely enough to read as a
 * rephrase of it, and CLAUDE.md already records the pair drawing the same
 * answer twice. It now asks plainly about the caller's connection to the
 * patient rather than about their role a second time.
 */
export const PROMPTS: Partial<Record<keyof PcpConversationState, string>> = {
  /**
   * INVITES THE ORGANISATION TOO, because that is how a professional answers
   * it anyway — measured, 2026-09-14/15: "Karina from Optum Medical Clinics",
   * "Jackie Pena, MA from Valentine Medical Clinic", "Calling from Doctor
   * [X]'s office". The old wording asked for a name, got a name AND an
   * organisation, and then asked for the organisation.
   *
   * THIS IS NOT BUNDLING TWO FIELDS IN ONE BREATH (RULE ZERO 2b). The rule is
   * about two facts a caller answers separately — name and date of birth. Who
   * you are and where you are calling from is one self-introduction, and the
   * measurement says they already give it as one. `callerOrganization` stays a
   * SEPARATE FIELD so the half-answer is still caught: give both and the
   * organisation is filled and never asked; give only a name and the next
   * question asks for the organisation, exactly as before.
   */
  callerName: 'And who am I speaking with, and where are you calling from?',
  /**
   * "TITLE", NOT "ROLE", AND IT IS THE OPERATOR'S WORD — 2026-09-16: "who's
   * calling, what's your title, what organization are you calling from".
   *
   * It also stops the collision this file already records twice. "What is your
   * role?" and "What is your professional relationship to this patient?" drew
   * the same answer from the same callers, because "role" is ambiguous between
   * a job and a connection to the patient. A title is unambiguously the job.
   *
   * "there" is doing work: this is now asked AFTER the organisation, so the
   * question is anchored to a place the caller has already named rather than
   * floating free.
   */
  callerRole: 'And what is your title there?',
  /**
   * THE FIFTH FIELD, FUNNELLED AT AN EMAIL ADDRESS (RULE ZERO 2c).
   *
   * "How would you like to receive this information?" is the operator's
   * phrasing of the INTENT, and asked literally it is an open question that
   * returns prose — the `callerFacilityType` mistake, where an eight-value
   * enum was asked openly and six callers answered with their organisation
   * name again. Naming the channel we want in the question is what makes the
   * answer arrive as the thing the field holds.
   *
   * A caller who wants it another way says so, and `SATISFIED_BY` means that
   * answer counts. It does not trap anybody into an email they do not have.
   */
  callerEmail: 'And what is the best email address to send this to?',
  callerOrganization: 'Which organization are you calling from?',
  callerFacilityType:
    "Is that a doctor's office or provider, a health plan, a medical group, a hospital, or something else?",
  callbackNumber: 'What is the best callback number?',
  callPurpose: 'What are you calling about today?',
  statedRelationship: 'And how are you involved in this patient\'s care?',
  /**
   * THE OPERATOR'S FOURTH FIELD — "who is this in regards to" — and it has
   * moved from sixth of ten to third of four.
   *
   * Over 2026-09-14/15 only 5 calls died on a patient question, and that is
   * not because the question is easy: it is because 97 calls had already died
   * on the caller-credential questions in front of it. This is the one field a
   * staffer genuinely cannot work without, and it was behind everything that
   * was optional.
   *
   * Worded to invite the whole name. `patientLastName` remains its own field,
   * so a caller who answers with a full name fills both and is never asked
   * again, and a caller who gives one word is still asked for the rest.
   */
  patientFirstName: 'And who is this in regards to — the patient\'s name?',
  patientLastName: "What is the patient's last name?",
  // The question mark is the turn boundary this line runs on (pcpAgent.ts:190),
  // and this was the only ask written as a statement. The wording is now the
  // four queue lanes' own, pointed at the patient: opticalAgent.ts:193,
  // surgeryAgent.ts:203, techAgent.ts:189, recordsAgent.ts:192. (Codex P2, #303.)
  patientDob:
    "And may I please have the patient's date of birth, starting with the month, then the day, then the year?",
  recordsDeliveryMethod: 'How would you like to receive the records — by fax, by email, or by mail?',
  // Replaced at ask-time by DESTINATION_PROMPTS once the method is known. A
  // generic "what is the destination?" is the thing this change exists to
  // stop: the question should be the one a person would actually ask.
  recordsDeliveryDestination: 'Where should we send the records?',
};

/** The destination question, in the words of the method the caller chose. */
export const DESTINATION_PROMPTS: Record<PcpRecordsDeliveryMethod, string> = {
  fax: 'What is the fax number?',
  email: 'What is the email address?',
  mail: 'What is the mailing address?',
  // 'unspecified' is the caller declining or not knowing. It is an ANSWER,
  // which is the point: it ends the question instead of leaving a field the
  // director would name forever. Nothing is asked after it.
  unspecified: '',
};

/**
 * The same question, asked of a patient about themselves (v235). "The
 * patient's date of birth" is the wrong sentence to a patient on the phone.
 */
export const OWN_DOB_PROMPT =
  'And may I please have your date of birth, starting with the month, then the day, then the year?';

/**
 * Whose date of birth the question names. The caller's own only when they
 * said they are the patient (`callerIsThePatient`); otherwise the patient's.
 * `patient_caller` covers a patient AND their family, so a relative asked
 * "your date of birth" gives their own and it files as the patient's
 * (`CA47ef77558cf9750f7cdb2999c9c7ddaa`, a patient's daughter, 2026-11-17;
 * review of #496). A patient the model did not flag who is asked "the
 * patient's date of birth" still gives their own, which is the right date.
 * One rule for the intake, the records gate and the v250 gate.
 */
export function dobPromptFor(state: PcpConversationState): string {
  return state.callerIsThePatient === true ? OWN_DOB_PROMPT : PROMPTS.patientDob!;
}

/**
 * The last-name question, asked of a patient about themselves (v301). "The
 * patient's last name" is the wrong sentence to a patient on the phone, the
 * same way `OWN_DOB_PROMPT` is for the date of birth.
 */
/** v313: the first question of a second request on the call (see `anotherRequestOpen`). */
export const NEXT_REQUEST_PATIENT_PROMPT = 'And who is this next one about — the patient\'s name?';
export const OWN_LAST_NAME_PROMPT = 'And may I please have your last name?';

/**
 * A PATIENT WHO GAVE ONLY A FIRST NAME IS ASKED THE LAST NAME BEFORE FILING.
 * v301, the Daybook of 2026-12-07 and 2026-12-08.
 *
 * The patient path asks "who am I speaking with", and a patient answers it
 * with a first name ("Eddie", "Kenneth", "Megan"). The path then asked only
 * the date of birth and filed, and `patientNameOnTheTicket` wrote the caller's
 * one word as the first name and the placeholder `Caller` as the last: a
 * ticket the team cannot find a chart for (VA-95025, VA-95191, VA-94903,
 * VA-94343). RULE ZERO's funnel already asks for the whole name; this asks
 * the half that did not come, once, in the caller's own words.
 *
 * Only on the patient path, only when the request is about a patient, only
 * for a caller who said they are the patient (a relative is asked the
 * patient's name already; a caller who has said neither keeps the old path),
 * and only once a one-word name is in hand: a caller who gave the whole name
 * is never asked again.
 */
export function patientCallerNeedsALastName(state: PcpConversationState): boolean {
  // Only a caller who said they are the patient: the answer is filed as their
  // own surname, and `patientNameOnTheTicket` borrows it on exactly this
  // condition, so the question and the ticket cannot disagree (Codex P1/P2).
  if (state.callerIsThePatient !== true) return false;
  if (state.patientLastName?.trim()) return false;
  const caller = state.callerName?.trim();
  if (!caller) return false;
  return caller.split(/\s+/).filter(Boolean).length < 2;
}

/**
 * WHOSE NAME A PATIENT-PATH TICKET CARRIES (review of #496, round 2). The
 * patient path named every ticket from `callerName`, so a relative's request
 * reached the team under the relative's name, beside the patient's date of
 * birth since `dobPromptFor`. Measured on the 34 `patient_caller` calls that
 * filed since v235: on `CA47ef77558cf9750f7cdb2999c9c7ddaa` (VA-86107) the
 * model recorded the patient's own first and last name and the ticket carried
 * the caller's.
 *
 * The rule: when the caller has not said they are the patient and the intake
 * holds the patient's first AND last name, the ticket is named for the
 * patient, and the caller's name goes on the ticket's staff side; otherwise
 * it is named from `callerName`, as before. Half a patient name is not used,
 * so a ticket never mixes two people's names.
 */
export function patientNameOnTheTicket(state: PcpConversationState): {
  firstName: string;
  lastName: string;
  calledBy?: string;
  /** The patient's name halves not captured, for the ticket's gap line. */
  missing?: Array<'first name' | 'last name'>;
} {
  const first = state.patientFirstName?.trim();
  const last = state.patientLastName?.trim();
  const caller = state.callerName?.trim();
  const fold = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  const calledBy = (patient: string) =>
    caller && !(fold(caller) === fold(patient)) ? { calledBy: caller } : {};
  /**
   * A caller who said they are NOT the patient never names the ticket (review
   * of #496, round 3): with only part of the patient's name, or none, the
   * ticket carries what is known and `Unknown` for the rest, the gap is
   * written on it, and the caller goes on the staff side, so the patient's
   * date of birth is never filed beside the caller's name.
   */
  if (state.callerIsThePatient === false && !(first && last)) {
    const missing: Array<'first name' | 'last name'> = [];
    if (!first) missing.push('first name');
    if (!last) missing.push('last name');
    return { firstName: first || 'Unknown', lastName: last || 'Unknown', ...calledBy(`${first ?? ''} ${last ?? ''}`), missing };
  }
  if (state.callerIsThePatient !== true && first && last) {
    return { firstName: first, lastName: last, ...calledBy(`${first} ${last}`) };
  }
  const parts = String(caller ?? '').split(/\s+/).filter(Boolean);
  /**
   * v301: for a caller who said they are the patient, the patient name fields
   * ARE the caller's own name, so they fill what `callerName` left out: a
   * patient asked "your last name" (`patientCallerNeedsALastName`) is filed
   * under it, and one recorded only in the patient fields is not filed as
   * `Unknown Caller` (VA-94811). Never for a caller who has not said so: their
   * patient fields may be someone else's (Codex P1 on #566).
   */
  const own = state.callerIsThePatient === true;
  return {
    firstName: parts[0] || (own ? first : undefined) || 'Unknown',
    lastName: parts.slice(1).join(' ') || (own ? last : undefined) || 'Caller',
  };
}

/** A method that names no destination — the recorded form of "they didn't say". */
export function deliveryDestinationNeeded(state: PcpConversationState): boolean {
  return Boolean(state.recordsDeliveryMethod) && state.recordsDeliveryMethod !== 'unspecified';
}

function currentPatient(state: PcpConversationState): PatientIdentity {
  return { firstName: state.patientFirstName, lastName: state.patientLastName, dob: state.patientDob };
}

type PatientPatch = Partial<Pick<PcpConversationState, 'patientFirstName' | 'patientLastName' | 'patientDob' | 'patientMrn'>>;

function named(p: PatientIdentity): boolean {
  return Boolean(nameKey(p.firstName) || nameKey(p.lastName));
}

/**
 * DOES THIS UPDATE MOVE THE CALL ON TO A DIFFERENT PATIENT? Codex P1, #351.
 *
 * `update` merges, and `record_pcp_intake` sends only what was just said. So a
 * clinic that moves from Ana Rivera to "Bo Kim" leaves Ana's date of birth and
 * MRN in the state. `currentPatient` would read Bo with Ana's birthday, and
 * `buildPayload` would put Ana's date of birth on Bo's ticket. Before v98 both
 * patients folded onto one ticket, which hid it. Once each patient has their
 * own ticket, it writes the wrong birthday onto a separate record.
 *
 * The test is the shared rule, not a new one. The patient as they stand, with
 * the update laid over them, is compared with the patient before it. If
 * `samePatient` says those are two people, the call has moved on. An update
 * against a patient nobody has named yet never switches; there is no one to
 * switch away from.
 */
function switchesPatient(state: PcpConversationState, patch: PatientPatch): boolean {
  const before = currentPatient(state);
  if (!named(before)) return false;
  if (patch.patientFirstName === undefined && patch.patientLastName === undefined && patch.patientDob === undefined) {
    return false;
  }
  const after: PatientIdentity = {
    firstName: patch.patientFirstName ?? before.firstName,
    lastName: patch.patientLastName ?? before.lastName,
    dob: patch.patientDob ?? before.dob,
  };
  return !samePatient(before, after);
}

/**
 * Clear what belongs to the previous patient and was not restated in this
 * update — the `clearRecordsDestination` move, applied to the patient.
 *
 * - The MRN and the date of birth always go unless restated. They describe
 *   one person and nothing about them carries to the next.
 * - Both names go when a NAME caused the switch — a new first name or a new
 *   surname. Whichever half the caller did not restate belongs to the last
 *   patient; keeping it would give Kim the first name Ana (Codex P1, round
 *   4). They stay when only the BIRTHDAY changed: a father and a son share a
 *   name, the model may send only the new date, and wiping the name there
 *   would leave a date-only patient that `filingForPatient` sends back to the
 *   call's first filing.
 *
 * The ask count for a cleared field resets as well, because it is a question
 * about somebody new. Each patient still gets at most `MAX_ASKS_PER_FIELD`.
 */
function forgetThePreviousPatient(state: PcpConversationState, patch: PatientPatch): void {
  const conflicts = (now: string | undefined, next: string | undefined) =>
    next !== undefined && nameKey(now) !== undefined && nameKey(next) !== nameKey(now);
  const nameChanged =
    conflicts(state.patientFirstName, patch.patientFirstName)
    || conflicts(state.patientLastName, patch.patientLastName);
  const cleared: Array<keyof PatientPatch> = ['patientMrn', 'patientDob'];
  if (nameChanged) cleared.push('patientFirstName', 'patientLastName');
  // `update` lays the patch over the state straight after this, so a field
  // this update restates comes back with its new value.
  for (const field of cleared) {
    state[field] = undefined;
    if (state.askCounts?.[field] !== undefined) state.askCounts = { ...state.askCounts, [field]: 0 };
  }
  /**
   * WHAT ELSE BELONGS TO ONE PATIENT, and what deliberately does not. Codex
   * rounds 2 and 3 on #351 each found one more field; this is the whole list,
   * so the next field is a decision rather than a discovery.
   *
   * Cleared for somebody new:
   * - A scheduling lookup. `record_automated_resolution` accepts a resolution
   *   only after its authoritative tool succeeded, and a lookup for Ana must
   *   not let Bo be marked resolved without one (Codex P1, round 3). Its
   *   failure count resets with it.
   * - `callerIsThePatient`. One caller can be at most one of the patients, so
   *   once the call moves to somebody else it cannot still be true.
   * - The disposition, in `update` (round 2).
   *
   * Kept, because they belong to the CALLER or to the call:
   * - The records delivery method and destination. It is the same office on
   *   the same call, and a clinic asking for several patients' records wants
   *   them where it said; re-asking would cost a question per patient on the
   *   calls where questions cost requests. A different destination, once
   *   stated, replaces it.
   * - `requestIsAboutAPatient`. The next patient named on the call is a
   *   patient too.
   * - `callPurpose`. `lookup_patient_appointments` refuses without one, so
   *   clearing it would refuse every later patient's lookup on a clinic's
   *   confirmation list. The model restates it when the request changes.
   * - Caller identity, callback, title, email, relationship, the knowledge
   *   base read, the queue choice and the handoff result.
   */
  for (const tool of PATIENT_EVIDENCE) {
    state.completedTools = state.completedTools.filter((t) => t !== tool);
    delete state.toolFailures[tool];
  }
  state.callerIsThePatient = undefined;
}

/** Authoritative tools whose success is about one patient. */
const PATIENT_EVIDENCE = ['scheduling'] as const;

/**
 * KEEP A FILING'S IDENTITY UP TO DATE. Codex P1, #351.
 *
 * A filing records who it was about at the moment it was made, and the date of
 * birth is often not known yet. Without this, Luis Ortega filed with no
 * birthday stays birthday-less. His son, also Luis Ortega, then matches that
 * snapshot and is handed his father's ticket: the father-and-son split
 * `samePatient` exists for, lost because the snapshot went stale.
 *
 * So when an update fills in the patient the call is ALREADY on, the filing
 * that is about them takes the new fields. Only fields it lacks are filled;
 * nothing it holds is replaced. The app's enrichment does the same with the
 * ticket's patient columns. A filing made before anybody was named is claimed
 * here by the first patient named, the premise the claim in `markTicketFiled`
 * and the app's chooser already rest on.
 */
function refreshFiledIdentity(state: PcpConversationState): void {
  const filings = state.ticketsFiled;
  if (!filings?.length) return;
  const now = currentPatient(state);
  if (!named(now)) return;
  const mine = filings.find((f) => samePatient(f.patient, now)) ?? filings.find((f) => !hasIdentity(f.patient));
  if (!mine) return;
  mine.patient = {
    firstName: mine.patient.firstName || now.firstName,
    lastName: mine.patient.lastName || now.lastName,
    dob: mine.patient.dob || now.dob,
  };
}

export class PcpDirector {
  private states = new Map<string, PcpConversationState>();

  constructor(private readonly options: { pharmaHandoffEnabled?: boolean; /** Injected by tests; production reads the Pacific clock. */ lunchClosure?: () => boolean } = {}) {}

  get(callId: string): PcpConversationState {
    let state = this.states.get(callId);
    if (!state) {
      state = { verificationStatus: 'pending', toolFailures: {}, completedTools: [] };
      this.states.set(callId, state);
    }
    return state;
  }

  update(callId: string, patch: Partial<Omit<PcpConversationState, 'toolFailures'>>): PcpConversationState {
    const state = this.get(callId);
    /**
     * A PLAIN ASSIGN, DELIBERATELY — and `callerIsThePatient` is the reason
     * this comment exists.
     *
     * An ABSENT key leaves the flag alone, which is all the stickiness that
     * was ever needed: the records tool patches only `callPurpose`, so the
     * flag survives the reclassification that started all of this.
     *
     * An explicit `false` DOES clear it, and that is on purpose. I first made
     * it refuse one, on the theory that a latch should never un-latch — but
     * the tool schema actively tells the model to send false for a family
     * member, so refusing the correction would make one early mis-classification
     * unrecoverable for the rest of the call and name the caller as the patient
     * on the ticket.
     *
     * IT NEVER COMES FROM THE PURPOSE. `patient_caller` covers "a patient OR
     * THEIR FAMILY", so setting it from that slug would tell the ticket that a
     * daughter calling about her mother IS the patient, and the mother's name
     * would never be asked for. Only the model's explicit signal writes it —
     * it is the one that knows which of the two is on the phone.
     */
    // v313: after a disposition, a different purpose, or v310's "about one
    // patient?" read (#575, record_pcp_intake requestIsAboutAPatient) turning
    // true for the first time, is the caller starting another request (see
    // `anotherRequestOpen`). The same read sent again about the patient already
    // handled is not a new request.
    const newRequestAfterFiling =
      Boolean(state.dispositionRecorded) &&
      ((patch.callPurpose !== undefined && patch.callPurpose !== state.callPurpose) ||
        (patch.requestIsAboutAPatient === true && state.requestIsAboutAPatient !== true));
    const namesAPatient = Boolean(patch.patientFirstName || patch.patientLastName);
    const switching = switchesPatient(state, patch);
    if (switching) {
      forgetThePreviousPatient(state, patch);
      state.lookupMisses = 0;
    }
    /**
     * v204: a purpose recorded after the no-request ask, and different from
     * the one held when it was asked, is the caller saying what the call is
     * about. The ask is answered, so the teardown floor's ordinary rules
     * apply again (Codex P2 on #452, the intake half). A name alone does not
     * clear it (on a patient's call that is only their own name), and neither
     * does a FIRST purpose recorded after the ask, which can be the catch-all
     * these calls carry (`service_inquiry` on 16 of the 18 of 2026-11-10); a
     * request stated that way still clears it through `noteRequestStated`.
     */
    if (
      state.requestNotStatedAskedAt !== undefined &&
      state.requestNotStatedPurpose !== undefined &&
      patch.callPurpose !== undefined &&
      patch.callPurpose !== state.requestNotStatedPurpose
    ) {
      state.requestNotStatedAskedAt = undefined;
      state.requestNotStatedSpent = undefined;
    }
    Object.assign(state, patch);
    if (namesAPatient) {
      state.anotherRequestOpen = false;
    } else if (newRequestAfterFiling) {
      state.anotherRequestOpen = true;
      state.anotherRequestNameAsked = false;
    }
    if (!switching) {
      refreshFiledIdentity(state);
      return state;
    }
    state.patientOrdinal = (state.patientOrdinal ?? 0) + 1;
    /**
     * THE DISPOSITION BELONGS TO THE PATIENT IT WAS RECORDED FOR. Codex P1,
     * #351.
     *
     * `mayTerminate` and the teardown floor both read `dispositionRecorded`.
     * Left standing across a switch, the first patient's filing would let the
     * agent end the call, and the floor skip, while the second patient's
     * request is still unfiled. So it follows the patient: none for somebody
     * new, and the one recorded on their filing when the call comes back to a
     * patient already filed.
     */
    state.dispositionRecorded = filingForPatient(state.ticketsFiled ?? [], currentPatient(state))?.disposition;
    return state;
  }

  /** v313: one more lookup matched nobody for the current patient; the count so far. */
  noteLookupMiss(callId: string): number {
    const state = this.get(callId);
    state.lookupMisses = (state.lookupMisses ?? 0) + 1;
    return state.lookupMisses;
  }

  recordToolFailure(callId: string, tool: string): void {
    const state = this.get(callId);
    state.toolFailures[tool] = (state.toolFailures[tool] ?? 0) + 1;
  }

  recordToolSuccess(callId: string, tool: string): void {
    const state = this.get(callId);
    if (!state.completedTools.includes(tool)) state.completedTools.push(tool);
  }

  recordDisposition(callId: string, disposition: PcpDisposition): void {
    const state = this.get(callId);
    state.dispositionRecorded = disposition;
    state.anotherRequestOpen = false;
  }

  recordHandoffResult(callId: string, result: { status: PcpConversationState['handoffStatus']; reason?: string }): void {
    const state = this.get(callId);
    state.handoffStatus = result.status;
    state.handoffFailureReason = result.reason;
  }

  /**
   * Forget a destination gathered for a method the caller has since changed.
   * `update` merges, so without this "actually, email it" keeps the fax number
   * and the ticket reads "Deliver by EMAIL to <fax number>".
   */
  clearRecordsDestination(callId: string): void {
    const state = this.get(callId);
    state.recordsDeliveryDestination = undefined;
    /**
     * AND FORGET HOW MANY TIMES WE ASKED, because it is a DIFFERENT QUESTION
     * NOW. Codex P2, #315.
     *
     * `DESTINATION_PROMPTS` is per method: "What is the fax number?", "What is
     * the email address?", "What is the mailing address?". A caller who gives
     * a fax number and then says "actually, email it" is being asked something
     * they have never been asked before, so a LIFETIME count on the field name
     * is the wrong key — two asks spent on the fax number would leave the
     * email address with none, and the case files with nowhere to send it.
     * That is the 2026-08-13 hard gate's own failure arriving through a third
     * door (see the v16 marker row).
     *
     * Resetting here rather than scoping the counter by method keeps ONE
     * counter shape for every field: this function already exists to forget a
     * destination gathered for a method the caller changed, and forgetting the
     * asks that gathered it is the same act.
     */
    if (state.askCounts?.recordsDeliveryDestination !== undefined) {
      state.askCounts = { ...state.askCounts, recordsDeliveryDestination: 0 };
    }
  }

  /** Record that the caller explicitly asked to speak to a person. */
  markCallerRequestedHuman(callId: string): void {
    this.get(callId).callerRequestedHuman = true;
  }

  /**
   * Record — or withdraw — the caller's choice of the live queue over a ticket.
   *
   * Takes an explicit value rather than latching, because this one has to be
   * reversible: it is set before the dial and withdrawn if the dial fails.
   */
  setCallerChoseTheQueue(callId: string, chose: boolean): void {
    this.get(callId).callerChoseTheQueue = chose;
  }

  /** Record that the caller, having been warned, chose a ticket over the queue. */
  markCallerDeclinedTheQueue(callId: string): void {
    this.get(callId).callerDeclinedTheQueue = true;
  }

  /** Record that a handoff was asked for in code and refused as ineligible. */
  markHandoffRefusedAsIneligible(callId: string): void {
    this.get(callId).handoffRefusedAsIneligible = true;
  }

  /**
   * v204: a filing tool was told the caller has stated no request. The first
   * time it is the one question, "what can I help you with?"; a second call
   * inside `NO_REQUEST_BATCH_WINDOW_MS` is the model's own batch and is the
   * same ask (the v79 rule); after that the ask is spent and nothing is filed.
   */
  noteNoRequestStated(callId: string, now: number = Date.now()): 'ask' | 'spent' {
    const state = this.get(callId);
    if (state.requestNotStatedSpent) return 'spent';
    const askedAt = state.requestNotStatedAskedAt;
    if (askedAt === undefined) {
      state.requestNotStatedAskedAt = now;
      state.requestNotStatedPurpose = state.callPurpose;
      return 'ask';
    }
    if (now - askedAt < NO_REQUEST_BATCH_WINDOW_MS) return 'ask';
    state.requestNotStatedSpent = true;
    return 'spent';
  }

  /**
   * v204: a filing tool was told the caller HAS stated a request. Whatever
   * the no-request ask did earlier on the call, the caller answered it, so
   * the teardown floor's ordinary rules apply again (a filing that fails, or
   * a gate that asks a question the caller never answers, must still leave
   * the floor its chance), and the call may not end on a spent ask before
   * the request is on record. Codex P2 on #452.
   */
  noteRequestStated(callId: string): void {
    const state = this.get(callId);
    state.requestNotStatedAskedAt = undefined;
    state.requestNotStatedSpent = undefined;
  }

  /**
   * Record that this call's request is filed, and through which door.
   * First write wins — see `ticketFiled`.
   */
  markTicketFiled(
    callId: string,
    door: 'pcp' | 'create_ticket',
    ticketNumber?: string,
    patientFiling?: FiledPatientTicket,
  ): void {
    const state = this.get(callId);
    const patient = currentPatient(state);
    const filings = (state.ticketsFiled ??= []);
    const mine = filingForPatient(filings, patient);
    if (mine) {
      // First write wins for a patient. A filing made before anybody was named
      // is CLAIMED by the patient named now — the app does the same with the
      // ticket — so the next patient after them is recognised as new.
      if (!hasIdentity(mine.patient) && hasIdentity(patient)) mine.patient = patient;
      // The pre-dial handoff write files before any disposition exists.
      mine.disposition ??= state.dispositionRecorded;
      return;
    }
    const filed: FiledTicket = {
      door,
      ...(ticketNumber ? { ticketNumber } : {}),
      patient,
      ...(state.dispositionRecorded ? { disposition: state.dispositionRecorded } : {}),
      ...(patientFiling ? { patientFiling } : {}),
    };
    filings.push(filed);
    state.ticketFiled ??= filed;
  }

  /**
   * The filing that a request about the CURRENT patient belongs to, or
   * undefined when this patient has not been filed for yet on this call. The
   * routing doors run only when this is undefined.
   */
  filedForCurrentPatient(callId: string): FiledTicket | undefined {
    const state = this.get(callId);
    return filingForPatient(state.ticketsFiled ?? [], currentPatient(state));
  }

  /**
   * What a create-ticket door appends to its idempotency key: nothing for the
   * call's first patient, `-p<n>` after the n-th switch. See `patientOrdinal`.
   */
  patientKeySuffix(callId: string): string {
    const n = this.get(callId).patientOrdinal ?? 0;
    return n > 0 ? `-p${n}` : '';
  }

  clear(callId: string): void {
    this.states.delete(callId);
  }

  /**
   * RECORD THAT WE PUT A FIELD TO THE CALLER. Counts toward MAX_ASKS_PER_FIELD.
   *
   * SEPARATE FROM `next()` ON PURPOSE. `next()` is read five times per call by
   * callers that want `handoffEligible`, `disposition` or `mayTerminate` and
   * are not asking anybody anything (`pcpAgent.ts` 785, 842, 1154, 1852).
   * Counting inside `next()` would charge the budget for those reads and burn
   * a caller's two asks without a word being spoken. Only the intake tool —
   * the one place a question is handed back to the model to say out loud —
   * calls this.
   */
  /**
   * A FILING GATE ASKED THE DATE OF BIRTH OUT LOUD (v235, Codex P2 on #479;
   * v250).
   *
   * The date of birth is asked once per call, and two filing gates can ask
   * it besides the intake: the records tool's (v235) and `create_pcp_task`'s
   * when a patient's request leaves PCP Support (v250,
   * `ownDobBeforeAnotherTeam.ts`). Each ask was spoken (the tool returned it
   * as `say`), so charging it here is the same thing `askNext` does for the
   * intake: a question the caller heard. Without it the intake would ask
   * again after the gate had. Not `noteAsked`, whose one caller is `askNext`.
   */
  noteDobAskedByAGate(callId: string): void {
    const state = this.get(callId);
    const counts = state.askCounts ?? {};
    state.askCounts = { ...counts, patientDob: (counts.patientDob ?? 0) + 1 };
  }

  /**
   * RETURNS whether this field is now SPENT — and that return value is the
   * whole point. Codex P2, #315.
   *
   * `next()` computes `askBudgetSpent` from the counts as they stand, and the
   * caller charges the ask AFTERWARDS. So on the turn that hands out the LAST
   * permitted ask, the decision already returned says the field is not yet
   * spent, and the field only appears in `askBudgetSpent` on the NEXT
   * invocation. A caller who hangs up after that final unanswered prompt
   * produces no next invocation — so the SQL signal missed exactly the calls
   * that end at the cap, which are the ones worth counting. That is the tool
   * ceiling's uncountability reappearing in the instrument written not to
   * repeat it.
   *
   * Reporting it from HERE rather than recomputing the whole list is
   * deliberate: charging one ask can only ever exhaust the one field being
   * charged, so this cannot drift from `next()`'s own view of what is
   * required — there is no second copy of that list.
   */
  noteAsked(callId: string, field: keyof PcpConversationState): boolean {
    const state = this.get(callId);
    // v313: the new request's patient question is charged to its own once-flag,
    // never to the first patient's budget, which is already spent on them.
    if (field === 'patientFirstName' && state.anotherRequestOpen && !state.anotherRequestNameAsked) {
      state.anotherRequestNameAsked = true;
      return false;
    }
    const counts = state.askCounts ?? {};
    const charged = (counts[field] ?? 0) + 1;
    state.askCounts = { ...counts, [field]: charged };
    return charged >= askBudgetFor(field);
  }

  /**
   * THE NEXT QUESTION, AND THE RECORD THAT WE ASKED IT — in one call.
   *
   * `next()` stays pure and public because four call sites read it for
   * `handoffEligible`, `disposition` or `mayTerminate` without speaking to
   * anybody (`pcpAgent.ts` 785, 842, 1154, 1852). Those must not charge a
   * caller's asks.
   *
   * But the ONE caller that does speak has to do three things in the right
   * order — decide, charge, then re-report the exhaustion the charge just
   * caused — and getting that order wrong is silent: the field that hit the
   * cap simply does not appear in `askBudgetSpent`, and a caller who hangs up
   * on that final prompt never produces the next invocation that would have
   * shown it. Codex P2 (#315) found exactly that, and a test helper written
   * to mirror the call site reproduced the bug rather than catching it.
   *
   * So the sequence lives here, once, and `record_pcp_intake` calls this
   * instead of orchestrating it.
   */
  askNext(callId: string): PcpDirectorDecision {
    const decision = this.next(callId);
    if (!decision.nextQuestion) return decision;

    const field = decision.nextQuestion.field;
    const nowSpent = this.noteAsked(callId, field);
    if (!nowSpent) return decision;

    // The question we just charged STILL GOES TO THE CALLER — only the
    // reporting changes. Suppressing it here would spend the ask without
    // asking.
    const already = decision.askBudgetSpent ?? [];
    const name = String(field);
    return already.includes(name)
      ? decision
      : { ...decision, askBudgetSpent: [...already, name] };
  }

  next(callId: string): PcpDirectorDecision {
    const state = this.get(callId);
    const purpose = state.callPurpose ? getPcpCallPurpose(state.callPurpose) : undefined;

    // A PATIENT IS NOT ASKED FOR A ROLE, AN ORGANISATION OR A FACILITY TYPE.
    //
    // PROFESSIONAL_FIELDS is the right intake for a clinic calling about a
    // mutual patient and absurd for the patient themselves: "What type of
    // healthcare organization is that?" is not a question a person ringing
    // about their own eye drops can answer, and the transcripts show those
    // calls dying in the intake.
    //
    // What a callback actually needs from a patient is a name, a number and
    // what they want. That is the whole list.
    /**
     * One list, from PATIENT_INTAKE_ORDER.
     *
     * READ THE LATCH, NOT JUST THE PURPOSE. `handle_patient_medical_records_request`
     * reclassifies callPurpose to `patient_medical_records_request`, so a
     * purpose-only test flips a patient back to the PROFESSIONAL list mid-call
     * — and they get asked their role, their organisation, their facility type
     * and "the patient's first name" about themselves. That is the bd89b226
     * interrogation, arriving by a different door.
     *
     * It also matters for `askedForAPerson` below: with isPatient wrongly
     * false, a patient who asked for a person becomes handoff-eligible into
     * the PCP clinic queue, which policy.ts exists to prevent.
     *
     * Found on the SECOND review pass, 2026-08-17 — the first fix added the
     * latch and then only read it in one of the three places that needed it.
     */
    const isPatient = state.callPurpose === 'patient_caller' || Boolean(state.callerIsThePatient);
    // v235: a patient's own date of birth is asked when the request is about
    // them (`requestConcernsAPatient`, always on `patient_caller`), and not on
    // a question about the practice itself.
    const aboutAPatient = requestConcernsAPatient(state);
    // A caller who has said they are NOT the patient (a relative on
    // `patient_caller`) is asked the patient's name before the date of birth,
    // so the ticket names the patient whose chart it is (review of #496,
    // round 2: `CA82b0de8c57e28e3350df79890d070eb2`, VA-86328).
    const required: Array<keyof PcpConversationState> = isPatient
      ? PATIENT_INTAKE_ORDER.flatMap((field): Array<keyof PcpConversationState> => {
          if (field !== 'patientDob') return [field];
          if (!aboutAPatient) return [];
          if (state.callerIsThePatient === false) return [...PATIENT_FIELDS, 'patientDob'];
          // v301: a one-word name gets its last name asked before the date of birth.
          return patientCallerNeedsALastName(state) ? ['patientLastName', 'patientDob'] : ['patientDob'];
        })
      : [...PROFESSIONAL_FIELDS];

    // Purposes whose destination is a live human do not gate the transfer on patient
    // context: minimum professional identity is enough to connect. Details may be
    // collected for the record, but must not delay the connection — peer-to-peer
    // because it is time-sensitive, scheduling because this line cannot schedule at
    // all and the staffer taking the call collects what they need anyway. Blocking on
    // a DOB the caller may not have to hand is how a scheduling request silently
    // became a task instead of a transfer.
    //
    // READ `allowedDispositions`, NOT THE DEFAULT — and the difference is the
    // whole reason the intake did not lengthen when scheduling stopped
    // defaulting to HAND_OFF (2026-09-14).
    //
    // This asked `defaultDisposition === 'HAND_OFF'`, which welded the LENGTH
    // OF THE INTAKE to WHETHER WE DIAL FIRST. Those are two different
    // questions: a purpose that may end at a human must not open with "what is
    // the patient's date of birth" whether or not we dial on this particular
    // call. Left as it was, flipping the three scheduling slugs to CREATE_TASK
    // would have pushed PATIENT_FIELDS back onto a scheduling caller — the
    // four-question block whose first line is "What is your professional
    // relationship to this patient?" — which is the bd89b226 interrogation and
    // the 2026-08-06 precedent that blocking fields destroy requests.
    //
    // PROVABLY INERT ON THE DAY IT WAS WRITTEN, and `policy.test.ts` asserts
    // it: no purpose differs between the two readings in a way that reaches
    // this line. The only purposes where they disagree at all are
    // `pharmaceutical_representative` and the three scheduling slugs, and the
    // clause below is guarded by `patientContextRequired`, which pharma does
    // not set. So this is a decoupling, not a behaviour change — the behaviour
    // change is in policy.ts and is stated there.
    const connectsToHuman = Boolean(purpose?.allowedDispositions.includes('HAND_OFF'));
    /**
     * A SCHEDULING REQUEST THAT IS GOING TO BE FILED ASKS WHO IT IS ABOUT.
     * v200. See `SCHEDULING_PURPOSES` for the measurement.
     *
     * `connectsToHuman` kept the patient block off these purposes so a caller
     * headed for a person is never held on a date of birth. That still holds,
     * read the same way the transfer grant below reads it: the caller asked for
     * a person, has not declined the queue, and a transfer could be granted
     * (not after a failed one, not at lunch). Every other scheduling call ends
     * in a ticket the HVA Hub works from, and a ticket with no patient on it
     * comes back. A patient calling about themselves is never asked: their own
     * name is the caller's name.
     */
    const handoffFailedEarly = Boolean(state.handoffStatus && state.handoffStatus !== 'CONNECTED');
    const lunchClosureNow = this.options.lunchClosure?.() ?? isLunchClosure();
    /**
     * HEADED FOR A PERSON: the caller asked for one, or the purpose itself
     * defaults to a transfer (peer-to-peer, a plan's visit inquiry), and a
     * transfer can still happen — not declined, not after a failed one, not
     * at lunch. v200's rule, widened in v235 to the default-transfer purposes
     * because `handoffEligible`'s intake arm reads `intakeIncomplete`: a date
     * of birth the caller does not have would otherwise hold that dial for the
     * rest of the call.
     */
    const defaultsToAPerson = purpose?.defaultDisposition === 'HAND_OFF'
      || (state.callPurpose === 'pharmaceutical_representative' && Boolean(this.options.pharmaHandoffEnabled));
    const headedForAPerson = (Boolean(state.callerRequestedHuman) || defaultsToAPerson)
      && !state.callerDeclinedTheQueue && !handoffFailedEarly && !lunchClosureNow;
    /**
     * A REQUEST ABOUT A PATIENT ASKS WHO, THEN THE DATE OF BIRTH, BEFORE IT
     * FILES. v235, operator 2026-11-14 ("Ask before filing"). v200 did this for
     * the three scheduling purposes; this is every request about a patient.
     *
     * MEASURED, the daily review of 2026-11-12/13: 101 PCP-line tickets with no
     * date of birth the caller was never asked for, and 30 with no patient
     * name nobody asked for. Over the 14 days to 2026-11-14, 895 of 1,103 PCP
     * agent tickets carried no patient date of birth.
     *
     * - A professional is asked the patient's first and last name, then the
     *   date of birth, when the request concerns a patient
     *   (`requestConcernsAPatient`). The names keep their old rule on a purpose
     *   that cannot transfer (asked even of a caller who asked for a person, as
     *   before); a caller headed for a person is never held on the date of
     *   birth.
     * - A patient calling for themselves is asked their own date of birth,
     *   after their name, unless it is already on record (RULE ZERO step 5:
     *   `answered` skips a field the state holds). Patients are never
     *   transferred, so nothing here can hold a dial.
     *
     * Each is one question in the caller's turn, with the format in it (RULE
     * ZERO 2b), and the date of birth is asked once (`ASKS_FOR_FIELD`). An
     * answer that does not come files with the gap written on the ticket.
     */
    if (!isPatient && aboutAPatient && (!connectsToHuman || !headedForAPerson)) {
      required.push(...PATIENT_FIELDS);
    }
    if (!isPatient && aboutAPatient && !headedForAPerson) required.push('patientDob');
    /**
     * A RECORDS REQUEST IS NOT COMPLETE UNTIL WE KNOW WHERE IT GOES.
     *
     * Appended here rather than made a fourth entry in ticketRequirements.ts
     * on purpose. That file's three-field list is deliberate and its history
     * is that blocking fields destroyed 21 records requests on 2026-08-06 —
     * so these are asked by the form, and the existing strike budget still
     * decides whether a missing answer may ever hold the filing.
     */
    if (state.callPurpose === 'patient_medical_records_request') {
      required.push('recordsDeliveryMethod');
      // 'unspecified' is a recorded refusal, so it must not lead to a second
      // question. Without this the escape hatch reopens the loop it closes.
      if (deliveryDestinationNeeded(state)) required.push('recordsDeliveryDestination');
    }
    /**
     * THE ENRICHMENT BLOCK GOES LAST, AND NEVER IN FRONT OF A DIAL.
     *
     * Last, because these are the questions we can afford to lose: by the time
     * they are asked, purpose, name, organisation and the patient are already
     * in hand. Putting `callerRole` second is what made it the biggest single
     * killer on 2026-09-14/15 — 26 calls died on it for 6 tickets.
     *
     * LAST WAS NOT LATE ENOUGH. This note used to end "and the request files
     * whether or not the caller stays"; on 2026-09-16 ten calls that died on
     * the email question left no ticket of any provenance, because the model
     * files when it runs out of questions and these were still questions.
     * `ENRICHMENT_AFTER_FILING` is the fix — see the note on that list.
     *
     * `!connectsToHuman` is the load-bearing half and it is a guard on
     * something worse than a long intake. `handoffEligible`'s second arm reads
     * `intakeIncomplete`, which is computed from this list — so adding three
     * fields to a HAND_OFF purpose would leave that arm false until somebody
     * recited their email address, and the caller headed for a person would be
     * waiting on it. Skipping the block there leaves `intakeIncomplete`
     * bit-for-bit what it was for every one of those purposes, which is the
     * claim `interviewIsAnAnsweringService.test.ts` pins rather than asserts.
     */
    if (!isPatient && !connectsToHuman) required.push(...PROFESSIONAL_ENRICHMENT);
    const answered = (field: keyof PcpConversationState): boolean => {
      if (state[field]) return true;
      // One slot, several places the answer can land — see SATISFIED_BY.
      return (SATISFIED_BY[field] ?? []).some((alternate) => Boolean(state[alternate]));
    };
    const stillUnset = required.filter((field) => !answered(field));
    /**
     * WHAT WE MAY ASK RIGHT NOW, which is not the same as what is missing.
     *
     * `ENRICHMENT_AFTER_FILING` stays in `stillUnset` and out of this, until a
     * disposition is on the record. THAT ASYMMETRY IS THE WHOLE POINT and it
     * is the v33 decoupling reused: `intakeIncomplete` below is computed from
     * `stillUnset`, and `handoffEligible`'s second arm reads it, so anything
     * that shortened the missing list would grant the AUTO-transfer the
     * operator withdrew on 2026-09-04 two questions sooner. Only what the
     * agent SAYS changes here; who we dial does not move at all.
     */
    /**
     * EXCEPT THE TITLE ON A RECORDS REQUEST, which is not enrichment there —
     * it is the routing. 2026-10-01, the double-ticket fix.
     *
     * The professional records route (v16) files to Medical Records only when
     * it can tell WHO is asking, and on this line it reads that from the
     * caller's title: `callerFacilityType` and `statedRelationship` are no
     * longer asked (v34). Deferring the title past the filing therefore sent
     * every such request to PCP Support first, and the enrichment re-file
     * then took the records door — 35 calls with two tickets in two weeks.
     * The one-ticket latch stops the second ticket; this is what makes the
     * one ticket land where the operator ruled records go (2026-09-12/14).
     *
     * The email stays deferred: on this purpose it is satisfied by the
     * delivery method and is never asked at all (SATISFIED_BY). A caller who
     * hangs up on the title question is still filed by the teardown floor,
     * because purpose and name are already in hand.
     */
    const deferredUntilFiled = state.callPurpose === 'patient_medical_records_request'
      ? ENRICHMENT_AFTER_FILING.filter((field) => field !== 'callerRole')
      : ENRICHMENT_AFTER_FILING;
    const askableNow = stillUnset.filter(
      (field) =>
        (Boolean(state.dispositionRecorded) || !deferredUntilFiled.includes(field)) &&
        // v313 (CAe9cf…): a new request's patient comes before the title and
        // the email, which wait until that request is recorded too.
        !(state.anotherRequestOpen && PROFESSIONAL_ENRICHMENT.includes(field)),
    );
    /**
     * TWO QUESTIONS, TWO ANSWERS — AND WELDING THEM IS THE BUG THIS AVOIDS.
     *
     * `intakeIncomplete` is whether the form is genuinely short of something.
     * `missing` is what we will ASK FOR NEXT, which the budget bounds.
     *
     * They must not be one boolean. `handoffEligible`'s SECOND arm reads
     * "a complete intake on a HAND_OFF purpose", and that arm is the
     * AUTO-transfer the operator withdrew on 2026-09-04 ("never
     * auto-transfer; transfer only when the caller ASKS and is an entity").
     * If it read the budget-aware value, spending the budget would silently
     * complete the intake and DIAL — a caller dialled into the PCP queue
     * because we gave up asking them a question. That is the exact
     * `connectsToHuman` welding this file already records, pointed at
     * something worse than a long intake.
     *
     * So the budget changes what the agent SAYS and nothing about who we
     * connect. `directorAskBudget.test.ts` fails if these are collapsed.
     */
    const intakeIncomplete = stillUnset.length > 0;
    const askBudgetSpent = stillUnset.filter(
      (field) => (state.askCounts?.[field] ?? 0) >= askBudgetFor(field),
    );
    // v313: who the new request is about, asked once, ahead of anything else.
    const askWhoTheNewRequestIsAbout =
      Boolean(state.anotherRequestOpen) && !state.anotherRequestNameAsked && !isPatient && aboutAPatient && !headedForAPerson;
    const missing = askableNow.find(
      (field) => !askWhoTheNewRequestIsAbout && (state.askCounts?.[field] ?? 0) < askBudgetFor(field),
    ) ?? (askWhoTheNewRequestIsAbout ? ('patientFirstName' as const) : undefined);

    let disposition = purpose?.defaultDisposition;
    if (state.callPurpose === 'pharmaceutical_representative' && this.options.pharmaHandoffEnabled) {
      disposition = 'HAND_OFF';
    }
    if (purpose?.containsPhi && disposition === 'AUTOMATE' && state.verificationStatus === 'failed') disposition = 'CREATE_TASK';
    const handoffFailed = state.handoffStatus && state.handoffStatus !== 'CONNECTED';
    if (handoffFailed) disposition = 'CREATE_TASK';
    const source = purpose?.authoritativeSource;
    const retryExhausted = source ? (state.toolFailures[source] ?? 0) >= 2 : false;
    if (retryExhausted) disposition = 'CREATE_TASK';
    // LUNCH CLOSURE, 12:00-13:00 Pacific weekdays (operator directive
    // 2026-08-06): the desk is unstaffed, so a transfer can only ring out
    // while the caller holds. Downgraded HERE, in the director, rather than
    // only at the dial — the prompt tells the agent that the director decides
    // handoff eligibility, so turning it off here means the agent offers a
    // callback instead of promising "one moment while I connect you" and then
    // failing. handoffPolicy refuses the dial too, as the backstop.
    //
    // Administrative PCP traffic only. The clinical/urgent path does not pass
    // through this director and is deliberately never gated on lunch.
    const lunchClosure = lunchClosureNow;
    if (lunchClosure && disposition === 'HAND_OFF') disposition = 'CREATE_TASK';

    const phiDisclosureAllowed = Boolean(purpose && (!purpose.containsPhi || state.verificationStatus !== 'failed'));
    const authoritativeToolAllowed = Boolean(source && !retryExhausted && (!purpose?.containsPhi || state.verificationStatus !== 'failed'));
    // An explicit ask for a person is eligible on its own: no purpose
    // required, no completed intake required. Lunch closure and a previously
    // failed handoff still apply — those are about whether anyone can pick up.
    //
    // NOT for a patient, however plainly they ask. The destination is the PCP
    // queue — staffed to talk to clinics — and dialling a patient into it is
    // worse than the honest answer that this line will take a message and the
    // right team will call back. 117 of 419 callers asked for a person on this
    // line, and a large share of them were patients.
    const askedForAPerson = Boolean(state.callerRequestedHuman) && !isPatient;
    /**
     * WHERE THIS GRANT LEADS, and the deadlock it caused on 2026-08-14.
     *
     * An explicit ask from a professional grants HAND_OFF whatever the purpose
     * — operator directive, and deliberately so: "the staffer who picks up
     * collects what they need."
     *
     * But the purpose's own allowedDispositions still gate the TICKET. On the
     * operator's test call CA62a1245d that combination locked every exit:
     *
     *   handoff_to_pcp  -> durable_ticket_required_before_handoff
     *   create_pcp_task -> disposition_not_allowed: HAND_OFF is not allowed
     *                      for PCP purpose check_patient_scheduled
     *   terminate_call  -> durable_disposition_required   (x4)
     *
     * 188 seconds, no ticket, no transfer, and the agent could not even hang
     * up. Each guard was individually correct; together they had no floor.
     *
     * The grant stays (it is the ruling). What changed is downstream: the
     * durable ticket a handoff files is no longer rejected for carrying the
     * disposition the director just granted, and mayTerminate below no longer
     * demands that a recorded disposition still match a recomputed one.
     */
    const transferOnAsk = !isPatient && !handoffFailed && !lunchClosure;
    const eligibleByAsk = askedForAPerson && transferOnAsk;
    if (eligibleByAsk && disposition !== 'HAND_OFF') disposition = 'HAND_OFF';
    /**
     * A PATIENT IS NEVER DIALLED INTO THE PCP QUEUE — on either branch.
     *
     * `eligibleByAsk` has carried `&& !isPatient` since it was written. This
     * branch did not, and it did not need to while `isPatient` was false for
     * everyone whose purpose was not literally `patient_caller`: the long
     * professional field list guaranteed `missing` was truthy, so the branch
     * could not fire.
     *
     * Widening isPatient with `callerIsThePatient` (third review pass) removed
     * that accident. A self-identified patient on a HAND_OFF purpose now
     * completes the SHORT list, `missing` becomes undefined, and this branch
     * flips true — dialling them into a queue staffed to talk to clinics,
     * which the note on `patient_caller` in policy.ts exists to prevent.
     *
     * Caught on the fifth review pass by running the director rather than
     * reading it: `{callerIsThePatient, callerName, callbackNumber,
     * callPurpose:'reschedule_appointment'}` returned handoffEligible true
     * where the parent commit returned false.
     */
    const handoffEligible =
      eligibleByAsk || Boolean(!isPatient && purpose && disposition === 'HAND_OFF' && !intakeIncomplete && !handoffFailed);

    return {
      nextQuestion: missing
        ? {
            field: missing,
            prompt:
              (missing === 'recordsDeliveryDestination' && state.recordsDeliveryMethod
                ? DESTINATION_PROMPTS[state.recordsDeliveryMethod]
                : undefined)
              ?? (missing === 'patientDob' ? dobPromptFor(state) : undefined)
              ?? (missing === 'patientLastName' && isPatient && state.callerIsThePatient === true
                ? OWN_LAST_NAME_PROMPT
                : undefined)
              ?? (askWhoTheNewRequestIsAbout ? NEXT_REQUEST_PATIENT_PROMPT : undefined)
              ?? PROMPTS[missing]
              ?? `Please provide ${String(missing)}.`,
          }
        : undefined,
      /**
       * Fields we have stopped asking for. Field NAMES only — no caller data —
       * so it is safe on the ticket and in `tool_timeline`, and it is what
       * makes "the line got stuck on a question" countable from SQL. The tool
       * ceiling's own stops are console-only and uncountable; this one is not
       * repeating that.
       */
      askBudgetSpent: askBudgetSpent.length ? askBudgetSpent.map(String) : undefined,
      intakeMissing: stillUnset.map(String),
      disposition,
      phiDisclosureAllowed,
      authoritativeToolAllowed,
      handoffEligible,
      mustCreateFallbackTicket: Boolean(handoffFailed),
      transferOnAsk,
      transferClosed: Boolean(handoffFailed) || lunchClosure,
      /**
       * A RECORDED DISPOSITION IS ENOUGH. It no longer has to be the one the
       * director happens to compute at this instant.
       *
       * The old rule was `dispositionRecorded === disposition`, which reads as
       * "we did the thing we currently intend". But `disposition` is
       * recomputed every turn from live state, so anything that moves it after
       * a disposition is recorded — a late "can I speak to someone", a purpose
       * reclassification — retroactively invalidates a record that is already
       * durable, and the call can never be ended.
       *
       * That is what CA62a1245d hit: terminate_call refused four times on a
       * call where work HAD been recorded. The caller sat through it.
       *
       * The guarantee this check exists to give is "no PCP call ends without a
       * durable record of what happened". A recorded disposition satisfies
       * that, whatever the director would choose now. Belt and braces with the
       * fix above: that one stops the mismatch arising, this one stops any
       * future mismatch trapping a live caller.
       */
      // v204: a caller who was asked what they need and still stated no
      // request may be let go with nothing filed, by ruling.
      mayTerminate: Boolean(state.dispositionRecorded) || Boolean(state.requestNotStatedSpent),
    };
  }
}

export const pcpDirector = new PcpDirector({
  pharmaHandoffEnabled: process.env.PCP_PHARMA_HANDOFF_ENABLED === 'true',
});

/**
 * Deploy marker — printed once when this module loads.
 *
 * `callPurpose` moving to the front of both intake orders is the fix for the
 * refusal storm that took this line off the air: over 2026-08-06/07,
 * `handoff_to_pcp` was called 230 times and refused 199 (86.5%), 148 of them on
 * `call_purpose_required`, with another 34 across `create_pcp_task` and
 * `lookup_patient_appointments`. `record_pcp_intake` itself refused nothing —
 * the intake worked, and everything downstream of it was blocked.
 *
 * That fix is invisible from the outside: a build without it answers the phone
 * and sounds normal for one turn. Wayne republishes by pulling on Replit, and a
 * failed pull looks exactly like a failed fix (2026-08-11, a GitHub rate limit
 * at 00:34 cost a whole round of analysis on stale code).
 *
 * So this prints the order it actually resolved, not a version string. If the
 * line reads `callPurpose` first, the fix is live. If it reads `callerName`
 * first, the build is stale and no call on it proves anything.
 */
console.log(
  `[PcpDirector] intake order — professional: ${PROFESSIONAL_FIELDS.join(' -> ')}; ` +
    `patient: ${PATIENT_INTAKE_ORDER.join(' -> ')}`,
);
