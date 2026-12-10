import { ticketIdentityFields } from '../tools/ticketIdentity';
import { negatesADate, readDobQuietly, rejectsADate, wordedAnswerIsRejected } from '../tools/dobParts';
/**
 * RUNNING THE SWEEP AT TEARDOWN — the last thing that happens to a call.
 *
 * `requestSweep.ts` decides. This files. They are separate so the decision can
 * be tested without a network and the backfill can reuse the same decision
 * over calls that are already over.
 *
 * WHY THIS EXISTS AT ALL, restated because it keeps being forgotten:
 * ten calls on the afternoon of 2026-09-03 ended with a complete request in
 * the transcript and no ticket anywhere. Each was stopped by a different gate
 * — an ambiguous lookup, a hangup, a date of birth the caller had already
 * said. Arguing with the gates one at a time is how the fortnight went. This
 * is the floor underneath all of them: if the caller made a request and
 * nothing was filed, file what they said.
 *
 * FIVE RULES IT HOLDS TO
 *
 * 1. It never throws. Teardown must complete whatever happens here — losing
 *    the call record to a sweep failure would be worse than the loss it is
 *    fixing.
 * 2. It runs AFTER the call_logs write, never instead of it.
 * 3. It files on the queue the call arrived on and nowhere else. The queue is
 *    the classification (operator, 2026-08-11).
 * 4. No name, no ticket (operator, 2026-09-03) — the identity comes from the
 *    record `lookup_patient` verified, never from reading the transcript.
 *    EXCEPT on the records lane (operator, 2026-09-27): there an unnamed
 *    request files with a staff note, because an unlogged access request is
 *    the failure the department's Corrective Action Plan polices.
 * 5. Its log lines carry a lane, a call reference and a skip reason. Never a
 *    name, never a number, never the transcript.
 */
import {
  decideSweep,
  buildSweptTicket,
  reasonCapturedOnTheCall,
  sweepMarker,
  CALLER_DOB_NOTE,
  SWEPT_TICKET_DESCRIPTION,
  THE_NUMBER_NAMES_NOBODY_ON,
  type SweepInput,
  type SweepSkipReason,
} from "./requestSweep";
import type { VoiceCallRecord } from "./mediaStreamBridge";
import type { CreateTicketParams } from '../../server/services/ticketingApiClient';
import { unconfirmedCandidateFor, verifiedClinicHitFor, verifiedIdentityFor } from "../tools/verifiedIdentity";
import { callFactNoted, PATIENT_NAME_ASKED_FACT } from "../tools/gateAttempts";
import { callerSaidTheName } from "./callerSaidTheName";
import { statedNameFor } from "../tools/statedName";
import { askModelForThePatientName, nameFromTheRecording, type NameAsker } from "./nameFromTheRecording";

import { askModelForTheRequest, readTheRequest, type RequestAsker, type RequestReading } from "./requestFromTheRecording";
import { logSweepRequestReading, type SweepReadingNote } from "./sweepReadingTelemetry";

/** Reads nothing — the default for any caller that did not choose the model. */
const noNameFromTheRecording: NameAsker = async () => null;
/** v201: reads nothing — the default, so no test that calls `runRequestSweep` directly reaches the network. */
const noRequestFromTheRecording: RequestAsker = async () => null;
const noReadingNote: SweepReadingNote = () => undefined;

/**
 * v288, APPROVED BY THE OPERATOR 2026-12-02: THE LANES WHOSE SWEEP FILES ONLY A
 * REQUEST. On these, when nothing was drafted, no reason was captured and the
 * request reader answers that the caller asked nothing, the swept ticket would
 * be the bare placeholder ("reason not captured"), and the sweep files nothing.
 * The rule the operator gave the PCP line (v204) and the after-hours floor
 * (v276). Records is not here: the Medical Records CAP SOP requires every
 * access request logged, and a swept records request opens a case (v203).
 */
export const SWEEP_FILES_ONLY_A_REQUEST_LANES: ReadonlySet<string> = new Set(["optical", "surgery", "tech", "billing", "research"]);
/** v313: lanes where a written request the call already answered files nothing (see the sweep below). */
export const WRITTEN_ANSWER_LANES: ReadonlySet<string> = new Set(["optical", "surgery", "records"]);

/**
 * The revert lever, read at teardown so it needs no deploy: set to `1`,
 * `true` or `on` and the queue sweep files exactly as it did before v288.
 */
export const SWEEP_FILES_WITHOUT_A_REQUEST_ENV = "REQUEST_SWEEP_FILES_WITHOUT_A_REQUEST";

export function sweepFilesWithoutARequest(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|on)$/i.test((env[SWEEP_FILES_WITHOUT_A_REQUEST_ENV] ?? "").trim());
}
import { draftedRequestFor } from "../tools/draftedRequest";
import { recordsWorkToLog, recordsAskKind, withoutRecordsSubjects } from "../tools/recordsAsk";
import { assessUrgentSymptom } from "../services/urgentSymptomOnLine";
import {
  agentReadAHeldAppointment, asksForAChange, asksOnlyAboutHeldAppointment, callerWillCallTheOffice, heldAppointmentsFor, heldVisitFitsTheAsk, visitsTheAskCanMean,
  namedDatesAreHeld,
} from "../tools/heldAppointmentAsk";
import { dobAnywhereInCall, isAboutTheBirthday } from "../tools/spokenDob";
import { SWEEP_FILES_WITHOUT_DOB } from "../config/surgeryIntakeRules";
import { missingIntake, sweepRequiresComplete } from "./sweepCompleteness";
import { readCallback, wasRejected } from "../tools/spokenCallback";
import { CALLBACK_NOTE_PREFIX, PHONE_NOT_PROVIDED, REJECTED_NUMBER_NOTE } from "../tools/callbackConfirm";
import { URGENT_NON_TRANSFER_FILING } from "../config/urgentSymptomList";
import { RESEARCH_ROLE_VALUE, RESEARCH_ALERT_LINE, RESEARCH_ALERT_KEY_SUFFIX, isSideEffectReport } from "../tools/researchTaxonomy";
import { callValue } from "../tools/gateAttempts";

