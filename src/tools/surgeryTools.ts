import { ticketIdentityFields, validatedPatientFor } from './ticketIdentity';
/**
 * The tools a Surgery-Coordination agent needs, and nothing else.
 *
 * Surgery's contract, operator-dictated 2026-08-12 when asked directly what the
 * queue may take: pre-op logistics (drops, clearance forms, arrival times),
 * reschedules and cancellations, post-op questions, and deposit or balance
 * questions. In other words everything surgery-adjacent — this queue does not
 * hand callers off and does not decline the awkward half of its own subject.
 *
 * WHAT IS DIFFERENT FROM OPTICAL, and why it is not a copy of it:
 *
 *   Optical refuses to file without a location, because one optician per office
 *   IS the assignment rule and a location-less optical ticket reaches nobody.
 *   Measured for Surgery over 60 days: 3,396 of 3,446 tickets are assigned, and
 *   only 3 of the 50 unassigned lack a location. Assignment is not this queue's
 *   failure mode, so refusing a whole call over a missing office would cost
 *   more than it saves. Location is collected and attached when we can get it,
 *   and its absence is reported rather than fatal.
 *
 *   Classification IS the failure mode. 2,183 agent-filed tickets in 60 days
 *   used exactly two reasons between them and never touched the other
 *   seventeen. See `surgeryTaxonomy.ts` for the two hardcoded fallbacks that
 *   cause it.
 *
 * The three tools this queue shares with Optical — lookup_patient,
 * resolve_location, check_open_tickets — come from `sharedPatientTools`, one
 * definition each, made queue-aware rather than forked.
 */
import { homeFiledMessage } from './filedTeam';
import { heldAppointmentAnswered } from './heldAppointmentAsk';
import { registerTool, missing, refuseDob, dobRefusalCopy, type ToolResult } from './registry';
import { EMAIL_FIELD_DESCRIPTION, LAST_NAME_ASK, LAST_NAME_FIELD_DESCRIPTION } from './contactCaptureGuidance';
import { str, isTwilioCallSid, normalizePhone } from './sharedPatientTools';
import { splitCallbackExtension } from '../utils/phone';
import { createTicketDurable, postFailureToolResult, repeatFilingFields } from '../services/durableTicketFiling';
import { loggableLookupError } from '../services/loggableTicketingError';
import { gateRefusalsSoFar, noteGateRefusal } from './gateAttempts';
import { MEDICATION_FIELDS, medicationAskBeforeFiling, medicationLines } from './medicationAsk';
import { decideDobEscape, dobStatusNote, dobEscapeMarker, type DobStatus } from './dobEscape';
import { correctSurgeryIntake, isSurgeryRequest, withoutSurgeryFields } from './requestClassification';
import { usualOfficeFor, verifiedDobFor, verifiedIdentityFor } from './verifiedIdentity';
import { spokenDobAnywhereFor } from './spokenDob';
import { onsetClarifyResult, urgentSymptomOnLine, URGENT_FILING_REASON } from '../services/urgentSymptomOnLine';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import { NO_SURGEON_FILING, noSurgeonNeedIsScheduling, noSurgeonReason, refileWithoutSurgeon } from '../services/noSurgeonConsult';
import { SURGERY_FILES_WITHOUT_DOB } from '../config/surgeryIntakeRules';
import { isOptometrySpecialty, isSurgeonSpecialty } from '../services/surgeonTie';
import type { SurgeonCandidate } from '../services/scheduleLookupService';
import { decideCallback, callbackAlternateLine, PHONE_NOT_PROVIDED } from './callbackConfirm';
import { hubBookingOfficeAsk } from './hubBookingOffice';

/** The ticketing app's specialty for the provider a /lookup matched, when it says. */
const specialtyOf = (l: unknown): string | undefined =>
  (l as { provider?: { specialty?: string } | null }).provider?.specialty ?? undefined;

/** This tool's own name, for the per-call gate counter. */
const SURGERY_FILE_TOOL = 'file_surgery_ticket';

/**
 * v240: whether the model's `surgery_date` names a date at all. A blank or a
 * placeholder ("unknown", "not yet", "TBD") names none, so it does not keep a
 * new patient's consult request on the surgery line. A date has a digit, a
 * month, a weekday or a relative day; anything else is not one.
 */
const NAMES_A_DAY =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?|tomorrow|next\s+(?:week|month)|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|lunes|martes|miercoles|jueves|viernes|sabado|domingo|manana)\b/;
export function namesADate(value: string): boolean {
  const v = value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  return /\d/.test(v) || NAMES_A_DAY.test(v);
}

// ---------------------------------------------------------------- what kind

