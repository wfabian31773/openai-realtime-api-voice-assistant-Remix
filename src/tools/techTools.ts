import { ticketIdentityFields } from './ticketIdentity';
/**
 * The tools a Clinical Tech Support agent needs, and nothing else.
 *
 * This is the practice's largest queue — 9,288 tickets in 90 days, 103 a day —
 * and it is the medication queue: refills, glaucoma drops, prior
 * authorizations, pharmacy problems, and the paperwork around them.
 *
 * WHAT IS DIFFERENT FROM THE OTHER TWO QUEUES
 *
 *   Optical hard-requires a LOCATION, because one optician per office IS the
 *   assignment rule. Surgery attaches one when it can and never blocks on it.
 *   Tech Support is different again: a medication request is actionable without
 *   an office, but almost never without a PROVIDER — somebody has to sign the
 *   prescription. The live evidence is already in the data: descriptions
 *   carrying "NEEDS HUMAN REVIEW — could not complete on the call. Missing:
 *   provider name or doctor" are the answering service's own hard-require
 *   firing, and it is the right instinct.
 *
 *   So this tool ASKS for the prescriber and files without one rather than
 *   refusing — a refill request that reaches the queue late is recoverable, and
 *   a caller turned away because they cannot name their doctor is not.
 *
 * THE PHARMACY IS THE OTHER HALF OF A REFILL. A refill with no pharmacy is a
 * task somebody has to ring back about, so it is collected and passed through,
 * but it is likewise not a gate.
 *
 * NO HANDOFF. Operator ruling 2026-08-12: only PCP and Scheduling transfer.
 */
import { homeFiledMessage } from './filedTeam';
import { registerTool, missing, refuseDob, dobRefusalCopy, type ToolResult } from './registry';
import { EMAIL_FIELD_DESCRIPTION, LAST_NAME_ASK, LAST_NAME_FIELD_DESCRIPTION } from './contactCaptureGuidance';
import { str, isTwilioCallSid, normalizePhone } from './sharedPatientTools';
import { splitCallbackExtension } from '../utils/phone';
import { decideDobEscape, dobStatusNote, dobEscapeMarker, type DobStatus } from './dobEscape';
import { createTicketDurable, postFailureToolResult, repeatFilingFields } from '../services/durableTicketFiling';
import { higherPriority, type TicketPriority } from '../services/ticketPriority';
import { loggableLookupError } from '../services/loggableTicketingError';
import { verifiedDobFor } from './verifiedIdentity';
import { spokenDobAnywhereFor } from './spokenDob';
import { TECH_FILES_WITHOUT_DOB } from '../config/surgeryIntakeRules';
import { onsetClarifyResult, urgentSymptomOnLine, URGENT_FILING_REASON } from '../services/urgentSymptomOnLine';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import { callValue, noteCallValue } from './gateAttempts';
import { decideCallback, callbackAlternateLine, PHONE_NOT_PROVIDED } from './callbackConfirm';
import { hubBookingOfficeAsk } from './hubBookingOffice';
import { pharmacyCallerDrugAsk } from './medicationAsk';

/** Reason 155, Glaucoma Medication Refill: the one reason that files high. */
const GLAUCOMA_REFILL_REASON = 155;
/** Prescription Refill Request, Eye Drop Refill and department 3's catch-all. */
const GENERIC_REFILL_REASONS = new Set([153, 154, 542]);
/** The per-call value holding the priority this call's ticket was filed at. */
const FILED_PRIORITY = 'tech_filed_priority';
/**
 * What the agent hears when a medication ticket went in with no prescriber.
 * One ask, never a second: a caller who already said they do not know is not
 * asked again, and the team finds the prescriber from the chart.
 */