const CALLER_LINE = "CALLER: ";
/** Optical Support, which routes by office (v253: a tech eyewear request files there too). */
const OPTICAL_DEPARTMENT_ID = 1;

/**
 * v237: THE DATE OF BIRTH THE CALLER GAVE, UNLESS THEY TOOK IT BACK.
 *
 * The caller's answer to a date-of-birth ask, as the filing tools' reader
 * reads it (`dobFromCallerAnswer`), and nothing when the caller denies or
 * corrects it afterwards (`rejectsADate`, `negatesADate`: "That's wrong.",
 * "No, that is wrong, let me check.", "Sorry, I meant…", "It's not…"),
 * either anywhere in the answering turn (`theAnsweringTurnTakesItBack`,
 * github-actions reviews of #480, heads `a8cd12a0` and `74e5e3dd`) or in any
 * later caller line (github-actions P2 on #480, head `18c99236`). The reader keeps a date the caller rejects with
 * no new one; the sweep would then file a date the caller said was wrong
 * where `main` filed none. The guard is coarse on purpose: over the 14 days to
 * 2026-11-14, 43 swept no-date-of-birth calls had an answer to the ask, none
 * of them had the caller reject the date afterwards, and 14 or 15 had a "no"
 * or a "not" about something else (another name, a spelling, the doctor, "for
 * someone else?"), which now carry no date either. Reading nothing is the
 * safe side; none of the 6 corpus rescues is lost.
 *
 * The answering turn is the last caller line at which the reader's answer
 * became this date, or whose own words read as it (a caller asked again who
 * gives the same date has answered again). The reader's answer changes only
 * at a caller line, so a date it reads always has one.
 */
export function callerDobToCarry(lines: readonly string[]): string | undefined {
  // v303: the ask-window answer, else a date the caller called their birthday
  // or said alone after the agent named the date of birth (spokenDob.ts).
  const said = dobAnywhereInCall(lines);
  if (!said) return undefined;
  let answeredAt = -1;
  let before: string | undefined;
  lines.forEach((line, k) => {
    const now = dobAnywhereInCall(lines.slice(0, k + 1));
    if (line.startsWith(CALLER_LINE) && now === said) {
      const own = readDobQuietly(line.slice(CALLER_LINE.length));
      if (before !== said || (own && `${own.year}-${own.month}-${own.day}` === said)) answeredAt = k;
    }
    before = now;
  });
  if (theAnsweringTurnTakesItBack((lines[answeredAt] ?? "").slice(CALLER_LINE.length))) return undefined;
  /**
   * v303: ONLY A LATER LINE ABOUT THE BIRTHDAY CAN TAKE IT BACK. Any "no" or
   * "not" in any later caller line used to, and that dropped 20 of the 31
   * spoken dates this window lost: "No, they are too far." after a question
   * about an office, "Not the patient.", "I don't know the doctor." A denial
   * counts when it answers an agent line about the date of birth, says a date
   * of its own, or names the birthday (`isAboutTheBirthday`). The reader's own
   * clearing ("it is not June third", "that is not my birthday") is unchanged.
   */
  const takenBack = lines.slice(answeredAt + 1).some((line, k) => {
    if (!line.startsWith(CALLER_LINE)) return false;
    return deniesOrCorrects(line.slice(CALLER_LINE.length)) && isAboutTheBirthday(lines, answeredAt + 1 + k);
  });
  return takenBack ? undefined : said;
}

function deniesOrCorrects(uttered: string): boolean {
  return rejectsADate(uttered) || negatesADate(uttered);
}

/**
 * v237: ANY DENIAL IN THE ANSWERING TURN (github-actions reviews of #480,
 * heads `a8cd12a0` and `74e5e3dd`). "March 3, 1950. That's wrong, let me
 * check." and "March 3, 1950 but that's wrong." are one caller turn each, and
 * the reader keeps the date. The answering turn is read with the rule v206's
 * worded parser already uses (`wordedAnswerIsRejected`): any rejection,
 * negation or correction word anywhere in it takes the date back, and the one
 * exception is a leading "No," set off by punctuation, which answers the
 * question before it ("No, it is March 4, 1950."). So "Sorry, I meant March
 * 4, 1950." carries nothing either, which is the safe side: over the 14 days
 * to 2026-11-14, 2 of the 43 answering turns carried such a word, both
 * already taken back by a later line, and none of the 6 corpus rescues did.
 */
function theAnsweringTurnTakesItBack(uttered: string): boolean {
  return wordedAnswerIsRejected(uttered);
}
import { findByPhone } from "../services/patientVerification";

/**
 * v182: WHO THE CALLING NUMBER BELONGS TO, when it is exactly one person.
 *
 * Operator ruling, 2026-10-29: "we should not be filing nameless tickets but
 * we also need to make sure that we did not get the name in transcripts nor
 * did we match the phone number to a patient on lookup." v171 built the half
 * where the caller said the record's name, v180 the half where a name is in
 * the transcript; this is the phone-match half, approved as filed on
 * 2026-11-06 ("going with proposed changes").
 *
 * ONE PERSON, NEVER A PICK (standing instruction 6). `findByPhone` answers
 * `verified` only when the number belongs to one person in `patients_master`,
 * or to one person charted twice (v179); several people on the number answer
 * `ambiguous` and nothing files, exactly as before. The pre-context candidate
 * is NOT used for this: the service's `matched` flag is not a uniqueness
 * promise (17 of 38 named numbers on 2026-09-11 held two or three people), and
 * the corpus call this was written for is one of those.
 *
 * The default reads nothing, so no test that calls `runRequestSweep` directly
 * can reach the person base; production passes `lookUpTheCallingNumber`.
 */
export type NumberLookup = (
  phone: string | undefined,
) => Promise<{ firstName: string; lastName: string } | null>;
export const noNumberLookup: NumberLookup = async () => null;
export const lookUpTheCallingNumber: NumberLookup = async (phone) => {
  const res = await findByPhone(phone);
  if (!res.verified || !res.patient) return null;
  const firstName = res.patient.firstName.trim();
  const lastName = res.patient.lastName.trim();
  return firstName && lastName ? { firstName, lastName } : null;
};

