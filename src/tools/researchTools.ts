/**
 * The tools the Research line (v305) needs: classify the call, then file the
 * message. Department 11. Modelled on PCP for what it does (answer general
 * questions, take a complete message) and on the queue lines for how it files,
 * with every guard they already run (queueLineGuards.ts).
 *
 * A COMPLETE MESSAGE, from Wayne's Dec 5 plan: the caller's name, their role
 * (patient, study participant, sponsor or monitor, another office), the study
 * or condition, what they need, a confirmed callback number, and the best time
 * to call. The name, role, need and number are required; the study and the
 * best time are asked ONCE, then the message files with what was given.
 *
 * NO TRANSFER (Wayne, 2026-12-09: no one is signed in to Research until the
 * line is live). The plan's PCP-style blind transfer is not built.
 *
 * THE ONE SAFETY CASE. A side-effect report files at URGENT priority in
 * Research (reason 225), and the agent gives the standard emergency advice.
 * An urgent eye symptom (sudden vision loss and the rest of the shipped list,
 * ai-bridge #124) files to After Hours exactly as on every other line, because
 * After Hours is staffed tonight and Research is not.
 *
 * DATE OF BIRTH. A patient or participant files nothing without one (v303,
 * `RESEARCH_FILES_WITHOUT_DOB`); a side effect or urgent symptom still files.
 * A sponsor, monitor or other office is not a patient and is not asked.
 */
import { rejectedOnTheCall, PHONE_NOT_PROVIDED, CALLBACK_NOTE_PREFIX, REJECTED_NUMBER_NOTE } from './callbackConfirm';
import { registerTool, missing, type ToolResult } from './registry';
import { str, isTwilioCallSid, normalizePhone } from './sharedPatientTools';
import { createTicketDurable, postFailureToolResult, repeatFilingFields } from '../services/durableTicketFiling';
import { onsetClarifyResult, urgentSymptomOnLine, URGENT_FILING_REASON } from '../services/urgentSymptomOnLine';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import { RESEARCH_FILES_WITHOUT_DOB } from '../config/surgeryIntakeRules';
import { ticketIdentityFields } from './ticketIdentity';
import { dobStatusNote } from './dobEscape';
import { callValue, noteCallValue, gateRefusalsSoFar, noteGateRefusal } from './gateAttempts';
import { RESEARCH_ROLE_VALUE, RESEARCH_ALERT_LINE, RESEARCH_ALERT_KEY_SUFFIX, CALLBACK_UNAVAILABLE_LINE } from './researchTaxonomy';
import { sanitizeForSms } from '../services/gsm7';
import { checkCallback, resolveDob, spokeSpanish, SPANISH_SPEAKER_LINE } from './queueLineGuards';
import {
  RESEARCH_CALLER_ROLES,
  RESEARCH_DEPARTMENT_ID,
  RESEARCH_EMERGENCY_ADVICE,
  RESEARCH_ROLE_TEXT,
  SIDE_EFFECTS_REASON_ID,
  classifyResearchRequest,
  isSideEffectReport,
  researchReasonById,
  roleIsAPatient,
  type ResearchCallerRole,
} from './researchTaxonomy';

const DETAILS_ASKED = 'research_details_asked';