registerTool({
  name: 'classify_surgery_request',
  layer: 'agent',
  timeoutMs: 1000,
  description:
    "Work out which kind of surgery request this is, in the practice's own " +
    'categories. Call it with the caller\'s own words once you understand what they ' +
    'want, and before filing. It covers the logistics people actually ring about — ' +
    'drops that never arrived, clearance forms, arrival times, reschedules, deposits, ' +
    'chasing a callback — as well as the operations themselves, so it always returns ' +
    'something. Pass its request_reason_id to file_surgery_ticket.',
  input_schema: {
    type: 'object',
    properties: {
      request_description: {
        type: 'string',
        description:
          "What the caller wants, in their words. e.g. 'my surgery is Monday and the " +
          "drops never came'.",
        askAs: 'Can you tell me a bit more about what you need?',
      },
    },
    required: ['request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const { classifySurgeryRequest, SURGERY_DEPARTMENT_ID } = await import('./surgeryTaxonomy');
    const corrected = correctSurgeryIntake(str(input.request_description), SURGERY_DEPARTMENT_ID);
    if (corrected) {
      return { success: true, classified: true,
        department_id: corrected.departmentId,
        request_type_id: corrected.requestTypeId,
        request_reason_id: corrected.requestReasonId,
        fix: 'File this request with file_surgery_ticket. Do not ask for a surgery date or surgeon for this request.' };
    }

    const { classification, isCatchAll, isLogistics } = classifySurgeryRequest(
      str(input.request_description),
    );

    // v202: the classification agrees with where file_surgery_ticket will
    // file. A request the router sends to another team (a routine visit to
    // the HVA Hub, eyewear to Optical) is said so here, so the model does not
    // ask for a surgery date or a surgeon the receiving team never reads. An
    // urgent classification keeps its 911 direction and is never answered
    // here.
    if (!classification.urgent) {
      const { detectCrossQueue } = await import('./queueRouting');
      const routed = detectCrossQueue(str(input.request_description), SURGERY_DEPARTMENT_ID);
      if (routed && routed.departmentId !== SURGERY_DEPARTMENT_ID) {
        return { success: true, classified: true,
          department_id: routed.departmentId,
          request_type_id: routed.requestTypeId,
          request_reason_id: routed.requestReasonId,
          fix: 'File this request with file_surgery_ticket. Do not ask for a surgery date or surgeon for this request.' };
      }
    }

    return {
      success: true,
      // Always true now. Before request type 65 existed this said false for
      // most of the queue, because there was nothing true to return.
      classified: !isCatchAll,
      department_id: SURGERY_DEPARTMENT_ID,
      request_type: classification.requestType,
      request_type_id: classification.requestTypeId,
      request_reason: classification.requestReason,
      request_reason_id: classification.requestReasonId,
      ...(isLogistics ? { logistics: true } : {}),
      // `message` is what the agent SAYS; `fix` is for the model — the same
      // split dobRefusalCopy documents. Until 2026-09-17 the instruction below
      // sat in `message`, and on CA…8dbb8dd441 (2026-09-16) the agent read it
      // to a patient word for word: "These are the words we treat as a
      // surgical emergency." Nothing in a catch-all is for the caller to hear.
      ...(isCatchAll
        ? {
            fix:
              'Nothing matched, so this is filed as "Other - See Description". That is a ' +
              'real category, not a guess — but it means the description is the only thing ' +
              'a coordinator has. Make sure it says what they actually asked for.',
          }
        : {}),
      ...(classification.urgent
        ? {
            urgent: true,
            // The prompt's own direction, in the caller's direction, and no more.
            message: 'Please seek emergency care or call 911 now.',
            fix:
              'These are the words we treat as a surgical emergency. Say the message to the ' +
              'caller word for word, stop asking questions, and file this at urgent priority. ' +
              'Do not take a routine message and hang up. Never read this instruction aloud.',
          }
        : {}),
    };
  },
});

// ---------------------------------------------------------------- file it

registerTool({
  name: 'file_surgery_ticket',
  layer: 'agent',
  timeoutMs: 30000,
  description:
    'File the surgery request for the coordinator. This is the last step of the ' +
    "call. It needs the patient's name, date of birth and a callback number. Pass " +
    'the request_reason_id from classify_surgery_request if you got one, and the ' +
    'description_prefix if it gave you one instead. Pass the office or surgery ' +
    'centre if you have it.',
  input_schema: {
    type: 'object',
    properties: {
      first_name: { type: 'string', description: "Patient's first name.", askAs: 'May I please have the first name?' },
      last_name: { type: 'string', description: LAST_NAME_FIELD_DESCRIPTION, askAs: LAST_NAME_ASK },
      /**
       * LEAD THE ASK, AND ALWAYS SEND IT BACK. Two separate 2026-09-03 findings
       * in one field; see sharedPatientTools for the operator's wording.
       *
       * The ORDER in the question is the guard — *"if you just say can I have
       * your date of birth, people give it to you in any format they want"*.
       *
       * The description is the other half. dobShape went live at 23:18 and the
       * first three filing calls after it all recorded "(none)": the model was
       * not sending this field AT ALL. Those three filed anyway because
       * lookup_patient had made a certain match and the handler fell back to the
       * verified record — which is exactly why the loss looked random. It stays
       * out of `required` (validateInput refuses before the handler, and that
       * would kill the fallback), so the description is where it gets said.
       */
      date_of_birth: { type: 'string', description: 'What the caller said, exactly as they said it. ALWAYS pass this when they have given it — leaving it out is what refuses the ticket.', askAs: 'And may I please have the date of birth, starting with the month, then the day, then the year?' },
      callback_number: { type: 'string', description: 'Best number to reach them.', askAs: 'What is the best number to reach you?' },
      request_description: { type: 'string', description: 'What they need, in their words.', askAs: 'What can we help you with?' },
      request_reason_id: { type: 'string', description: 'From classify_surgery_request. Omit if it could not classify.' },
      description_prefix: { type: 'string', description: 'From classify_surgery_request when it could not classify but recognised the kind of request.' },
      location: { type: 'string', description: 'The office or surgery centre, as returned by resolve_location.', askAs: 'Which office or surgery centre are you being seen at?' },
      surgeon: {
        type: 'string',
        description:
          'The surgeon, ONLY when the caller names one. Do NOT pass '
          + "lookup_patient's last_provider — that is the last clinician seen, often an "
          + 'optometrist doing a post-op check, and passing it here overrides the '
          + "physician-only lookup this tool already runs against the patient's record.",
        askAs: 'And which surgeon are you seeing?',
      },
      ...MEDICATION_FIELDS,
      surgery_date: { type: 'string', description: 'For an operation or recognized surgery logistics (such as clearance or arrival): the surgery date from the validated record or caller. Never use an exam, testing or unexplained callback date.' },
      urgent: { type: 'string', description: 'Pass "true" only when classify_surgery_request said urgent.' },
      email: { type: 'string', description: EMAIL_FIELD_DESCRIPTION },
      call_sid: { type: 'string', description: 'The call id, so a retry cannot double-file.' },
      caller_phone: { type: 'string', description: 'The number they called from, if different from the callback number.' },
      dialed_number: { type: 'string', description: 'The number they dialled.' },
    },
    /**
     * `date_of_birth` is NOT in this list, and the gate on it is unchanged.
     *
     * `validateInput` refuses before the handler runs, so while it sat here the
     * handler could never consult the record `lookup_patient` had already
     * matched — and the caller was asked for a date of birth the process was
     * holding. 45 calls in the fourteen days to 2026-09-01 were refused for one
     * and ended with no ticket; on 23 of them the patient had already been
     * identified.
     *
     * The handler still refuses when it has neither the caller's answer nor a
     * verified record for that same name, in the same words as before.
     */
    required: ['first_name', 'last_name', 'callback_number', 'request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const first = str(input.first_name);
    const last = str(input.last_name);
    const dob = str(input.date_of_birth);
    const phone = str(input.callback_number);
    const description = str(input.request_description);
    const callSid = str(input.call_sid);

    const { base: callbackBase, extension: callbackExtension } = splitCallbackExtension(phone);
    const digits = callbackBase.replace(/\D/g, '');
    if (digits.length < 10) {
      return missing(['callback_number'], 'I only caught part of that number — can I get all ten digits?');
    }
    /**
     * THE CEILING THAT WAS MISSING, NOT JUST THE WRONG VALUE SENT.
     *
     * A floor with no ceiling let a second number through as
     * a plausible-looking phone. Sending it (even normalized) would have
     * filed a ticket with a callback number nobody could reach — worse than
     * the loud 400 it replaces, and invisible in the ticket count. 90-day
     * distribution of real filed patient_phone digit lengths: 10 (180), 11
     * (1219), 12 (1 — an outlier, not evidence to widen this). 11 covers
     * >99.9% of real captures; refuse above it rather than guess.
     *
     * 11 digits not starting with 1 is refused too — normalizePhone() is
     * slice(-10), correctly loose for the lookup use it was written for, but
     * an 11-digit capture with a wrong leading digit (a mis-heard digit, a
     * stray keypress) would silently drop that digit and produce a
     * plausible, wrong, 10-digit number. Same failure shape as the raw
     * string this fix replaced, one digit narrower.
     */
    if (digits.length > 11 || (digits.length === 11 && digits[0] !== '1')) {
      return missing(
        ['callback_number'],
        "That's more digits than one phone number — can you give me just the callback number, without a second number?",
      );
    }

    // ai-bridge #124 (VA-94247): this line cannot transfer, so an urgent
    // symptom files to After Hours (urgentSymptomOnLine.ts). A vision change
    // of unclear timing is asked about once, then filed.
    const onLine = urgentSymptomOnLine({ callSid, callId: str(input.call_id), texts: [description] });
    if (onLine.status === 'clarify') return onsetClarifyResult(SURGERY_FILE_TOOL, onLine.ask);
    const urgentSymptom = onLine.status === 'urgent';
    // v313 (VA-95375): a question about a visit the agent can read is answered, not filed.
    const answeredHere = heldAppointmentAnswered(callSid, description, urgentSymptom);
    if (answeredHere) return answeredHere;

    const { SURGERY_DEPARTMENT_ID, surgeryReasonById, classifySurgeryRequest, classifySurgeryLogistics, isSurgeryPostOpSymptom } =
      await import('./surgeryTaxonomy');

    // The reason must be one of SURGERY's own, whatever we were handed. This is
    // the guard that keeps this queue off request_reason_id 153 — the
    // Technicians-Support medication-refill reason that 1,443 surgery tickets
    // carried until June — and off 42 as a catch-all, which is what replaced it.
    const named = input.request_reason_id ? Number(input.request_reason_id) : NaN;
    const cls =
      (Number.isFinite(named) ? surgeryReasonById(named) : null) ??
      classifySurgeryRequest(description).classification;

    // Lead with the bucket when there is no reason id to carry the meaning.
    // A coordinator scanning a queue reads the first three words.
    const { detectCrossQueue } = await import('./queueRouting');
    // v240: a surgery date the caller gave keeps a new patient's request
    // home — it is a surgery being arranged, not a first consult. A
    // placeholder ("unknown", "not yet") is not a date.
    // An urgent filing is never redirected: its note would go in the SMS body,
    // and dept 8 has no surgeon or office gate to satisfy.
    const redirect = urgentSymptom ? null : detectCrossQueue(description, SURGERY_DEPARTMENT_ID, {
      surgeryDateGiven: namesADate(str(input.surgery_date)),
    });
    const filedDepartmentId = urgentSymptom
      ? URGENT_NON_TRANSFER_FILING.departmentId
      : redirect?.departmentId ?? SURGERY_DEPARTMENT_ID;
    const filedOnSurgeryQueue = filedDepartmentId === SURGERY_DEPARTMENT_ID;
    const medication = str(input.medication);
    const pharmacy = str(input.pharmacy);
    // Logistics already recognized by this queue carry their surgery date.
    // A generic callback/status chase or a supplied reason id alone cannot
    // establish that an otherwise unexplained date belongs to an operation.
    const logistics = classifySurgeryLogistics(description);
    const surgeryDate = filedOnSurgeryQueue && (isSurgeryRequest(description) || (logistics && logistics.key !== 'status'))
      ? str(input.surgery_date) : '';
    const body = [
      filedOnSurgeryQueue || urgentSymptom ? description : withoutSurgeryFields(description),
      surgeryDate ? `\n\nSurgery date given by caller: ${surgeryDate}` : '',
      medicationLines(filedDepartmentId, medication, pharmacy),
    ].join('');

    // Free text we send becomes the body of a patient-facing SMS on the other
    // side. One character outside GSM-7 turns the whole message from one
    // segment into three (160 chars → 70) and, worse, multi-segment long-code
    // traffic is far more exposed to US carrier A2P filtering. Measured on the
    // Support Center 2026-08-12: 1,700 of 17,446 voice tickets in 90 days
    // (9.7%) carry smart punctuation in the description.
    const { sanitizeForSms } = await import('../services/gsm7');
    const cleanDescription = sanitizeForSms(body);
    if (cleanDescription.changed) {
      console.info('[Surgery] description normalised to GSM-7 before filing');
    }

    const { sanitizeProviderName, sanitizeLocationName } = await import(
      '../services/ticketFieldSanitizers'
    );
    const cleanLocation = sanitizeLocationName(str(input.location)).value;
    const cleanSurgeon = filedOnSurgeryQueue ? sanitizeProviderName(str(input.surgeon)).value : '';

    const { ticketingApiClient, lookupWasUnavailable } = await import(
      '../../server/services/ticketingApiClient'
    );
    const { normalizeDobParts } = await import('./dobParts');
    let parts = normalizeDobParts(dob);
    if (!parts) {
      /**
       * ASK ONCE, NOT TWICE. Operator instruction, 2026-09-01: *"if we do our
       * job and validate and pass the patient records along, you will not have
       * this issue."*
       *
       * `lookup_patient` found this caller — it does on 95% of queue calls —
       * and the service returned their date of birth with the match. Nothing
       * carried it here, so the agent asked for something the process already
       * held, and 45 calls in fourteen days ended with no ticket because the
       * caller could not answer. On 23 of those we already knew who they were.
       *
       * Only ever for the SAME NAME as the verified match, and only from a
       * match the lookup was certain about. See verifiedIdentity.ts.
       */
      const known = verifiedDobFor(callSid, first, last);
      parts = known ? normalizeDobParts(known) : null;
      if (parts) {
        // No name in the log line: this is the one place a masked identifier
        // would still be the patient.
        console.info('[surgery] date of birth taken from the verified record for this call');
      }
    }
    if (!parts) {
      /**
       * THE CALLER ALREADY ANSWERED — STOP DEPENDING ON THE MODEL TO RELAY IT.
       *
       * 2026-09-08, the queue lanes, one full business day: 75 substantive
       * calls hit this gate and 53 of them filed nothing. It is the single
       * biggest cause of a call producing no ticket, and the measurement says
       * the gate is not where it fails:
       *
       *  - On 75 of 75, the model called this tool with NO `date_of_birth`
       *    argument at all. `dobShape` reads "(none)" on every refusal, across
       *    surgery, tech and optical.
       *  - In 51 of the 75, the caller's own transcribed words contain a birth
       *    year or a month name. They answered the question that was asked.
       *  - In 42 of the 75 the refusal is the LAST TOOL CALL OF THE CALL, so
       *    the ask-once-then-file escape below never gets its second attempt.
       *    It is unreachable in the majority of cases.
       *
       * The two sources above both go through the model or the record. This
       * one does not: it is what the caller said on this call, taken from the
       * transcript the bridge was already keeping and nothing else could see.
       *
       * ONLY FROM THE TURN THAT ANSWERED THE QUESTION. A caller says surgery
       * dates and appointment dates too, and filing a wrong birthday is worse
       * than filing none — see spokenDob.ts for the adjacency rule and what it
       * still cannot catch.
       */
      const heard = spokenDobAnywhereFor(callSid);
      parts = heard ? normalizeDobParts(heard) : null;
      if (parts) {
        // The line names neither the value nor the patient, for the same
        // reason as the one above it.
        console.info('[surgery] date of birth taken from what the caller said on this call');
      }
    }
    /**
     * ASK ONCE, THEN FILE IT ANYWAY. Operator ruling 2026-09-04, and the same
     * ruling he gave for optical's office on 2026-09-01. The measurement that
     * settles it: the location gate has this escape and recovered 9 of 11; this
     * gate did not and recovered 0 of 23. See dobEscape.ts.
     */
    let dobStatus: DobStatus | null = null;
    if (!parts) {
      const escape = decideDobEscape(callSid, SURGERY_FILE_TOOL, dob);
      if (escape.askAgain) {
        /**
         * The first refusal only, and it carries BOTH channels: `message` is
         * the coaching line the agent says, `fix` is what the model itself got
         * wrong. The two branches of `fix` need OPPOSITE corrections — telling
         * the model "ask the caller again" when it simply omitted the argument
         * is what built the loop.
         */
        const copy = dobRefusalCopy(dob);
        return refuseDob(callSid, first, last, copy.message, copy.fix);
      }
      /**
       * WAYNE, 2026-12-07, RULE 1: a call that does not give enough to complete
       * the ticket files nothing. The 2026-09-04 ask-once-then-file ruling is
       * withdrawn for the surgery line (`SURGERY_FILES_WITHOUT_DOB`); an urgent
       * symptom keeps it, because that request must never be lost for a birthday.
       * The teardown sweep still recovers a call that ends without a ticket.
       */
      if (!SURGERY_FILES_WITHOUT_DOB && !urgentSymptom) {
        const copy = dobRefusalCopy(dob);
        return refuseDob(callSid, first, last, copy.message, copy.fix);
      }
      dobStatus = escape.status;
      console.info(dobEscapeMarker(SURGERY_FILE_TOOL, dobStatus, callSid));
    }

    // Resolve office and surgeon to the ticketing app's numeric ids when we
    // have names for them.
    //
    // Unlike Optical this is NOT a gate. Optical refuses without a location
    // because location IS its assignment rule; Surgery assigns 98.5% of its
    // tickets and only 3 of the 50 unassigned in 60 days were missing one.
    // Blocking a caller who cannot name their surgery centre would cost real
    // calls to prevent a failure this queue does not have.

    // ONE ENDPOINT, ALWAYS. create-ticket, with the department stated.
    //
    // Not submit-ticket, ever. VA-50811 was filed by the OPTICAL agent through
    // that fallback, its description said "a question about my account that
    // fits no optical category", and it landed in department 8 — After Hours
    // Call Service — with assigned_to_id NULL. submit-ticket re-derives the
    // DEPARTMENT, not just the reason, and defaults to 8 when it cannot.
    //
    // create-ticket REQUIRES the (departmentId, requestTypeId, requestReasonId)
    // triple: measured twice on 2026-08-12, requestTypeId 0 is rejected and
    // omitting the fields is rejected identically. That used to mean an
    // unclassifiable request had to borrow a reason from a procedure it was not
    // about. It no longer does — request type 65, "Surgery Logistics", was
    // added to department 2 with the six measured reasons and a catch-all, so
    // `cls` is always a reason this request genuinely earned.
    // A CALLER WHO PRESSED THE WRONG OPTION IS NOT SENT AWAY.
    //
    // Operator ruling 2026-08-13: these queues are forwarded, so a patient who
    // pressed the medication option with an optical question must not be told
    // to call back and dial again. If the words clearly belong to another
    // department, the ticket is filed THERE, and the receiving team is told how
    // it arrived. Scheduling goes to the HVA Hub from every queue.
    //
    // The detector stays silent unless the misroute is obvious — the line that
    // rang is better evidence than a keyword, and a redirect on a guess would
    // be worse than none.

    /**
     * HAS THIS CALL ALREADY BEEN ASKED FOR THE SURGEON?
     *
     * Unlike optical, this tool has never had a surgeon gate of its own — it
     * always files, and the refusal comes from the ticketing app, which
     * answers 400 "Missing required information: surgeon" and rejects the
     * whole ticket. `postFailureToolResult` turns that into a question the
     * agent asks the caller, so the ticketing app's refusal IS this queue's
     * ask. The counter is therefore written where that refusal is handled,
     * below, rather than at a local gate that does not exist.
     *
     * Read BEFORE this attempt can record anything, so the first pass through
     * always reads 0.
     *
     * ONE PRIOR REFUSAL SINCE 2026-09-30 — and the threshold is the whole design.
     *
     * A refusal is not proof the caller was asked. Traced on
     * CA101be0fe842e77fd83a6024ae06df244 (2026-09-02), whose tool_timeline
     * shows `file_surgery_ticket` refused at 15:25:24.064 and called AGAIN at
     * 15:25:25.270 — 1.2 seconds later, with an identical payload. The
     * question "And which surgeon are you seeing?" is not in that gap; it
     * comes afterwards. The model spent a retry before it asked anything.
     *
     * Timing cannot tell the two apart: over the 14 days to 2026-09-02 the
     * gap from a refusal to the next attempt has p10 15.2s / median 32.4s
     * when the caller HAD answered (the surgeon changed), and p10 14.0s /
     * median 35.3s when nothing changed. The distributions sit on top of
     * each other, so there is no floor to put a clock at.
     *
     * THE THRESHOLD WAS TWO FROM 2026-09-02 TO 2026-09-30, on this measurement
     * (14 days to 2026-09-02, 196 surgery calls took a surgeon refusal):
     *
     *   139 ended with no ticket at all      <- what this exit is for
     *    38 were rescued ON ATTEMPT 2        <- the ask worked; do not pre-empt it
     *    19 were rescued on attempt 3+
     *
     * Firing at >= 1 would have taken all 139 but fired where those 38
     * rescues happened; >= 2 took 111 of the 139 and risked 19 rather than 38.
     *
     * WHAT >= 2 ACTUALLY DID, measured 2026-09-29 (one business day, surgery,
     * every call that took a surgeon refusal): 7 calls died holding TWO
     * refusals — one attempt short of the exit — and the calls that filed
     * were the ones that made that next attempt. The model asks once, the
     * caller answers, the second attempt is refused (a name the roster cannot
     * match, or no name), and the caller is gone before a third. Read by the
     * event timestamps: 4 of the 7 were SPACED pairs (the second attempt
     * started 10–23 s after the first refusal, so it read a count of 1) and a
     * threshold of one files all four on their last attempt; 3 were
     * CONCURRENT pairs — two identical filing calls in one model response,
     * the second STARTING before the first refusal returned, both reading 0 —
     * which no threshold reaches (the v57 shape; CLAUDE.md, THE SURGEON
     * CLAIM). Of the calls that filed after two spaced refusals, 3 were routed
     * to a surgeon the roster matched on a third or fourth attempt; at >= 1
     * those file UNASSIGNED with the caller's spoken surgeon in the
     * description and a coordinator assigns by hand — which is what happens to
     * 37 of 55 exit tickets already (ticket_events, 2026-09-17). Four requests
     * saved against three tickets routed by a person instead of the roster.
     *
     * OPERATOR RULING, 2026-09-30: "lower the surgeon exit to the second
     * refusal." So: ONE prior surgeon refusal on this call, and the next
     * attempt says the ask is spent. The first refusal is still the ask — the
     * exit never fires on a call that has not been refused for the surgeon at
     * all — and a refusal for any OTHER field, an outage, or a sentinel
     * CallSid still spends nothing (`surgeryUnassignedExit.test.ts`).
     * Department 2's provider fill is the guard, as it was at >= 2
     * (docs/BACKEND_HANDOFF.md): tickets carrying `routingAskExhausted`
     * should rise by about 3 a day, and surgery calls lost on a surgeon
     * refusal should fall from 7 a day toward the 3 the concurrent pairs
     * still cost.
     */
    // v336: a booking redirected to the HVA Hub asks for the office once when
    // neither the caller nor the record holds one (hubBookingOffice.ts).
    const hubOfficeAsk = hubBookingOfficeAsk({
      callSid, tool: SURGERY_FILE_TOOL, filedDepartmentId, redirected: Boolean(redirect), reasonId: redirect?.requestReasonId,
      namedOffice: cleanLocation, first, last, dob,
    });
    if (hubOfficeAsk) return hubOfficeAsk;
    const surgeonAskExhausted = gateRefusalsSoFar(callSid, SURGERY_FILE_TOOL, 'surgeon') >= 1;
    const officeAskExhausted = filedDepartmentId === 1
      && gateRefusalsSoFar(callSid, SURGERY_FILE_TOOL, 'location') >= 1;
    const filedTypeId = urgentSymptom ? URGENT_NON_TRANSFER_FILING.requestTypeId : redirect?.requestTypeId ?? cls.requestTypeId;
    const filedReasonId = urgentSymptom ? URGENT_NON_TRANSFER_FILING.requestReasonId : redirect?.requestReasonId ?? cls.requestReasonId;
    const filedDescription = redirect
      ? `${redirect.note}\n\n${cleanDescription.value}`
      : cleanDescription.value;
    /**
     * THE STATUS GOES FIRST, ABOVE THE CALLER'S OWN WORDS.
     *
     * Operator, 2026-09-04: *"where date of birth would be, you just put
     * unavailable or unmatched, so this way we know what was happening."*
     * It cannot go in the birth columns — they are varchar(2)/(2)/(4) — so it
     * goes where staff actually look, and first, because the point is that
     * nobody matches this to a chart without checking the recording.
     */
    /**
     * THE STATUS DOES NOT GO IN THE DESCRIPTION.
     *
     * That field becomes the body of a patient-facing SMS — `opticalTools`
     * sanitizes it to GSM-7 for exactly that reason, and BACKEND_HANDOFF
     * section 6 lists "annotating unrouted tickets in description" among the
     * changes caught in review. Prepending "Confirm identity from the call
     * recording before matching this to a chart" would have texted the
     * caller an instruction meant for staff (Codex, PR #268 round 5).
     *
     * The operator's ruling — *"where date of birth would be, you just put
     * unavailable or unmatched, so this way we know what was happening"* —
     * is about STAFF knowing. `callData` carries it to the ticket's own
     * call-metadata columns, which no message to the patient reads.
     */
    const filedDescriptionWithDobStatus = filedDescription;
    const dobStaffNote = dobStatus ? dobStatusNote(dobStatus) : undefined;
    if (redirect) {
      console.info(
        `[surgery] routed to ${redirect.departmentName} (dept ${redirect.departmentId}) — ` +
          `${redirect.requestReason}`,
      );
    }

    /**
     * NEVER FILE THIS TICKET UNASSIGNED IF THE RECORD HAS ANYONE ON IT.
     *
     * OPERATOR, 2026-08-18: "every ticket that doesn't have a provider ends up
     * being a manual process that someone has to go through, go into NextGen,
     * look up, and then assign to someone. Because nobody wants to work a
     * ticket that's unassigned."
     *
     * That is the rule this ladder encodes, and it is the one I got wrong. On
     * 08-13 and 08-14 this queue filed 92 and 96 tickets with a provider on
     * every single one. What produced that was the model relaying
     * `lookup_patient`'s `last_provider` — a value that INCLUDES optometrists.
     * I then told it to stop, on the grounds that an optometrist is not a
     * surgeon. Correct about the medicine, wrong about the operation: a ticket
     * on the OD who actually saw the patient is workable, and a null is a
     * NextGen lookup and a manual assign that nobody picks up.
     *
     * So both things are true at once, in order of preference:
     *
     *   1. the surgeon the CALLER named
     *   2. the physician the record shows — upcoming first, then last seen
     *      (MD and Retina; see SURGEON_DOCTOR_TYPES)
     *   3. ANY clinician the patient actually saw, optometrist included
     *
     * Only when the record holds nobody at all does this file unassigned, and
     * then it is a fact about the patient rather than a failure of the call.
     *
     * Equipment never enters the ladder — `lastProviderSeen` already excludes
     * it, and "A-Scan" matches no provider anyway, so it would spend an attempt
     * to arrive back at null.
     *
     * THE LADDER RUNS ON THE RESULT, NOT THE ARGUMENT. Each rung is judged by
     * whether it produced a real `providerId`, so a name the model invented, or
     * one that matches nobody active, falls through to the next rung instead of
     * blocking it. That is the defect this replaces: on 2026-08-18 Susan
     * Warnholtz filed unassigned with David Choi, MD plainly on her chart,
     * because a non-empty `surgeon` argument skipped the record entirely.
     */
    const resolveWith = async (providerName?: string) =>
      cleanLocation || providerName
        ? await ticketingApiClient.lookupProviderAndLocation({
            ...(cleanLocation ? { locationName: cleanLocation } : {}),
            ...(providerName ? { providerName } : {}),
          })
        : // Nothing to look up. That is a ran-and-matched-nothing, not an
          // outage — say so explicitly so `lookupWasUnavailable` cannot read
          // a bare object as a failure.
          {
            success: true,
            outcome: 'no_match' as const,
            locationId: undefined,
            providerId: undefined,
            locationMatches: [],
            error: undefined,
          };

    /**
     * THE LADDER RUNS ON A BUDGET, BECAUSE FILING BEATS ROUTING.
     *
     * Each `/lookup` is bounded at 15s and this whole tool at 30s, and `runTool`
     * RACES the handler rather than cancelling it. So three slow rungs would
     * hand the agent a retryable timeout while this handler kept going and
     * created the ticket anyway — a ticket number the caller never hears, or a
     * duplicate when the agent retries. This queue has been bitten by duplicate
     * filings before; an unassigned ticket is a manual step, a duplicate is two.
     *
     * So the rungs stop when the budget is spent, leaving the rest of the tool's
     * 30s for the create that actually files the request. Found in review,
     * 2026-08-18.
     */
    const RESOLVE_BUDGET_MS = 10_000;
    const resolveStartedAt = Date.now();
    const budgetLeft = () => Date.now() - resolveStartedAt < RESOLVE_BUDGET_MS;

    let surgeonName = cleanSurgeon;
    let surgeonSource: 'caller' | 'patient_record' | 'none' =
      cleanSurgeon ? 'caller' : 'none';
    let lookup = await resolveWith(surgeonName || undefined);
    /**
     * v307: THE SURGEON THE CALLER NAMED MUST BE A SURGEON (VA-95724: the caller
     * named an optometrist and the ticket filed to Surgery on the OD). The
     * ticketing app's own specialty decides; the record's physician is tried
     * next, as for a name that matched nobody.
     */
    if (surgeonName && lookup.providerId && isOptometrySpecialty(specialtyOf(lookup))) {
      console.warn('[surgery] the named provider is an optometrist, not a surgeon - trying the record');
      lookup = { ...lookup, providerId: undefined, provider: null } as typeof lookup;
      surgeonName = '';
      surgeonSource = 'none';
    }

    // Walk the patient's own record only while the ticket is still unrouted,
    // and never on a request being redirected to a queue that does not route
    // by surgeon.
    //
    // AND NEVER WITHOUT A DATE OF BIRTH. The ladder's whole safety argument
    // below is that it matches on name AND date of birth rather than falling
    // back to the phone, because the phone matches a spouse, an adult child or
    // the previous owner of a reassigned mobile — and we would attach THAT
    // person's surgeon. When the date-of-birth escape has fired there is no
    // date to match on, so the ladder cannot run safely and does not run at
    // all. The ticket files unassigned, which is a real exit this queue
    // already takes 1.5% of the time, not a lost request.
    if (parts && !lookup.providerId && !redirect && !urgentSymptom && budgetLeft()) {
      try {
        const { scheduleLookupService } = await import('../services/scheduleLookupService');
        /**
         * NAME AND DATE OF BIRTH, EXACTLY — never the phone fallback.
         *
         * `lookupPatient` tries name+DOB, then PHONE, then name alone. That
         * chain is right for an agent recognising a caller and wrong here. This
         * runs precisely BECAUSE something did not resolve, and the commonest
         * reason is a mis-heard date of birth; the phone step would then match
         * whoever else that number belongs to — a spouse, an adult child, the
         * previous owner of a reassigned mobile — and `identity.unique` would
         * still be true, because it only describes the phone result. We would
         * attach that person's clinician. Found in review, 2026-08-18.
         */
        const locked = validatedPatientFor(callSid, first, last, dob) ? verifiedIdentityFor(callSid) : undefined;
        const ctx = locked
          ? { patientFound: true, identity: { unique: true }, lastPhysicianSeen: locked.lastPhysicianSeen, surgeonCandidates: locked.surgeonCandidates, lastProviderSeen: locked.lastProviderSeen }
          : await scheduleLookupService.lookupByNameAndDOB(
              first,
              last,
              `${parts.year}-${parts.month}-${parts.day}`,
              { logIdentifiers: false },
            );
        if (ctx.patientFound && ctx.identity?.unique !== false) {
          /**
           * ONE RUNG, THE PHYSICIAN. Until 2026-12-08 a third rung attached ANY
           * clinician the patient saw, an optometrist included, so the app took a
           * Surgery ticket assigned to an OD (VA-95279, VA-95034: a refraction
           * and a testing visit, no surgeon anywhere). Wayne, 2026-12-07: a
           * Surgery ticket needs a surgeon tie - the consult surgeon or the
           * surgeon from a past surgery. `lastPhysicianSeen` is MD or retina only.
           */
          /**
           * v307: every candidate the record holds, soonest first
           * (`surgeonCandidates`): a physician the schedule types MD or Retina
           * is taken unless the ticketing app says optometrist; a provider the
           * Console has no type for (Wang, Valdez among 7 on Dec 9) only when the
           * app says surgeon. A blank type was "not a surgeon" until now.
           */
          const candidates: SurgeonCandidate[] = ctx.surgeonCandidates?.length
            ? ctx.surgeonCandidates
            : ctx.lastPhysicianSeen ? [{ name: ctx.lastPhysicianSeen, typed: true }] : [];
          const rungs: Array<['patient_record', SurgeonCandidate]> = candidates.map((c) => ['patient_record', c]);
          for (const [source, candidate] of rungs) {
            if (!budgetLeft()) {
              console.warn('[surgery] provider ladder stopped — resolve budget spent');
              break;
            }
            const name = sanitizeProviderName(candidate.name ?? '').value;
            if (!name || name === surgeonName) continue;
            const attempt = await resolveWith(name);
            const specialty = specialtyOf(attempt);
            const isSurgeon = candidate.typed ? !isOptometrySpecialty(specialty) : isSurgeonSpecialty(specialty);
            if (attempt.providerId && isSurgeon) {
              lookup = attempt;
              surgeonName = name;
              surgeonSource = source;
              console.info(`[surgery] provider resolved from the patient record (${source})`);
              break;
            }
          }
        }
      } catch (error) {
        // Never let this stop a ticket. An unassigned ticket is a manual step;
        // a lost request is a patient problem.
        console.warn('[surgery] provider lookup from schedule failed:', error);
      }
    }

    /**
     * A LOOKUP THAT FAILS MUST NOT FAIL SILENTLY.
     *
     * `lookupProviderAndLocation` catches its own error and returns
     * `{success:false}` — "don't fail ticket creation if lookup fails". That is
     * the right call for the caller and the wrong one for us: it is why 66
     * unrouted tickets left no trace anywhere except the null column itself.
     *
     * AND A LOOKUP THAT NEVER RAN IS NOT A SURGEON WHO DOES NOT EXIST.
     *
     * Until 2026-09-01 both states printed this one line, so an n8n outage and
     * a surgeon we do not hold were indistinguishable in the logs as well as in
     * the return value — see `LookupOutcome` in ticketingApiClient for what the
     * 08-31 collapse cost optical. They are two different problems: one is
     * ours and transient, the other is a fact about the call.
     *
     * `lookup` is whatever the ladder finished holding. A rung that resolves a
     * provider replaces it, so 'unavailable' here means no rung got an answer —
     * the conservative reading, and the one that errs towards surfacing.
     */
    const surgeonUnresolved = Boolean(surgeonName) && !lookup.providerId;
    const lookupUnavailable = lookupWasUnavailable(lookup);
    if (surgeonUnresolved) {
      console.error(
        lookupUnavailable
          ? // Distinctive on purpose: this string is how an outage is found
            // afterwards, and it must not collide with the line below.
            `[surgery] ✗ SURGEON LOOKUP UNAVAILABLE — filing '${surgeonName}' UNROUTED. ` +
              `Dept 2 routes by surgeon, so this ticket needs manual assignment. ` +
              `Cause: ${loggableLookupError(lookup)}`
          : `[surgery] ✗ SURGEON DID NOT RESOLVE — ticket will file unrouted (dept 2 routes by surgeon)`,
      );
    }
    /**
     * The outage cost us the routing field on the queue that routes by it —
     * and only on that queue. A request `detectCrossQueue` sent to Optical or
     * the HVA Hub deliberately carries no surgeon (see the payload below), so
     * raising its priority over a surgeon it was never going to have would be
     * noise in someone else's queue view.
     */
    const unroutedByOutage = filedOnSurgeryQueue && surgeonUnresolved && lookupUnavailable;

    /**
     * NO SURGEON TIE, SO NOT A SURGERY TICKET - Wayne, 2026-12-07 (Rule 2).
     *
     * By here the caller's own surgeon and the record's physician have both been
     * tried. If the ask was already spent on this call (the app's refusal was the
     * ask, and it has been put to the caller once) and nobody resolved, the
     * request is filed by the need it states: an HVA Hub appointment request,
     * type 32, so the consult that establishes the surgeon gets booked. It is
     * NOT sent to Surgery with `routingAskExhausted`, which is what filed 8 of
     * 8 replayed calls into Surgery with no surgeon (2026-12-08). A surgeon the
     * app derives on its own still files in Surgery on the first attempt, because
     * the first attempt is still sent to the app as department 2.
     */
    // v313 (Wayne, 2026-12-10): a non-scheduling need (payment, post-op
    // question) keeps its Surgery ticket and the unassigned exit; the table routes it.
    const noSurgeonRefile = filedOnSurgeryQueue && !urgentSymptom && !lookup.providerId && surgeonAskExhausted &&
      noSurgeonNeedIsScheduling(description, cls?.requestReasonId);
    if (noSurgeonRefile && !lookup.locationId && !cleanLocation) {
      // Rule 1: the consult is booked at an office. No office anywhere, so ask.
      return missing(['location'], 'Which of our offices would be easiest for you to come to?');
    }
    // A Spanish call files exactly like an English one here (v320): the language never moves it to the OCS Hub.
    const noSurgeonDest = NO_SURGEON_FILING;
    const noSurgeonPair = noSurgeonRefile ? noSurgeonReason(description) : null;
    if (noSurgeonRefile) {
      console.warn(
        `[surgery] NO SURGEON TIE after the ask - filing to the ${noSurgeonDest.departmentName} as an appointment request ` +
          `(type ${noSurgeonDest.requestTypeId}), not to Surgery (Wayne 2026-12-07)`,
      );
    }

    const urgent = str(input.urgent).toLowerCase() === 'true' || cls?.urgent === true;

    /**
     * A POST-OPERATIVE SYMPTOM sits between the two priorities we had.
     *
     * On the queue's first live day this arrived and filed at medium:
     * "I had cataract surgery on my right eye, but it feels like there's
     * something stuck in my eye and I need to see the doctor." Surgery flagged
     * 0 of 32 tickets that day at any raised priority; tech flagged 18 of 57.
     *
     * It is NOT `urgent` — that flag tells the caller to seek emergency care or
     * dial 911, which is right for a detaching retina and wrong for a gritty
     * eye after a cataract operation. It is not routine either.
     *
     * Computed from the caller's own words rather than trusted from the model,
     * because the model is the thing that called it routine.
     */
    const postOpSymptom = !urgent && isSurgeryPostOpSymptom(description);
    /**
     * AND THE THIRD REASON TO RAISE IT: the outage, not the request.
     *
     * When the resolve never ran, the caller named their surgeon correctly and
     * we lost it — so the ticket lands on the queue that routes by surgeon with
     * nothing to route on, indistinguishable in a queue view from one whose
     * patient genuinely has no physician on file. Optical raises priority for
     * exactly this reason and it is the only signal available: there is no
     * staff-notes field on `CreateTicketParams`, and the description is a
     * patient-facing SMS body (docs/BACKEND_HANDOFF.md lists annotating it
     * under changes that made things worse).
     *
     * Never above `urgent`, and never for a name the lookup ran and rejected —
     * a raise that fires on every unresolved surgeon would mean nothing.
     */
    const priority = urgent || urgentSymptom
      ? URGENT_NON_TRANSFER_FILING.priority
      : postOpSymptom || unroutedByOutage ? 'high' : 'medium';

    /**
     * THE UNROUTED TICKET SAYS NOTHING TO THE PATIENT.
     *
     * There was an annotation here — "NO SURGEON ON THIS TICKET ... please
     * assign one before working it" — appended to `description`. Three lines
     * above, this file documents what `description` is: "Free text we send
     * becomes the body of a patient-facing SMS on the other side."
     *
     * So every unrouted ticket texted a patient an internal routing
     * instruction, and told them their record shows no physician. Written by me,
     * caught in review 2026-08-18, never shipped.
     *
     * There is nowhere else to put it. `CreateTicketParams` carries no
     * staff-only field — `unresolvedInfo` belongs to a different tool
     * (createTicketTool) and never reaches this payload. So the note is gone,
     * and the signal a coordinator actually works from is the one that was
     * always there: `provider_id` is null, and the ticket shows as unassigned.
     * The failure is also logged at error, above.
     *
     * A staff-notes field is the second ask in the ticketing change request.
     */
    /**
     * DEPLOY MARKER, and a live counter. Prints only when this call has
     * already been asked for the surgeon and still has none — the exact
     * population that used to end with no ticket. Absent from the logs, the
     * exit is not deployed and any conclusion drawn from a call is worthless
     * (CLAUDE.md, "How to tell whether a deploy actually took").
     */
    if (filedOnSurgeryQueue && surgeonAskExhausted && !lookup.providerId) {
      console.warn(
        '[surgery] SURGEON ASK ALREADY SPENT — filing UNASSIGNED rather than ' +
          'refusing a second time (operator ruling 2026-09-02). ' +
          `Caller said: ${surgeonName ? `"${surgeonName}"` : '(no surgeon given)'}`,
      );
    }

    // v313: the callback number is read back before the ticket files, and a
    // number the caller stated beats the caller ID (callbackConfirm.ts).
    const callback = decideCallback('file_surgery_ticket', callSid, callbackBase);
    if (callback.kind === 'ask') return callback.result;
    const filedCallback = callback.reason === 'not_read' ? normalizePhone(callbackBase) : callback.digits || PHONE_NOT_PROVIDED;
    // An extension belongs to the number it was said with: none when the gate filed another (Codex P2 on #577).
    const filedExtension = callback.reason !== 'not_read' && callback.digits !== callbackBase.replace(/\D/g, '').slice(-10) ? undefined : callbackExtension;

    const ticketParams: import('../../server/services/ticketingApiClient').CreateTicketParams = {
      ...ticketIdentityFields(callSid, first, last, str(input.date_of_birth)),
      departmentId: filedDepartmentId,
      requestTypeId: filedTypeId,
      requestReasonId: filedReasonId,
      patientFirstName: first,
      patientLastName: last,
      // Last ten digits, not the raw string and not all of `digits` — see
      // normalizePhone() in utils/phone.ts. The floor+ceiling above already
      // refused anything that isn't one plausible phone number, so this is
      // exactly ten digits or it wasn't reached. Traced 2026-08-21: the raw
      // string is what filed zero tickets across 3 calls / 32 POSTs over 14
      // days (their schema caps patientPhone at 20 chars, the raw string has
      // no upper bound). Safe format-wise: their own sendSMS() normalizer
      // strips non-digits and re-derives this same string before dialing out.
      patientPhone: filedCallback,
      patientEmail: str(input.email) || undefined,
      preferredContactMethod: 'phone',
      // Omitted entirely when the escape was taken. create-ticket takes these
      // as optional (traced 2026-09-03), and the columns are varchar(2)/(2)/(4)
      // so a word like "unavailable" could not be stored there even if we tried
      // — the status rides in the description instead, which is what staff read.
      ...(parts
        ? {
            patientBirthMonth: parts.month,
            patientBirthDay: parts.day,
            patientBirthYear: parts.year,
          }
        : {}),
      ...(lookup.locationId ? { locationId: lookup.locationId } : {}),
      ...(cleanLocation ? { locationOfLastVisit: cleanLocation } : {}),
      locationSource: input.locationSource === 'history' ? 'history' : 'caller',
      locationIdSource: input.locationSource === 'history' ? 'history' : 'caller',
      /**
       * THE SURGEON GOES ONLY ON A SURGERY TICKET.
       *
       * `detectCrossQueue` can file this call into Optical or the HVA Hub, and
       * those queues do not route by surgeon. Attaching the patient's operating
       * physician to a department-9 scheduling ticket assigns it to someone with
       * no part in that request. The note below was already gated; the fields
       * themselves were not. Found in review, 2026-08-18.
       */
      ...(filedOnSurgeryQueue && lookup.providerId ? { providerId: lookup.providerId } : {}),
      ...(filedOnSurgeryQueue && surgeonName ? { lastProviderSeen: surgeonName } : {}),
      /**
       * TAKE THE REQUEST RATHER THAN LOSE IT — operator ruling, 2026-09-02,
       * extending to surgery the exit optical already had for its own bounded
       * ask ("if you gate the location, the agent will ask and if no answer,
       * unassigned", 2026-09-01).
       *
       * The ticketing app refuses a department-2 ticket with no resolvable
       * surgeon. That refusal is a question the first time — the agent asks
       * the caller who their surgeon is and refiles. The SECOND time there is
       * nothing left to ask: the call ends and the request is gone. On
       * 2026-09-02 two of the six lost surgery requests died exactly there —
       * one caller had no provider anywhere on their record, the other named
       * a surgeon absent from the providers table entirely.
       *
       * So on a re-attempt this tells the app the ask has been spent, and it
       * files the ticket UNASSIGNED into department 2 with an advisory on the
       * audit trail instead of refusing again.
       *
       * THREE GUARDS, all load-bearing:
       *  - `surgeonAskExhausted` comes from the per-call refusal counter,
       *    which is keyed on a REAL CallSid — never from a model argument.
       *    Sent unconditionally this would switch the app's gate off, and
       *    department 2's provider fill has already been driven from ~98% to
       *    49% once by changes that looked smaller than this one.
       *  - `!lookup.providerId`, so a ticket that DID resolve a surgeon never
       *    claims to need manual routing.
       *  - `filedOnSurgeryQueue`, because a request `detectCrossQueue` sent to
       *    Optical or the HVA Hub is not gated on a surgeon at all.
       */
      ...(filedOnSurgeryQueue && surgeonAskExhausted && !lookup.providerId
        ? { routingAskExhausted: true }
        : {}),
      // The destination's office gate is independent of the surgeon ask.
      // Send this even if /lookup returned an id: the API already refused
      // that office (e.g. it cannot receive assignment), and re-asks must end.
      ...(officeAskExhausted ? { routingAskExhausted: true } : {}),
      description: filedDescriptionWithDobStatus,
      priority,
      callData: {
        agentUsed: 'surgery',
        ...(callSid ? { callSid } : {}),
        // Staff-only. Never the description — that is an SMS body.
        ...(dobStaffNote || filedExtension || callbackAlternateLine(callback)
          ? { transcript: [dobStaffNote, filedExtension ? `Callback extension: ${filedExtension}` : null, callbackAlternateLine(callback)].filter(Boolean).join('\n') }
          : {}),
      },
      // Guarded: callSid can be a sentinel ("unknown", "latest", ...), never
      // a real Twilio SID, when the retry lands on someone else's key.
      ...(isTwilioCallSid(callSid) ? { idempotencyKey: `call-${callSid}` } : {}),
    };
    // v321: a refill sent to Technicians is asked its drug and pharmacy once,
    // after every identity gate has passed (medicationAsk.ts).
    const medicationAsk = medicationAskBeforeFiling(callSid, SURGERY_FILE_TOOL, {
      departmentId: filedDepartmentId, text: description, medication, pharmacy,
    });
    if (medicationAsk) return medicationAsk;
    const res = await createTicketDurable(
      noSurgeonRefile
        ? refileWithoutSurgeon(ticketParams, description, { noteInDescription: true })
        : ticketParams,
    );

    if (!res.success || !res.ticketNumber) {
      // The POST failed. createTicketDurable has already put the payload in the
      // outbox if it could; this only decides what the agent says about it.
      //
      // A terminal refusal naming the surgeon is this queue's ASK: the line
      // below turns it into a question the agent puts to the caller. Count it,
      // so a second trip through here carries routingAskExhausted and the app
      // takes the request unassigned instead of refusing it again. Counted
      // separately for each destination's required field: a surgeon refusal
      // cannot spend the office ask, and an office refusal cannot spend the surgeon ask.
      if (res.terminal && res.missingField === 'surgeon') {
        noteGateRefusal(callSid, SURGERY_FILE_TOOL, 'surgeon');
      }
      if (filedDepartmentId === 1 && res.terminal
        && (res.missingField === 'office' || res.missingField === 'location')) {
        noteGateRefusal(callSid, SURGERY_FILE_TOOL, 'location');
      }
      return postFailureToolResult(res, 'file_surgery_ticket');
    }

    return {
      success: true,
      ticket_number: res.ticketNumber,
      // REPORT WHAT WAS FILED, not what the home queue classified it as.
      //
      // These used to report `cls`, the home-queue classification, even when
      // the ticket had been redirected. A live curl on 2026-08-13 filed "my
      // glasses broke at the hinge" into Optical and reported reason 542 —
      // department 3's catch-all, which is not on the ticket and not the
      // department's. The number the agent reads back has to be the number a
      // person will find.
      request_reason: urgentSymptom ? URGENT_FILING_REASON : noSurgeonRefile ? noSurgeonPair?.requestReason : redirect ? redirect.requestReason : cls.requestReason,
      request_reason_id: noSurgeonRefile ? noSurgeonPair?.requestReasonId ?? null : filedReasonId,
      priority,
      location_id: lookup.locationId ?? null,
      /**
       * REPORT WHAT WAS FILED, not what resolved.
       *
       * A redirected ticket deliberately carries no surgeon (the receiving queue
       * does not route by one), but the result used to report the provider that
       * had resolved anyway — so timelines and replays would show a redirected
       * ticket as assigned to a surgeon it never carried. Review, 2026-08-18.
       */
      provider_id: filedOnSurgeryQueue && !noSurgeonRefile ? lookup.providerId ?? null : null,
      // Where the surgeon came from, so a replay can tell "the caller named
      // them" apart from "we read it off the chart" without guessing.
      surgeon_source: filedOnSurgeryQueue && !noSurgeonRefile ? surgeonSource : 'none',
      // Say the number back. Callers ask for it, and staff quote it.
      ...(redirect || noSurgeonRefile
        ? {
            routed_to: redirect ? redirect.departmentName : noSurgeonDest.departmentName,
            routed_department_id: redirect ? redirect.departmentId : noSurgeonDest.departmentId,
          }
        : {}),
      message: redirect || noSurgeonRefile
        ? `Filed as ${res.ticketNumber} with our ${redirect ? redirect.departmentName : noSurgeonDest.departmentName} team. Read the ticket number back and say that team will follow up.`
        : urgentSymptom
          ? `Filed as ${res.ticketNumber}. Read the ticket number back to the caller.`
          : homeFiledMessage(res.ticketNumber),
      ...(noSurgeonRefile
        ? {
            // For the model, never read aloud. VA-95049 (2026-12-08): the agent told a caller "we
            // don't need one" about the surgeon, then the ticket filed with none.
            fix:
              'There is no surgeon for this caller, so this is an appointment request for a consult, not a surgery ticket. ' +
              'Say that: "I have put in a request for an appointment so our team can set up a consult." ' +
              'NEVER tell the caller a surgeon is not needed, and never say the surgery coordinator will follow up.',
          }
        : {}),
      // A repeat filing on this call answers for the ticket that exists, last.
      ...repeatFilingFields(res),
    };
  },
});