export interface SweepOutcome {
  filed: boolean;
  /** Present when nothing was filed — why, in the decision's own words. */
  reason?: SweepSkipReason | "no-dob" | "incomplete-intake" | "no-request-read" | "answered-on-the-call" | "create-failed" | "threw";
  ticketNumber?: string;
}

/** The POST, injected so a test proves the payload without a network. */
type SweepTicket = ReturnType<typeof buildSweptTicket> & Pick<CreateTicketParams,
  'validatedPatient' | 'patientBirthYear' | 'patientBirthMonth' | 'patientBirthDay' | 'locationOfLastVisit' | 'locationSource'>;
export type SweepFiler = (ticket: SweepTicket) => Promise<{
  success: boolean;
  ticketNumber?: string;
  /** Durably queued in the outbox; a number will follow from the retry worker. */
  queued?: boolean;
  error?: string;
}>;

/**
 * The real filer. Goes through `createTicketDurable` exactly as the agents'
 * own tools do, so a swept request inherits the outbox: if the ticketing app
 * is down at teardown the request is captured and the worker retries it,
 * rather than being lost a second time by the thing built to stop it being
 * lost once.
 *
 * Imported lazily. This module is reached from the runtime's teardown path and
 * the outbox pulls in the database; a test that never files must not need a
 * DATABASE_URL.
 */