registerTool({
  name: 'classify_research_request',
  layer: 'agent',
  timeoutMs: 1000,
  description:
    "Work out which research request this is, in the practice's own categories: a trial inquiry or " +
    'eligibility, a participant\'s study visit, compensation, documents or SIDE EFFECT, or a sponsor, ' +
    "monitor, protocol, data or IRB matter. Call it with the caller's own words before filing, and pass " +
    'its request_reason_id to file_research_ticket.',
  input_schema: {
    type: 'object',
    properties: {
      request_description: { type: 'string', description: 'What the caller needs, in their words.', askAs: 'What can we help you with today?' },
    },
    required: ['request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const { classification, isCatchAll } = classifyResearchRequest(str(input.request_description));
    const sideEffect = classification.requestReasonId === SIDE_EFFECTS_REASON_ID;
    return {
      success: true,
      classified: !isCatchAll,
      department_id: RESEARCH_DEPARTMENT_ID,
      request_type_id: classification.requestTypeId,
      request_reason: classification.requestReason,
      request_reason_id: classification.requestReasonId,
      ...(sideEffect
        ? {
            side_effect: true,
            fix:
              `This is a side-effect report: it files as urgent. Tell the caller now: "${RESEARCH_EMERGENCY_ADVICE}" ` +
              'Then take the message and file it with file_research_ticket straight away.',
          }
        : {}),
    };
  },
});

registerTool({
  name: 'file_research_ticket',
  layer: 'agent',
  timeoutMs: 30000,
  description:
    'File the message for the research team. This is the last step of the call. It needs the caller\'s ' +
    'name, their role, what they need and a callback number they CONFIRMED. Also pass the study or ' +
    'condition and the best time to call. For a patient or study participant it also needs their date ' +
    'of birth. Pass the request_reason_id from classify_research_request.',
  input_schema: {
    type: 'object',
    properties: {
      first_name: { type: 'string', description: "The caller's first name (the patient's, when a patient or participant calls for themselves).", askAs: 'May I please have your first name?' },
      last_name: { type: 'string', description: "The caller's last name.", askAs: 'And your last name?' },
      caller_role: {
        type: 'string',
        enum: [...RESEARCH_CALLER_ROLES],
        description: 'patient, participant (already in a study), sponsor_monitor (a sponsor, monitor or CRO), other_office, or other.',
        askAs: 'Are you a patient, a current study participant, a sponsor or monitor, or calling from another office?',
      },
      organization: { type: 'string', description: 'The company or office, for a sponsor, monitor or other office.' },
      date_of_birth: {
        type: 'string',
        description: "A patient's or participant's date of birth, exactly as said. ALWAYS pass it when given.",
        askAs: 'And may I please have the date of birth, starting with the month, then the day, then the year?',
      },
      study_or_condition: { type: 'string', description: 'Which study, or the condition it is about.', askAs: 'Which study is this about, or what condition?' },
      request_description: { type: 'string', description: 'What they need, in their words.', askAs: 'What can we help you with?' },
      callback_number: { type: 'string', description: 'The number to call back, read back and confirmed by the caller.', askAs: 'What is the best number to reach you?' },
      callback_confirmed: { type: 'boolean', description: 'True only after you read the number back and the caller said it is right.' },
      best_time: { type: 'string', description: 'The best time to reach them.', askAs: 'And what is the best time to reach you?' },
      side_effect: { type: 'boolean', description: 'True when a participant reports a side effect, a reaction or a new eye problem.' },
      caller_language: { type: 'string', description: "The language the call is in, e.g. 'es' for Spanish." },
      request_reason_id: { type: 'number', description: 'From classify_research_request.' },
      call_sid: { type: 'string', description: 'The call id, so a retry cannot double-file.' },
      caller_phone: { type: 'string', description: 'The number they called from.' },
      dialed_number: { type: 'string', description: 'The number they dialled.' },
    },
    // Only the request is schema-required: a side-effect report must file on a
    // partial call (v312). The handler asks for the rest of everything else.
    required: ['request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const first = str(input.first_name);
    const last = str(input.last_name);
    const dob = str(input.date_of_birth);
    const callSid = str(input.call_sid);
    const description = str(input.request_description);
    // A side-effect report is the one call that must never be lost to a gate:
    // a caller who reports one and hangs up must still leave a ticket (v312,
    // Wayne 2026-12-10). So it skips the role and callback-confirmation asks,
    // uses the number they called from when they gave none, and files flagged.
    const earlySideEffect =
      input.side_effect === true || isSideEffectReport(description, Number.isFinite(Number(input.request_reason_id)) ? Number(input.request_reason_id) : undefined);
    if (!earlySideEffect && (!first || !last)) {
      return missing(['first_name', 'last_name'].filter((k) => !str(input[k])), 'May I please have your first and last name?');
    }
    const role = (RESEARCH_CALLER_ROLES as readonly string[]).includes(str(input.caller_role))
      ? (str(input.caller_role) as ResearchCallerRole) : earlySideEffect ? 'participant' : null;
    // v305: the teardown sweep reads this, so a patient or participant the
    // tool refused for want of a date of birth is refused there too.
    if (role) noteCallValue(callSid, RESEARCH_ROLE_VALUE, role);
    if (!role) {
      return missing(['caller_role'], 'Are you a patient, a current study participant, a sponsor or monitor, or calling from another office?');
    }

    if (!str(input.callback_number) && !earlySideEffect) {
      return missing(['callback_number'], 'What is the best number to reach you?');
    }
    let cb = checkCallback(str(input.callback_number));
    let numberFromCallerId = false;
    if (!cb.ok && earlySideEffect) {
      const fromCaller = checkCallback(str(input.caller_phone));
      if (fromCaller.ok) {
        cb = fromCaller;
        numberFromCallerId = true;
      }
    }
    // A side-effect report with no usable number at all (none given, caller ID
    // withheld) still files, with the number marked unavailable (v312).
    const callbackUnavailable = !cb.ok && earlySideEffect;
    if (!cb.ok && !callbackUnavailable) return cb.result;
    // Wayne, 2026-12-10: a number the caller rejected is never filed; the request still files.
    const rejectedNumber = cb.ok && rejectedOnTheCall(callSid, normalizePhone(cb.base).replace(/\D/g, '').slice(-10));
    const phoneOnTicket = rejectedNumber ? PHONE_NOT_PROVIDED : cb.ok ? normalizePhone(cb.base) : 'n/a';
    const rejectedNote = rejectedNumber ? `${CALLBACK_NOTE_PREFIX}${REJECTED_NUMBER_NOTE}` : null;
    const extension = cb.ok ? cb.extension : undefined;
    const callbackConfirmed = !callbackUnavailable && !numberFromCallerId && input.callback_confirmed === true;
    // Wayne, 2026-12-10: a rejected number gets ONE ask for a replacement, then
    // the request files with no number and the staff note. Never dropped.
    if (rejectedNumber && !callbackConfirmed && !earlySideEffect) {
      if (gateRefusalsSoFar(callSid, 'file_research_ticket', 'number_after_no') === 0) {
        noteGateRefusal(callSid, 'file_research_ticket', 'number_after_no');
        return missing(
          ['callback_number'],
          "What's the best number to reach you?",
          'The caller said the number you have is not right. Ask exactly that and wait. Read the number they give back, ' +
            'then call file_research_ticket with it and callback_confirmed true. If they have none, call it again as is.',
        );
      }
    } else if (!callbackConfirmed && !earlySideEffect) {
      return missing(
        ['callback_confirmed'],
        'Is that the best number to reach you?',
        'Nothing was filed yet. Read the callback number back to the caller, wait for them to say it is right, then call ' +
          'file_research_ticket again with callback_confirmed true.',
      );
    }

    // The shipped urgent-symptom guard: an urgent eye symptom files to After Hours.
    const onLine = urgentSymptomOnLine({ callSid, callId: str(input.call_id), texts: [description] });
    // A recognised side-effect report files NOW, urgent with the After Hours
    // alert, and is never held for an onset or severity question: a caller who
    // hangs up on the question would leave nothing but the teardown (v312).
    if (onLine.status === 'clarify' && !earlySideEffect) return onsetClarifyResult('file_research_ticket', onLine.ask);
    const urgentSymptom = onLine.status === 'urgent';

    const named = Number(input.request_reason_id);
    const cls =
      (Number.isFinite(named) ? researchReasonById(named) : null) ?? classifyResearchRequest(description).classification;
    const sideEffect = !urgentSymptom && (input.side_effect === true || isSideEffectReport(description, cls.requestReasonId));
    const reason = sideEffect ? researchReasonById(SIDE_EFFECTS_REASON_ID)! : cls;

    const study = str(input.study_or_condition);
    const bestTime = str(input.best_time);
    if (!urgentSymptom && !sideEffect && (!study || !bestTime) && !callValue(callSid, DETAILS_ASKED) && isTwilioCallSid(callSid)) {
      noteCallValue(callSid, DETAILS_ASKED, '1');
      const asks = [!study && 'which study or condition is this about', !bestTime && 'what is the best time to reach you'].filter(Boolean);
      return missing(
        [!study && 'study_or_condition', !bestTime && 'best_time'].filter(Boolean) as string[],
        `And ${asks.join(', and ')}?`,
        'Nothing was filed yet. Ask these one at a time, then call file_research_ticket again. Asked once: if they do not know, file with what you have.',
      );
    }

    // v303 for a patient or participant; a business caller has no birthday to give.
    let parts: { month: string; day: string; year: string } | null = null;
    let dobStatus: ReturnType<typeof dobStatusNote> | undefined;
    if (roleIsAPatient(role)) {
      const d = resolveDob({
        callSid, first, last, dob, toolName: 'file_research_ticket', lane: 'research',
        filesWithoutDob: RESEARCH_FILES_WITHOUT_DOB, urgent: urgentSymptom || sideEffect, noAsk: sideEffect,
      });
      if ('refusal' in d) return d.refusal;
      parts = d.parts;
      dobStatus = d.status ? dobStatusNote(d.status) : undefined;
    }

    const spanish = spokeSpanish(callSid, str(input.caller_language));
    const org = str(input.organization);
    const lines = [
      spanish ? SPANISH_SPEAKER_LINE : '',
      sideEffect ? 'SIDE EFFECT REPORT — urgent. Confirm on callback that the caller has had emergency advice.' : '',
      description,
      `Caller role: ${RESEARCH_ROLE_TEXT[role]}${org ? ` (${org})` : ''}`,
      study ? `Study / condition: ${study}` : '',
      bestTime ? `Best time to call: ${bestTime}` : '',
      callbackUnavailable
        ? CALLBACK_UNAVAILABLE_LINE
        : callbackConfirmed ? 'Callback number confirmed with the caller.' : 'CALLBACK UNCONFIRMED — verify the number before calling.',
    ].filter(Boolean);
    const filedDescription = sanitizeForSms(lines.join('\n')).value;

    const departmentId = urgentSymptom ? URGENT_NON_TRANSFER_FILING.departmentId : RESEARCH_DEPARTMENT_ID;
    // The urgent path (v312): a side-effect report also alerts After Hours, the
    // staffed queue, because Research has no staff yet. Filed FIRST and on its
    // own idempotency key, so the alert exists even if the Research filing
    // fails or the caller is gone; a failure here never blocks the Research
    // ticket (the durable outbox retries it).
    let alertNumber: string | undefined;
    if (sideEffect && !urgentSymptom) {
      const alert = await createTicketDurable({
        ...(roleIsAPatient(role) ? ticketIdentityFields(callSid, first, last, dob) : {}),
        departmentId: URGENT_NON_TRANSFER_FILING.departmentId,
        requestTypeId: URGENT_NON_TRANSFER_FILING.requestTypeId,
        requestReasonId: URGENT_NON_TRANSFER_FILING.requestReasonId,
        patientFirstName: first,
        patientLastName: last,
        patientPhone: phoneOnTicket,
        preferredContactMethod: 'phone',
        ...(parts ? { patientBirthMonth: parts.month, patientBirthDay: parts.day, patientBirthYear: parts.year } : {}),
        description: sanitizeForSms([RESEARCH_ALERT_LINE, spanish ? SPANISH_SPEAKER_LINE : '', description].filter(Boolean).join('\n')).value,
        priority: URGENT_NON_TRANSFER_FILING.priority,
        callData: {
          agentUsed: 'research',
          ...(callSid ? { callSid } : {}),
          transcript: [RESEARCH_ALERT_LINE, rejectedNote, callbackUnavailable ? CALLBACK_UNAVAILABLE_LINE : callbackConfirmed ? '' : 'CALLBACK UNCONFIRMED — verify the number before calling.'].filter(Boolean).join('\n'),
        },
        ...(isTwilioCallSid(callSid) ? { idempotencyKey: `call-${callSid}${RESEARCH_ALERT_KEY_SUFFIX}` } : {}),
      });
      alertNumber = alert.success ? alert.ticketNumber : undefined;
    }

    const res = await createTicketDurable({
      ...(roleIsAPatient(role) ? ticketIdentityFields(callSid, first, last, dob) : {}),
      departmentId,
      requestTypeId: urgentSymptom ? URGENT_NON_TRANSFER_FILING.requestTypeId : reason.requestTypeId,
      requestReasonId: urgentSymptom ? URGENT_NON_TRANSFER_FILING.requestReasonId : reason.requestReasonId,
      patientFirstName: first,
      patientLastName: last,
      patientPhone: phoneOnTicket,
      preferredContactMethod: 'phone',
      ...(parts ? { patientBirthMonth: parts.month, patientBirthDay: parts.day, patientBirthYear: parts.year } : {}),
      description: filedDescription,
      priority: urgentSymptom || sideEffect ? 'urgent' : 'medium',
      callData: {
        agentUsed: 'research',
        ...(callSid ? { callSid } : {}),
        ...(dobStatus || rejectedNote || extension
          ? { transcript: [dobStatus, rejectedNote, extension ? `Callback extension: ${extension}` : null].filter(Boolean).join('\n') }
          : {}),
      },
      ...(isTwilioCallSid(callSid) ? { idempotencyKey: `call-${callSid}` } : {}),
    });
    if (!res.success || !res.ticketNumber) return postFailureToolResult(res, 'file_research_ticket');

    return {
      success: true,
      ticket_number: res.ticketNumber,
      department_id: departmentId,
      request_reason: urgentSymptom ? URGENT_FILING_REASON : reason.requestReason,
      request_reason_id: urgentSymptom ? URGENT_NON_TRANSFER_FILING.requestReasonId : reason.requestReasonId,
      marked_urgent: urgentSymptom || sideEffect,
      callback_confirmed: callbackConfirmed,
      ...(callbackUnavailable ? { callback_unavailable: true } : {}),
      ...(sideEffect && !urgentSymptom ? { alerted_after_hours: !!alertNumber, ...(alertNumber ? { after_hours_ticket: alertNumber } : { after_hours_alert_pending: true }) } : {}),
      spanish_marked: spanish,
      ...(urgentSymptom ? { routed_to: 'After Hours', routed_department_id: departmentId } : {}),
      message: urgentSymptom || sideEffect
        ? `Filed as ${res.ticketNumber}, marked urgent. Read the ticket number back. If you have not yet, say: "${RESEARCH_EMERGENCY_ADVICE}"`
        : `Filed as ${res.ticketNumber}. Read the ticket number back and say the research team will call them back.`,
      ...repeatFilingFields(res),
    };
  },
});