/** A provider value that is the caller saying they do not know who it was. */
const CALLER_DOES_NOT_KNOW =
  /^\s*(?:unknown|unspecified|not (?:known|sure|specified|provided|identified|remembered)|(?:caller )?(?:does ?n[o']t|do ?n[o']t) (?:know|remember)|can'?t remember|cannot remember|desconocido|no recuerda|no especificado)\b/i;
export const PRESCRIBER_NOTE =
  'No prescriber captured. Only if you have not asked yet, ask once who prescribed it. ' +
  'If the caller already said they do not know or cannot remember, do not ask again: ' +
  'say the team will find it from their chart.';

// ---------------------------------------------------------------- what kind

registerTool({
  name: 'classify_tech_request',
  layer: 'agent',
  timeoutMs: 1000,
  description:
    "Work out which kind of request this is, in the practice's own categories. " +
    "Call it with the caller's own words once you understand what they need, and " +
    'before filing. It knows the medication categories — glaucoma drops, post-surgery ' +
    'drops, refills, prior authorizations, pharmacy transfers — as well as records, ' +
    'forms and referrals, so it always returns something. Pass its request_reason_id ' +
    'to file_tech_ticket.',
  input_schema: {
    type: 'object',
    properties: {
      request_description: {
        type: 'string',
        description:
          "What the caller wants, in their words. e.g. 'I need a refill of my " +
          "Latanoprost sent to the CVS on Foothill'.",
        askAs: 'Can you tell me a bit more about what you need?',
      },
    },
    required: ['request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const { classifyTechRequest, TECH_DEPARTMENT_ID } = await import('./techTaxonomy');
    const { classification, isCatchAll } = classifyTechRequest(str(input.request_description));

    return {
      success: true,
      classified: !isCatchAll,
      department_id: TECH_DEPARTMENT_ID,
      request_type: classification.requestType,
      request_type_id: classification.requestTypeId,
      request_reason: classification.requestReason,
      request_reason_id: classification.requestReasonId,
      ...(isCatchAll
        ? {
            // For the model, not the caller — `message` is what gets spoken.
            fix:
              'Nothing matched, so this is filed as "Other - See Description". That is a ' +
              'real category, not a guess — but it means the description is the only thing ' +
              'the team has. Make sure it says what they actually asked for.',
          }
        : {}),
    };
  },
});

// ---------------------------------------------------------------- file it

registerTool({
  name: 'file_tech_ticket',
  layer: 'agent',
  timeoutMs: 30000,
  description:
    'File the request for the clinical tech support team. This is the last step of ' +
    "the call. It needs the patient's name, date of birth and a callback number. For " +
    'a medication request also get the PRESCRIBING DOCTOR and the PHARMACY — a refill ' +
    'without a prescriber is one somebody has to ring back about. Pass the ' +
    'request_reason_id from classify_tech_request.',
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
      request_reason_id: { type: 'string', description: 'From classify_tech_request.' },
      medication: { type: 'string', description: 'The medication by name, if they gave one.', askAs: 'Which medication is it?' },
      pharmacy: { type: 'string', description: 'Pharmacy name and cross-street or city.', askAs: 'Which pharmacy should it go to?' },
      provider: { type: 'string', description: 'The prescribing doctor.', askAs: 'Which doctor prescribed it?' },
      location: { type: 'string', description: 'The office they attend, if it came up.' },
      email: { type: 'string', description: EMAIL_FIELD_DESCRIPTION },
      call_sid: { type: 'string', description: 'The call id, so a retry cannot double-file.' },
      caller_phone: { type: 'string', description: 'The number they called from.' },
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
    if (onLine.status === 'clarify') return onsetClarifyResult('file_tech_ticket', onLine.ask);
    const urgentSymptom = onLine.status === 'urgent';

    const { TECH_DEPARTMENT_ID, techReasonById, classifyTechRequest, classifyTech } = await import('./techTaxonomy');

    // The reason must be one of THIS department's, whatever we were handed.
    // Department 3 is where reason 153 actually belongs, so the guard here is
    // not about keeping 153 out — it is about keeping Optical's and Surgery's
    // reasons out, and about never inventing one.
    const named = input.request_reason_id ? Number(input.request_reason_id) : NaN;
    // The medication and the pharmacy are the two facts a refill cannot be
    // worked without, and both are routinely lost between the call and the
    // ticket. Putting them on their own lines means a technician reads them
    // rather than hunting for them in a paragraph.
    const medication = str(input.medication);
    const pharmacy = str(input.pharmacy);
    let cls =
      (Number.isFinite(named) ? techReasonById(named) : null) ??
      classifyTechRequest(description).classification;
    // A GLAUCOMA DRUG FILED AS AN ORDINARY REFILL (v256). The model passes the
    // reason classify_tech_request gave it, and that tool read only the
    // description, spelt right: "Lomigan" or "terzolamide", or a drug named only
    // in the medication field, came back as an eye drop refill and filed at
    // medium priority. Only the three generic refill reasons are read again,
    // over the description and the medication together; a reason that says
    // something more specific (a prior authorization, a pharmacy transfer)
    // stands, as it does when the drug is spelt right.
    if (GENERIC_REFILL_REASONS.has(cls.requestReasonId) && classifyTech(`${description}\n${medication}`)?.requestReasonId === GLAUCOMA_REFILL_REASON) {
      cls = techReasonById(GLAUCOMA_REFILL_REASON) ?? cls;
    }
    const body = [
      description,
      medication ? `\n\nMedication: ${medication}` : '',
      pharmacy ? `\nPharmacy: ${pharmacy}` : '',
    ].join('');

    // Free text becomes the body of a patient-facing SMS on the other side. One
    // character outside GSM-7 turns a 160-character segment into 70 and makes
    // the message far more exposed to US carrier A2P filtering.
    const { sanitizeForSms } = await import('../services/gsm7');
    const cleanDescription = sanitizeForSms(body);
    if (cleanDescription.changed) {
      console.info('[Tech] description normalised to GSM-7 before filing');
    }

    const { sanitizeProviderName, sanitizeLocationName } = await import(
      '../services/ticketFieldSanitizers'
    );
    const providerVerdict = sanitizeProviderName(str(input.provider));
    const cleanProvider = providerVerdict.value;
    // Only an explicit "not known" answer means the caller was asked. A
    // schedule word dropped as not-a-provider ("A-Scan", "technician") says
    // nothing about the prescriber (Codex review of #618).
    // "First available", "on-call", "any doctor" are scheduling wishes, not an
    // answer to who prescribed it (Codex round 2, #618).
    const callerDoesNotKnowPrescriber =
      providerVerdict.dropped && CALLER_DOES_NOT_KNOW.test(str(input.provider));
    const cleanLocation = sanitizeLocationName(str(input.location)).value;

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
        console.info('[tech] date of birth taken from the verified record for this call');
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
        console.info('[tech] date of birth taken from what the caller said on this call');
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
      const escape = decideDobEscape(callSid, 'file_tech_ticket', dob);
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
       * WAYNE, 2026-12-08: "tighten the tech, optical and records lines the same
       * way" as surgery (#562, Rule 1). No ticket without a date of birth: keep
       * asking, in the same words. An urgent symptom keeps filing to After
       * Hours without one (`TECH_FILES_WITHOUT_DOB`).
       */
      if (!TECH_FILES_WITHOUT_DOB && !urgentSymptom) {
        const copy = dobRefusalCopy(dob);
        return refuseDob(callSid, first, last, copy.message, copy.fix);
      }
      dobStatus = escape.status;
      console.info(dobEscapeMarker('file_tech_ticket', dobStatus, callSid));
    }

    // Resolve the prescriber and office to ids when we have names. Not a gate:
    // this queue's own hard-require lives in the ticketing app, and a refill
    // that arrives without a resolved provider is recoverable in a way a
    // refused call is not.
    const lookup =
      cleanProvider || cleanLocation
        ? await ticketingApiClient.lookupProviderAndLocation({
            ...(cleanProvider ? { providerName: cleanProvider } : {}),
            ...(cleanLocation ? { locationName: cleanLocation } : {}),
          })
        : // Nothing to look up. That is a ran-and-matched-nothing, not an
          // outage — say so explicitly so `lookupWasUnavailable` cannot read
          // a bare object as a failure.
          {
            success: true,
            outcome: 'no_match' as const,
            providerId: undefined,
            locationId: undefined,
            locationMatches: [],
            error: undefined,
          };

    /**
     * A LOOKUP THAT NEVER RAN IS NOT A PRESCRIBER WHO DOES NOT EXIST.
     *
     * `lookupProviderAndLocation` used to catch its own error and answer
     * `{success:false}` — the same shape as a name that matched nobody. Optical
     * read only `locationId`, collapsed the two, and on 2026-08-31 told 43
     * callers their real office did not exist; see `LookupOutcome` in
     * ticketingApiClient. This queue never told anyone anything, which is its
     * own failure: a prescriber the caller named correctly went in the bin with
     * no trace, on the queue that files 103 tickets a day and cannot work a
     * refill without somebody to sign it.
     *
     * Nothing here refuses. The module header is explicit that the prescriber
     * is not a gate, and a caller sent away because they cannot name their
     * doctor is not recoverable. So the request is taken exactly as before, and
     * what changes is that the loss is visible: the caller's words still travel
     * in `lastProviderSeen` / `locationOfLastVisit`, the ids are omitted rather
     * than sent null, this logs loudly, and the priority is raised so a
     * technician sees a ticket that needs a name resolved.
     *
     * NOT in the description — that becomes the body of a patient-facing SMS,
     * and `docs/BACKEND_HANDOFF.md` lists annotating it under changes that made
     * things worse. There is no staff-notes field on `CreateTicketParams`.
     */
    const lookupUnavailable = lookupWasUnavailable(lookup);
    const lostToOutage =
      lookupUnavailable &&
      ((Boolean(cleanProvider) && !lookup.providerId) ||
        (Boolean(cleanLocation) && !lookup.locationId));
    if (lostToOutage) {
      console.error(
        `[tech] ✗ PROVIDER LOOKUP UNAVAILABLE — filing ` +
          `'${cleanProvider || cleanLocation}' with no id. This ticket needs manual ` +
          `assignment. Cause: ${loggableLookupError(lookup)}`,
      );
    }

    // Sight-preserving medication. A patient out of glaucoma drops is not a
    // routine refill: pressure rises within days and the damage does not come
    // back. The practice gave it its own reason; this gives it its own urgency.
    //
    // An outage raises it too, for the reason above — never for a name the
    // lookup ran and rejected, which is an ordinary fact about the call.
    const priority = urgentSymptom
      ? URGENT_NON_TRANSFER_FILING.priority
      : cls.requestReasonId === GLAUCOMA_REFILL_REASON || lostToOutage ? 'high' : 'medium';

    // ONE ENDPOINT, ALWAYS. create-ticket, with the department stated.
    // Never submit-ticket: it re-derives the DEPARTMENT server-side and
    // defaults to 8, which is how VA-50811 reached nobody.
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
    const { detectCrossQueue } = await import('./queueRouting');
    // An urgent filing is never redirected: its note would go in the SMS body.
    const redirect = urgentSymptom ? null : detectCrossQueue(description, TECH_DEPARTMENT_ID);
    const filedDepartmentId = urgentSymptom ? URGENT_NON_TRANSFER_FILING.departmentId : redirect?.departmentId ?? TECH_DEPARTMENT_ID;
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
        `[tech] routed to ${redirect.departmentName} (dept ${redirect.departmentId}) — ` +
          `${redirect.requestReason}`,
      );
    }

    // v313: the callback number is read back before the ticket files, and a
    // number the caller stated beats the caller ID (callbackConfirm.ts).
    // v336: a booking redirected to the HVA Hub asks for the office once when
    // neither the caller nor the record holds one (hubBookingOffice.ts).
    const hubOfficeAsk = hubBookingOfficeAsk({
      callSid, tool: 'file_tech_ticket', filedDepartmentId, redirected: Boolean(redirect), reasonId: redirect?.requestReasonId,
      namedOffice: cleanLocation, first, last, dob,
    });
    if (hubOfficeAsk) return hubOfficeAsk;
    // v343: a pharmacy on the line is asked once which medication, before filing.
    const pharmacyDrugAsk = urgentSymptom
      ? null
      : pharmacyCallerDrugAsk(callSid, 'file_tech_ticket', { departmentId: filedDepartmentId, text: description, medication });
    if (pharmacyDrugAsk) return pharmacyDrugAsk;
    const callback = decideCallback('file_tech_ticket', callSid, callbackBase);
    if (callback.kind === 'ask') return callback.result;
    const filedCallback = callback.reason === 'not_read' ? normalizePhone(callbackBase) : callback.digits || PHONE_NOT_PROVIDED;
    // An extension belongs to the number it was said with: none when the gate filed another (Codex P2 on #577).
    const filedExtension = callback.reason !== 'not_read' && callback.digits !== callbackBase.replace(/\D/g, '').slice(-10) ? undefined : callbackExtension;

    const res = await createTicketDurable({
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
      ...(lookup.providerId ? { providerId: lookup.providerId } : {}),
      ...(lookup.locationId ? { locationId: lookup.locationId } : {}),
      ...(cleanLocation ? { locationOfLastVisit: cleanLocation } : {}),
      locationSource: input.locationSource === 'history' ? 'history' : 'caller',
      locationIdSource: input.locationSource === 'history' ? 'history' : 'caller',
      lastProviderSeen: cleanProvider || undefined,
      description: filedDescriptionWithDobStatus,
      priority,
      callData: {
        agentUsed: 'tech',
        ...(callSid ? { callSid } : {}),
        // Staff-only. Never the description — that is an SMS body.
        ...(dobStaffNote || filedExtension || callbackAlternateLine(callback)
          ? { transcript: [dobStaffNote, filedExtension ? `Callback extension: ${filedExtension}` : null, callbackAlternateLine(callback)].filter(Boolean).join('\n') }
          : {}),
      },
      // Guarded: callSid can be a sentinel ("unknown", "latest", ...), never
      // a real Twilio SID, when the retry lands on someone else's key.
      ...(isTwilioCallSid(callSid) ? { idempotencyKey: `call-${callSid}` } : {}),
    });

    if (!res.success || !res.ticketNumber) {
      return postFailureToolResult(res, 'file_tech_ticket');
    }

    // WHAT THE AGENT MAY SAY ABOUT URGENCY (v256). The prompt told the model to
    // say a glaucoma request was being marked urgent, and the model said it of
    // drop refills, post-op drops, prior authorizations and symptoms too: 24 of
    // 109 tech calls whose agent said "urgent" in the 14 days to 2026-11-20 got
    // only a medium ticket. The ticket's priority is this tool's to say.
    // The priority is the one the filing layer says the ticket holds, read
    // from the payload that was SENT (`filedPriority`), never from this
    // call's arguments: an outbox row the worker still owns keeps its first
    // payload, and a later filing raises the ticket only when the app
    // confirms it landed (Codex P1 and the github-actions P1 on #504). The
    // call keeps the highest priority confirmed so far, so a ticket an
    // earlier addition raised is not later called normal. Nothing is noted
    // before the POST: an unknown priority promises nothing.
    const filedPriority = higherPriority(
      callValue(callSid, FILED_PRIORITY) as TicketPriority | undefined,
      res.filedPriority,
    );
    if (filedPriority) noteCallValue(callSid, FILED_PRIORITY, filedPriority);
    // The filing layer knows a FLOOR on the ticket's priority, never a
    // ceiling: a filing consolidated onto a ticket that is already high, or an
    // addition the worker sends later, can leave the ticket above what this
    // call saw. So the agent is told a priority only when it is high, and a
    // ticket not known to be high is never called normal (github-actions P2s
    // on #504, heads `5065f2d4` and `07e615b6`).
    const markedUrgent = filedPriority === 'high';
    const urgencyFix = markedUrgent
      ? 'This request is filed at high priority. You may tell the caller it is marked urgent.'
      : 'This request is not confirmed as high priority. Do not tell the caller it is urgent or marked urgent, and do not say what priority it has.';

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
      request_reason: urgentSymptom ? URGENT_FILING_REASON : redirect ? redirect.requestReason : cls.requestReason,
      request_reason_id: filedReasonId,
      priority: filedPriority ?? 'unknown',
      marked_urgent: markedUrgent,
      fix: urgencyFix,
      provider_id: lookup.providerId ?? null,
      // Say plainly what is missing, so the agent can still ask before the call
      // ends rather than the technician chasing it tomorrow.
      // Only when the ticket actually stayed on the medication queue. A
      // glasses request routed to Optical does not need a prescriber, and the
      // live curl on 2026-08-13 returned that note on exactly that.
      //
      // ASK ONCE (Observatory tech:question_repetition, 2026-12-17). The old
      // note told the agent to "ask who prescribed it if there is still time"
      // on every ticket without a prescriber, including the ones where it had
      // asked and the caller said they did not know, so the agent asked again
      // after reading the ticket number: 14 tech calls in the 14 days to
      // 2026-12-17 (src/tools/prescriberAskedOnce20261217.test.ts). A provider
      // the agent passed as "unknown" means it asked: no note at all.
      ...(cleanProvider || redirect || callerDoesNotKnowPrescriber ? {} : { note: PRESCRIBER_NOTE }),
      ...(redirect
        ? { routed_to: redirect.departmentName, routed_department_id: redirect.departmentId }
        : {}),
      message: redirect
        ? `Filed as ${res.ticketNumber} with our ${redirect.departmentName} team. Read the ticket number back and say that team will follow up.`
        : urgentSymptom
          ? `Filed as ${res.ticketNumber}. Read the ticket number back to the caller.`
          : homeFiledMessage(res.ticketNumber),
      // A repeat filing on this call answers for the ticket that exists, last.
      ...repeatFilingFields(res, urgencyFix),
    };
  },
});