const fileOnce: SweepFiler = async (ticket) => {
  const { createTeardownTicket } = await import("../services/teardownTicketFiling");
  const res = await createTeardownTicket({
    ...(ticket.validatedPatient ? { validatedPatient: ticket.validatedPatient } : {}),
    ...(ticket.patientBirthYear ? { patientBirthYear: ticket.patientBirthYear, patientBirthMonth: ticket.patientBirthMonth, patientBirthDay: ticket.patientBirthDay } : {}),
    ...(ticket.locationOfLastVisit ? { locationOfLastVisit: ticket.locationOfLastVisit, locationSource: ticket.locationSource } : {}),
    departmentId: ticket.departmentId,
    requestTypeId: ticket.requestTypeId,
    requestReasonId: ticket.requestReasonId,
    // Absent on an unnamed records-lane request: the app treats a missing name
    // as missing and a blank one as a name.
    ...(ticket.patientFirstName ? { patientFirstName: ticket.patientFirstName } : {}),
    ...(ticket.patientLastName ? { patientLastName: ticket.patientLastName } : {}),
    patientPhone: ticket.patientPhone,
    preferredContactMethod: "phone",
    description: ticket.description,
    priority: ticket.priority,
    callData: {
      agentUsed: ticket.slug,
      callSid: ticket.callSid,
      // Staff-only, and the ONLY place the recovery annotation appears. The
      // description is a patient-facing SMS body (BACKEND_HANDOFF section 6).
      transcript: ticket.staffNote,
    },
    idempotencyKey: ticket.idempotencyKey,
    // Optical and surgery only, decided in buildSweptTicket. Without it the
    // app refuses a swept request for an office or a surgeon nobody is left
    // to give — 87 of 92 on those two queues, 2026-09-28..10-08.
    ...(ticket.routingAskExhausted ? { routingAskExhausted: true } : {}),
  },
  /**
   * The placeholder the default filer would send after a refusal goes into the
   * outbox beside a drafted description, so a refusal that arrives on the
   * worker's replay after an outage files it too, instead of dead-lettering
   * the request (v205). A placeholder description carries none: the outbox
   * stores a fallback only when it differs from the description.
   */
  { refusalFallbackDescription: SWEPT_TICKET_DESCRIPTION });
  /**
   * A QUEUED REQUEST IS A RECOVERED REQUEST.
   *
   * When the ticketing API is down but the outbox write succeeded,
   * `createTicketDurable` answers `success: false, queued: true` — there is
   * no ticket number YET, and the payload is durably persisted for the retry
   * worker. Reading only the ticket number called that a failure and logged
   * that a recovered request could not be filed, which corrupts the sweep's
   * counts and its outage diagnostics at precisely the moment an outage is
   * the thing being diagnosed (Codex, PR #268 round 6).
   *
   * The distinction is kept rather than flattened: `ticketNumber` is still
   * absent, so nothing downstream can read a number that does not exist.
   */
  const queued = (res as { queued?: boolean }).queued === true;
  return {
    success: Boolean((res.success && res.ticketNumber) || queued),
    ...(res.ticketNumber ? { ticketNumber: res.ticketNumber } : {}),
    ...(queued && !res.ticketNumber ? { queued: true } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
};

/**
 * A drafted description can be refused (or re-routed and then refused) by the
 * app where the placeholder never is — e.g. a nameless records call whose
 * draft names an appointment. Refused outright (not queued), the sweep files
 * once more with the placeholder, so v166 never loses a request the old
 * placeholder-only sweep would have filed. (Codex, PR #420.)
 */
const defaultFiler: SweepFiler = async (ticket) => {
  const first = await fileOnce(ticket);
  if (first.success || first.queued) return first;
  if (ticket.description === SWEPT_TICKET_DESCRIPTION) return first;
  return fileOnce({
    ...ticket,
    // Same idempotency key: a re-run sweep must not create a second ticket. (Codex, PR #420.)
    description: SWEPT_TICKET_DESCRIPTION,
  });
};

/**
 * NO DATE OF BIRTH IS REQUIRED.
 *
 * Traced 2026-09-03: `/api/voice-agent/create-ticket` validates
 * `patientBirthMonth/Day/Year` as OPTIONAL. Every `missingFields:
 * ["date_of_birth"]` refusal in that day's logs came from OUR OWN tools.
 * A certain identity's chart date of birth is carried when held, and
 * otherwise the date the caller said (v237). A swept ticket still files
 * without one, and the request survives
 * a gate that was never the server's — which is the single largest reason
 * these requests were lost.
 */
export async function runRequestSweep(
  record: VoiceCallRecord,
  file: SweepFiler = defaultFiler,
  /**
   * v180: who reads the patient's name out of the transcript. The default reads
   * nothing; production passes the model through `runProductionSweep`, so no
   * test that calls this directly can reach the network.
   */
  askName: NameAsker = noNameFromTheRecording,
  /** v182: who the calling number belongs to. The default reads nothing. */
  lookupNumber: NumberLookup = noNumberLookup,
  /**
   * v201: who reads what the caller asked for out of the transcript, when the
   * model wrote nothing down. The default reads nothing; production passes
   * the model through `runProductionSweep`.
   */
  askRequest: RequestAsker = noRequestFromTheRecording,
  /**
   * v288: where the request reader's verdict goes (`request` / `none` /
   * `unavailable`, and whether the sweep filed), so it
   * is countable in SQL. The default writes nothing; production writes one
   * PHI-free `call_events` row.
   */
  noteReading: SweepReadingNote = noReadingNote,
): Promise<SweepOutcome> {
  try {
    const identity = verifiedIdentityFor(record.callSid);
    // A certain match wins. Without one, the name the caller gave, as the
    // agent's own tools received it (operator ruling 2026-10-29).
    const stated = identity ? undefined : statedNameFor(record.callSid);
    // v168, the other half of that ruling: the person the calling number
    // belongs to, when the caller SAID both halves of that name on the call.
    // Never on its own — an unconfirmed candidate is not an identity.
    const candidate = identity || stated ? undefined : unconfirmedCandidateFor(record.callSid);
    const spoken =
      candidate && callerSaidTheName(record.transcript, candidate.firstName, candidate.lastName)
        ? candidate
        : undefined;
    if (spoken) {
      console.info(
        `[REQUEST SWEEP] ${record.slug}: the caller said the name the calling number belongs to — ` +
          `filing under it, unconfirmed (${record.callSid})`,
      );
    }
    const drafted = draftedRequestFor(record.callSid);
    let input: SweepInput = {
      callSid: record.callSid,
      slug: record.slug,
      callerPhone: record.callerPhone,
      transcript: record.transcript,
      toolEvents: record.toolEvents.map((e) => ({
        name: e.name,
        succeeded: e.succeeded,
        ...(e.foundOpenTicket === undefined ? {} : { foundOpenTicket: e.foundOpenTicket }),
        ...(typeof e.requestReasonId === "number" ? { requestReasonId: e.requestReasonId } : {}),
      })),
      ...(record.summary?.trim() ? { summary: record.summary.trim() } : {}),
      // v166: what the model wrote as the request on a classify or filing
      // tool, refused or not — the reason the swept ticket used to lose.
      ...(drafted ? { draftedRequest: drafted } : {}),
      /**
       * Still false, and still for the reason below — but the evidence that
       * DOES matter now travels in `toolEvents`, where `decideSweep` reads a
       * successful `check_open_tickets` and skips as "status-check".
       *
       * This flag means "a filing tool put a ticket on this call". A patient
       * can have a ticket from last week and a new problem today, so an old
       * ticket existing is not that, and the `call-<sid>` idempotency key
       * already collapses a genuine race with the agent's own filing.
       */
      ticketAlreadyFiled: false,
      ...(identity
        ? { verifiedName: { firstName: identity.firstName, lastName: identity.lastName } }
        : stated
          ? { verifiedName: { firstName: stated.firstName, lastName: stated.lastName }, nameSource: "stated" as const }
          : spoken
            ? { verifiedName: { firstName: spoken.firstName, lastName: spoken.lastName }, nameSource: "spoken" as const }
            : {}),
    };

    let decision = decideSweep(input);
    /**
     * v180: NO NAME, SO READ IT FROM THE RECORDING. Operator, 2026-10-29: "make
     * sure that we did not get the name in transcripts". Only here, where the
     * request would otherwise be dropped for want of a name; a model reads the
     * patient's name and the code files under it only if the caller said it as
     * one name in one of their turns. Re-decided with that name, so a caller who said nothing but
     * their name is still `identity-only`.
     */
    if (!decision.file && decision.reason === "no-name") {
      const heard = await nameFromTheRecording(record.transcript, askName);
      if (heard) {
        input = { ...input, verifiedName: heard, nameSource: "heard" };
        decision = decideSweep(input);
        if (decision.file) {
          console.info(
            `[REQUEST SWEEP] ${record.slug}: no name was captured on the call — filing under the ` +
              `patient name the caller said, read from the recording (${record.callSid})`,
          );
        }
      }
    }
    /**
     * v182: STILL NO NAME, SO ASK WHO THE NUMBER BELONGS TO. Last, after every
     * name the call itself carried: a caller who named a patient identifies
     * that patient, even from another person's phone. Only a number that
     * belongs to one person files; the ticket says the name came from the
     * number and is not confirmed. A lookup that fails files nothing.
     */
    // 2026-12-04 (Codex P2 x2 on #551): the records tool asked for the
    // patient's name and the call still has none. The calling number must not
    // name one for them — an office or a relative may call from a number
    // linked to a single patient who is not the one they mean. Wayne: "if the
    // agent is asking and a name is not provided, no ticket or case".
    const nameRefusedOnTheCall =
      THE_NUMBER_NAMES_NOBODY_ON.has(record.slug) || callFactNoted(record.callSid, PATIENT_NAME_ASKED_FACT);
    if (!decision.file && decision.reason === "no-name" && nameRefusedOnTheCall) {
      console.info(
        `[REQUEST SWEEP] ${record.slug}: no patient name on a lane where the calling number never names one — the calling ` +
          `number is not used, nothing filed (${record.callSid})`,
      );
    }
    if (!decision.file && decision.reason === "no-name" && !nameRefusedOnTheCall) {
      const owner = await lookupNumber(record.callerPhone).catch(() => null);
      if (owner) {
        input = { ...input, verifiedName: owner, nameSource: "number" };
        decision = decideSweep(input);
        if (decision.file) {
          console.info(
            `[REQUEST SWEEP] ${record.slug}: no patient name was said — the calling number belongs to ` +
              `one patient on file; filing under that record, unconfirmed (${record.callSid})`,
          );
        }
      }
    }
    /**
     * v201: THE RECORDS LANE GETS THE HEARD NAME TOO. That lane files without a
     * name (operator, 2026-09-27), so it never skips as `no-name` and the v180
     * reader above never ran for it: of 65 nameless high-priority Medical
     * Records tickets in the 14 days to 2026-11-10, 64 were this sweep's. Same
     * reader, same same-turn check, same staff note, no date of birth, office
     * or validated patient. Only where nobody established a name on the call
     * (no certain match, no tool-received or spoken name). A re-decision that
     * would NOT file (the caller said only that name) keeps the nameless
     * filing: a name must never cost a records request its ticket.
     */
    if (decision.file && !decision.firstName && !decision.lastName && !input.verifiedName) {
      const heard = await nameFromTheRecording(record.transcript, askName);
      if (heard) {
        const named: SweepInput = { ...input, verifiedName: heard, nameSource: "heard" };
        const redecided = decideSweep(named);
        if (redecided.file) {
          input = named;
          decision = redecided;
          console.info(
            `[REQUEST SWEEP] ${record.slug}: no name was captured on the call — filing under the ` +
              `patient name the caller said, read from the recording (${record.callSid})`,
          );
        }
      }
    }
    /**
     * v312: AN ANONYMOUS RESEARCH CALLER WHO REPORTED A SIDE EFFECT IS NEVER
     * DROPPED FOR WANT OF A NAME. When the transcript's own words miss the
     * keyword rules, the request reader (the model reading the recording) may
     * still call it a side effect; if so the sweep files it (Codex, v312).
     */
    let sideEffectReading: RequestReading | undefined;
    if (!decision.file && decision.reason === "no-name" && record.slug === "research") {
      const heldNames = [
        identity?.firstName, identity?.lastName, stated?.firstName, stated?.lastName, spoken?.firstName, spoken?.lastName,
        unconfirmedCandidateFor(record.callSid)?.firstName, unconfirmedCandidateFor(record.callSid)?.lastName,
      ].filter((n): n is string => typeof n === "string" && n.trim().length > 0);
      const reading: RequestReading = await readTheRequest(record.transcript, askRequest, heldNames, record.callSid);
      if (reading.kind === "request" && reading.sentence && isSideEffectReport(reading.sentence)) {
        input = { ...input, requestFromRecording: reading.sentence };
        sideEffectReading = reading;
        decision = decideSweep(input);
      }
    }
    if (!decision.file) {
      /**
       * A SKIP IS LOGGED TOO, and only "no-name" loudly.
       *
       * The other reasons are the sweep working: a lane it does not cover, a
       * request already filed, a caller who said nothing. "no-name" is the one
       * where a real request existed and the operator's ruling stopped it —
       * those callers are not lost, they surface on the callback list, and the
       * rate is the evidence for whether that ruling needs revisiting.
       */
      if (decision.reason === "no-name") {
        console.warn(
          `[REQUEST SWEEP] ${record.slug}: a request was made and nobody was identified — ` +
            `not filed, needs a callback (${record.callSid})`,
        );
      } else {
        console.info(
          `[REQUEST SWEEP] ${record.slug}: nothing to recover — ${decision.reason} (${record.callSid})`,
        );
      }
      return { filed: false, reason: decision.reason };
    }

    /**
     * v313: THE AGENT WROTE A REQUEST DOWN, AND THE CALL STILL ANSWERED IT.
     * v290 (and v313 for records) skip an answered question only when nothing
     * was written down; the reader never runs once a classify or filing tool
     * carried the model's words, so these filed. Wayne, 2026-12-10: "when the
     * agent read the appointment, the caller was satisfied and nothing is left
     * to do, don't file." Two shapes, on optical, surgery and records:
     *   - the written request asks only about a visit on this call's schedule,
     *     every date it names is on it, and the agent said that visit's date
     *     out loud (VA-95375 shape, where the filing tool now declines);
     *   - the filing tool could not file, the agent gave the caller the
     *     office's own number, and the caller said they would call it
     *     (VA-79561, resolved by Wayne as handled on the call). Never for a
     *     change or a document (a cancellation the caller will "call back"
     *     to finish still files: VA-95022 shape).
     * Either way the reader must ALSO say answered, literally true, so a
     * caller who wanted anything more files. Never urgent, never with a ticket
     * filed (`decision.file` already says none was), and on records never
     * records work (CAP SOP, v203). The lever puts back the old rule.
     */
    const written = input.draftedRequest?.trim();
    if (written && WRITTEN_ANSWER_LANES.has(record.slug) && !sweepFilesWithoutARequest() &&
        !(record.slug === "records" && recordsWorkToLog(written)) &&
        buildSweptTicket(input, decision).priority !== "urgent") {
      const held = heldAppointmentsFor(record.callSid);
      const appointmentRead = asksOnlyAboutHeldAppointment(written) && namedDatesAreHeld(written, held) &&
        heldVisitFitsTheAsk(written, held) && agentReadAHeldAppointment(record.transcript, visitsTheAskCanMean(written, held));
      // Only after a filing tool tried and failed: a classify tool alone also
      // writes a request down (Codex P2 on #580).
      const filingFailed = (input.toolEvents ?? []).some((e) => /^file_[a-z]+_ticket$/.test(e.name) && !e.succeeded);
      // The hand-off skip is the records line's only (Wayne, 2026-12-10).
      const handedToTheOffice = record.slug === "records" && !appointmentRead && filingFailed && !asksForAChange(written) &&
        callerWillCallTheOffice(record.transcript);
      if (appointmentRead || handedToTheOffice) {
        const names = [decision.firstName, decision.lastName, identity?.firstName, identity?.lastName, stated?.firstName, stated?.lastName]
          .filter((n): n is string => typeof n === "string" && n.trim().length > 0);
        const reading: RequestReading = await readTheRequest(record.transcript, askRequest, names, record.callSid);
        // Codex P1 on #580: the reader's own sentence can name an urgent
        // symptom the written request left out; that call always files, urgent,
        // with the reader's words beside the written request. And a records ask
        // only the reader saw (P2) always files too.
        // An urgent symptom always wins over a records ask in the same
        // sentence (Wayne, 2026-12-10); on the records line only the condition
        // the records name as their subject is set aside (withoutRecordsSubjects).
        const readUrgent = reading.kind === "request" && !!reading.sentence &&
          assessUrgentSymptom({ texts: [record.slug === "records" ? withoutRecordsSubjects(reading.sentence) : reading.sentence] }).status === "urgent";
        const readRecords = reading.kind === "request" && !!reading.sentence &&
          (recordsAskKind(reading.sentence) !== null || (record.slug === "records" && recordsWorkToLog(reading.sentence)));
        // Either way the reader's words go on the ticket beside the written request.
        if ((readUrgent || readRecords) && reading.kind === "request") {
          input = { ...input, ...(readUrgent ? { urgentFromRecording: true } : {}),
            draftedRequest: `${written} ${reading.sentence}`.replace(/\s+/g, " ").trim() };
        }
        if (reading.kind === "request" && reading.answeredOnTheCall === true && !readUrgent && !readRecords) {
          noteReading(record, { verdict: "answered", filed: false });
          console.info(
            `[REQUEST SWEEP] ${record.slug}: not filed — ${appointmentRead ? "the agent read the appointment asked about" : "the caller will call the office"} ` +
              `and the reader says nothing is left (${record.callSid})`,
          );
          return { filed: false, reason: "answered-on-the-call" };
        }
      }
    }
    /**
     * v201: NOTHING WAS WRITTEN DOWN, SO READ WHAT THE CALLER ASKED FOR.
     * Operator, 2026-11-11: a ticket that says "reason not captured" leaves
     * staff calling back just to find out what the call was about. Only when
     * the model drafted nothing on the call — its own words win — and only once
     * the decision is to file. The sentence is checked against every patient
     * name this call holds, so none of them can reach the description.
     */
    if (!input.draftedRequest?.trim()) {
      const candidate = unconfirmedCandidateFor(record.callSid);
      const held = [
        decision.firstName, decision.lastName,
        identity?.firstName, identity?.lastName,
        stated?.firstName, stated?.lastName,
        candidate?.firstName, candidate?.lastName,
      ].filter((n): n is string => typeof n === "string" && n.trim().length > 0);
      const reading: RequestReading = sideEffectReading ?? (await readTheRequest(record.transcript, askRequest, held, record.callSid));
      const asked = reading.kind === "request" ? reading.sentence : undefined;
      /**
       * v288 (operator approved 2026-12-02): the reader said the caller asked nothing.
       * On optical, surgery and tech, with no reason captured either, the
       * ticket would carry only the placeholder, so nothing is filed. A reader
       * that could not run (`unavailable`) files as before: a request is never
       * dropped because the reader was down. The lever puts back the old rule.
       */
      /**
       * v290: AND A QUESTION THE AGENT ANSWERED ON THE CALL IS NOT A REQUEST.
       * Operator, 2026-11-26 (v276): "We shouldnt be filing tickets unless we
       * can identify the patient and there is a valid request." Measured, the
       * Daybooks of 2026-12-03 and 12-04: 18 optical, surgery and tech tickets
       * staff could not work because the agent had already answered the
       * caller (office hours, an address, an appointment read out and
       * confirmed) and the caller hung up content; every one was filed by
       * this sweep, none by the agent. The reader now says so, and only its
       * literal true counts, so a reader that is unsure files as before.
       */
      const answered = reading.kind === "request" && reading.answeredOnTheCall === true;
      const fileToolCalled = (input.toolEvents ?? []).some((e) => /^file_[a-z]+_ticket$/.test(e.name));
      // v313 (VA-79561): the filing tool could not file, the agent gave the
      // caller the office's number and the caller said they would call it.
      // A tool that tried is no longer proof something is left then; the
      // reader's literal true still decides, and a change or a document
      // always files.
      // Records line only (Wayne, 2026-12-10): not tech, optical or surgery.
      // Codex P1 on #580 (9a7e8b6): an urgent symptom only the reader heard
      // always files, urgent (Wayne, 2026-12-10: urgent wins, from any source).
      const readerUrgent = !!asked &&
        assessUrgentSymptom({ texts: [record.slug === "records" ? withoutRecordsSubjects(asked) : asked] }).status === "urgent";
      if (readerUrgent) input = { ...input, urgentFromRecording: true };
      const handedOff = record.slug === "records" && fileToolCalled && !asksForAChange(asked) && callerWillCallTheOffice(record.transcript);
      // A reason a tool captured on the call still files; a keyword label the
      // sweep derives from the caller's words afterwards ("surgery", "office")
      // does not outweigh the reader, or every answered surgery-time question
      // would file as a surgery callback.
      const skip =
        SWEEP_FILES_ONLY_A_REQUEST_LANES.has(record.slug) &&
        !sweepFilesWithoutARequest() &&
        (answered
          ? // Codex P2 on #552: a filing tool the agent called on the call
            // says there was a request; the sweep is its fallback, so it files.
            (!reasonCapturedOnTheCall(input) || handedOff) && (!fileToolCalled || handedOff)
          : reading.kind === "none" && buildSweptTicket(input, decision).description === SWEPT_TICKET_DESCRIPTION) &&
        // An urgent symptom in the caller's words is always filed (ai-bridge #124).
        // The reader's own sentence counts here too: a side effect only the
        // reader recognised is urgent, answered on the call or not (v312).
        !readerUrgent &&
        buildSweptTicket(asked ? { ...input, requestFromRecording: asked } : input, decision).priority !== "urgent";
      /**
       * v313 (VA-96102, CAca8eb9d6a1edb543d2a27cf0f077eb77): THE RECORDS LINE
       * TOO, FOR A QUESTION THAT IS NOT RECORDS WORK. The caller asked when
       * his next appointment was, the agent read it to him, he said "that'll
       * be all", and this sweep filed a high-priority callback the app sent to
       * the HVA Hub. v290 skipped answered questions on optical, surgery and
       * tech only, because the Medical Records CAP SOP logs every access
       * request (v203). That stands: a records ask, a correction or a
       * withdrawal still files, answered or not (`recordsWorkToLog`). Only an
       * answered question that is not records work (an appointment time, an
       * office's address or phone, the records fax number) files nothing.
       * Measured, swept records-line tickets 2026-11-10..12-10: 21 of 200
       * were questions answered on the call.
       */
      const recordsAnswered =
        record.slug === "records" &&
        answered &&
        !sweepFilesWithoutARequest() &&
        !recordsWorkToLog(asked) &&
        (!reasonCapturedOnTheCall(input) || handedOff) &&
        (!fileToolCalled || handedOff) &&
        !readerUrgent &&
        buildSweptTicket(asked ? { ...input, requestFromRecording: asked } : input, decision).priority !== "urgent";
      if (recordsAnswered) {
        noteReading(record, { verdict: "answered", filed: false });
        console.info(`[REQUEST SWEEP] records: not filed — an answered question that is not records work (${record.callSid})`);
        return { filed: false, reason: "answered-on-the-call" };
      }
      noteReading(record, { verdict: answered ? "answered" : reading.kind, filed: !skip });
      if (skip) {
        console.info(
          answered
            ? `[REQUEST SWEEP] ${record.slug}: not filed — the caller's question was answered on the call (${record.callSid})`
            : `[REQUEST SWEEP] ${record.slug}: not filed — no request read from the recording (${record.callSid})`,
        );
        return { filed: false, reason: answered ? "answered-on-the-call" : "no-request-read" };
      }
      if (asked) {
        input = { ...input, requestFromRecording: asked };
        console.info(
          `[REQUEST SWEEP] ${record.slug}: the model wrote no request down — the description is ` +
            `the request read from the recording (${record.callSid})`,
        );
      }
    }

    /**
     * v237: THE DATE OF BIRTH THE CALLER GAVE, read from the whole call by the
     * same reader the filing tools use (the caller's answer to a date-of-birth
     * ask; a date volunteered with no ask is not read), and dropped when the
     * caller denies or corrects anything after answering (`callerDobToCarry`).
     * `buildSweptTicket` carries it only under a name the caller gave
     * (`stated`, `spoken`, `heard`), with a staff note that it is not matched;
     * a certain identity has no such source and carries the chart's date
     * below, which always wins (RULE ZERO step 5).
     */
    const said = callerDobToCarry(record.transcript.split("\n"));
    if (said) input = { ...input, callerDob: said };
    console.info(sweepMarker(record.slug, record.callSid));
    const ticket: SweepTicket = buildSweptTicket(input, decision);
    if (identity) {
      const dob = readDobQuietly(identity.dateOfBirth ?? '');
      const fields = ticketIdentityFields(record.callSid, identity.firstName, identity.lastName);
      let office = identity.usualOffice;
      // Keyed on where the ticket files, not on the lane: since v253 a
      // tech-line eyewear request files in Optical too, and Optical routes by
      // office, so its carried history is filtered the same way (Codex P2 on
      // #499). On the optical lane this is the same test as before.
      if (ticket.departmentId === OPTICAL_DEPARTMENT_ID && fields.validatedPatient) {
        const { filterOpticalPatientLocations } = await import('../tools/acceptableLocation');
        // Use the live Optical path's facility rules on carried history too:
        // the receiver prefers joined appointments over the fallback office.
        const patient = await filterOpticalPatientLocations(fields.validatedPatient);
        fields.validatedPatient = patient;
        office = patient.nextAppointment?.location || patient.lastVisit?.location || patient.confirmedClinic;
      }
      Object.assign(ticket, fields,
        { ...(dob ? { patientBirthYear: dob.year, patientBirthMonth: dob.month, patientBirthDay: dob.day } : {}),
          ...(office ? { locationOfLastVisit: office, locationSource: 'history' } : {}) });
      // v303 (Codex P2 on #567): a certain identity whose chart holds no date has no
      // `nameSource`, so `buildSweptTicket` dropped the date the caller said. The chart
      // wins when it has one; when it has none, the caller's word goes on, marked as such.
      const spoken = !dob && said ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(said) : null;
      if (spoken) {
        Object.assign(ticket, { patientBirthYear: spoken[1], patientBirthMonth: spoken[2], patientBirthDay: spoken[3] });
        ticket.staffNote = `${ticket.staffNote ?? ''}\n${CALLER_DOB_NOTE}`;
      }
    }
    /**
     * v257: THE OFFICE THE CALLER CONFIRMED ON THE CALL. `resolve_location`
     * remembers it per call (`rememberConfirmedClinic`), and every in-call
     * filing tool carries it first, as the caller's own office, ahead of the
     * record's history (`prepareTicketIdentity`; v12: "an office the caller
     * names still always wins"). The sweep read only the record's history, so
     * a caller who named and confirmed Montebello and hung up before the agent
     * filed got a ticket with no office, or the record's usual one. Measured
     * 2026-11-14..21: 16 swept tickets on calls with a verified office; the
     * sweep sent that office on 1, no office on 8 and another office on 7. It
     * is carried with or without a certain identity, and outranks the history
     * office above. Only an office the directory VERIFIED is carried
     * (`verifiedClinicHitFor`): the caller's words passed through unverified (a
     * spent ask, or no directory) are not, because nobody is left to ask and
     * `locationSource: 'caller'` skips the Optical filter (Codex P1 on #505).
     * Measured, the same window: 3 swept optical calls held only an
     * unverified office (VA-82586, VA-87956, VA-88009); they file as before.
     */
    const verifiedHit = verifiedClinicHitFor(record.callSid);
    const callerClinic = verifiedHit?.clinic;
    // The office was verified for the lane that took the call, and since v253
    // a tech-line eyewear request files in Optical: a surgery centre verified
    // on the tech line is no Optical office, and `locationSource: 'caller'`
    // skips the client's Optical filter. So on an Optical ticket the office
    // must be one Optical accepts (Codex P1 on #505, round 2), judged by
    // Optical's own rule (`acceptsFacility`) on the facility kind the
    // directory gave it when it was verified. Not a second directory read at
    // teardown: that read accepts the name when the directory misses or
    // throws (github-actions review of #505, round 3). Measured 2026-11-16..21:
    // 0 verified non-clinic offices on any lane, so this costs no rescue.
    let carryCallerClinic = Boolean(callerClinic);
    if (verifiedHit && ticket.departmentId === OPTICAL_DEPARTMENT_ID) {
      const { acceptsFacility } = await import('../tools/acceptableLocation');
      carryCallerClinic = acceptsFacility('optical', verifiedHit.facilityKind);
    }
    if (callerClinic && carryCallerClinic) Object.assign(ticket, { locationOfLastVisit: callerClinic, locationSource: 'caller' });
    // Wayne, 2026-12-10 (Codex P1 on #577): a number the caller rejected on a
    // read-back is never filed as patientPhone, by the sweep either. It still files.
    if (ticket.patientPhone && wasRejected(readCallback(record.transcript.split("\n")), ticket.patientPhone)) {
      ticket.patientPhone = PHONE_NOT_PROVIDED;
      ticket.staffNote = `${ticket.staffNote ? `${ticket.staffNote}\n` : ""}${CALLBACK_NOTE_PREFIX}${REJECTED_NUMBER_NOTE}`;
    }
    // v314: the completeness counter and lever (sweepCompleteness.ts). It runs BEFORE
    // the v303 no-DOB drop so a call missing both is counted too (Codex P2 on #577).
    // Report by default; the no-DOB drop below is v303's, already live.
    const lacking = missingIntake(ticket);
    // v305 (#570): a Research patient or participant keeps the in-call DOB rule.
    const researchPatient =
      record.slug === "research" && /^(?:patient|participant)$/.test(callValue(record.callSid, RESEARCH_ROLE_VALUE) ?? "");
    const droppedByV303 =
      (SWEEP_FILES_WITHOUT_DOB[record.slug] === false || researchPatient) && !ticket.patientBirthYear && ticket.priority !== "urgent";
    if (lacking.length) {
      const enforce = sweepRequiresComplete();
      const dropped = enforce || droppedByV303;
      console.info(
        `[SWEEP INCOMPLETE] ${record.slug}: missing=${lacking.join("+")} mode=${enforce ? "enforce" : "report"} ` +
          `${dropped ? "dropped" : "filed"} (${record.callSid})`,
      );
      if (enforce && !droppedByV303) return { filed: false, reason: "incomplete-intake" };
    }
    /**
     * v303: NO DATE OF BIRTH, NO TICKET, ON THE FOUR QUEUE LINES. Wayne,
     * 2026-12-07 (Rule 1) and 2026-12-08 ("tighten the tech, optical and records
     * lines the same way"). By here the chart's date (a certain identity) and
     * the one the caller said anywhere on the call (`callerDobToCarry`) have
     * both been tried, so a date that was spoken never counts as missing. What
     * is left is a caller who did not give one: it files nothing, as the in-call
     * tool refuses, and the log line is the count of them. An urgent symptom is
     * always filed (ai-bridge #124). `SWEEP_FILES_WITHOUT_DOB` puts a lane back.
     */
    // v305: Research files without a date of birth at teardown (a sponsor or
    // monitor has none to give) unless the caller said they are a patient or
    // participant on the call, in which case the in-call rule holds.
    if (droppedByV303) {
      console.info(
        `[REQUEST SWEEP] ${record.slug}: not filed — the call gave no date of birth and the chart held none (${record.callSid})`,
      );
      return { filed: false, reason: "no-dob" };
    }
    // v312: a recovered Research side-effect report also alerts After Hours
    // (the staffed urgent path), as the in-call tool does; the Research queue
    // has no staff yet. Filed first, on its own key, best-effort.
    if (record.slug === "research" && ticket.departmentId === 11 && ticket.requestReasonId === 225 && ticket.priority === "urgent") {
      try {
        const alert = await file({
          ...ticket,
          departmentId: URGENT_NON_TRANSFER_FILING.departmentId,
          requestTypeId: URGENT_NON_TRANSFER_FILING.requestTypeId,
          requestReasonId: URGENT_NON_TRANSFER_FILING.requestReasonId,
          priority: URGENT_NON_TRANSFER_FILING.priority,
          staffNote: `${RESEARCH_ALERT_LINE}\n${ticket.staffNote}`,
          idempotencyKey: `${ticket.idempotencyKey}${RESEARCH_ALERT_KEY_SUFFIX}`,
          routingAskExhausted: undefined,
        } as typeof ticket);
        console.info(
          `[REQUEST SWEEP] research: side-effect alert ${alert.success ? "filed in After Hours" : "FAILED"} (${record.callSid})`,
        );
      } catch (err) {
        console.error(`[REQUEST SWEEP] research: side-effect alert threw (${record.callSid}):`, err instanceof Error ? err.message : String(err));
      }
    }
    const res = await file(ticket);
    if (!res.success) {
      console.error(
        `[REQUEST SWEEP] ${record.slug}: could not file the recovered request — ` +
          `${res.error ?? "no ticket number returned"} (${record.callSid})`,
      );
      return { filed: false, reason: "create-failed" };
    }
    // Two true outcomes, and the log distinguishes them: a number in hand, or
    // durably queued while the ticketing app is unreachable. Both mean the
    // request is not lost, which is what this sweep is counted on for.
    console.info(
      res.ticketNumber
        ? `[REQUEST SWEEP] ${record.slug}: recovered request filed as ${res.ticketNumber} (${record.callSid})`
        : `[REQUEST SWEEP] ${record.slug}: recovered request QUEUED in the outbox — the ticketing ` +
          `app is unreachable; the retry worker will file it (${record.callSid})`,
    );
    return { filed: true, ...(res.ticketNumber ? { ticketNumber: res.ticketNumber } : {}) };
  } catch (err) {
    // Rule 1. The message only — an error carrying a transcript would be
    // patient data in a log nobody is watching.
    console.error(
      `[REQUEST SWEEP] ${record.slug}: sweep threw and was swallowed (${record.callSid}):`,
      err instanceof Error ? err.message : String(err),
    );
    return { filed: false, reason: "threw" };
  }
}

/**
 * THE SWEEP THE RUNTIME RUNS (v180, v182, v201): the real filer, the model that
 * reads the patient's name out of the transcript when the call captured none,
 * the person-base lookup of who the calling number belongs to, and the model
 * that reads what the caller asked for when nothing was written down.
 * `voiceRuntime` uses this as its default; `sweepRunner.wiring` pins it.
 */
export function runProductionSweep(record: VoiceCallRecord): Promise<SweepOutcome> {
  return runRequestSweep(
    record,
    defaultFiler,
    askModelForThePatientName,
    lookUpTheCallingNumber,
    askModelForTheRequest,
    logSweepRequestReading,
  );
}
