/**
 * The tools the Billing line (v305) needs, and nothing else: classify the call,
 * then file it. Built on the queue-agent pattern (tech, optical, surgery,
 * records), with every guard those tools already run — see queueLineGuards.ts.
 *
 * WAYNE'S RULINGS, 2026-12-09 (Support Desk's chat, 12:03–12:06 PM ET):
 *   - Two kinds of call. A question about a bill files in Billing (department
 *     4). A price question files with the product's department: multifocal to
 *     Surgery, glasses to Optical (billingTaxonomy.ts).
 *   - The agent never takes a payment; it takes a message for a callback.
 *   - Never read a balance aloud, take a card number, promise a refund or a
 *     date, or quote a price (the prompt; a card number that reaches a tool
 *     argument is removed here before anything is filed).
 *   - Spanish is spoken and marked on the ticket.
 *   - Callers calling for someone else are handled: the patient's name and date
 *     of birth go on the ticket, the caller's name and relationship beside it.
 *   - Open Billing tickets are checked first (check_open_tickets), and the
 *     ticketing app appends a repeat call to the open ticket (`consolidated`).
 *   - Captured every time: date of birth, date of service, amount, what the
 *     caller believes (already paid / should be covered / does not recognise
 *     it) and whether they have a receipt. The last four are asked ONCE as a
 *     group, then the ticket files with whatever was given (a request that
 *     reaches Billing short of a detail is recoverable; a caller turned away is
 *     not). The date of birth is the v303 rule: no ticket without one.
 *
 * NO HANDOFF. Only PCP and Scheduling transfer (operator ruling 2026-08-12).
 */
import { rejectedOnTheCall, PHONE_NOT_PROVIDED, CALLBACK_NOTE_PREFIX, REJECTED_NUMBER_NOTE } from './callbackConfirm';
import { registerTool, missing, type ToolResult } from './registry';
import { EMAIL_FIELD_DESCRIPTION, LAST_NAME_ASK, LAST_NAME_FIELD_DESCRIPTION } from './contactCaptureGuidance';
import { str, isTwilioCallSid, normalizePhone } from './sharedPatientTools';
import { createTicketDurable, postFailureToolResult, repeatFilingFields } from '../services/durableTicketFiling';
import { onsetClarifyResult, urgentSymptomOnLine, URGENT_FILING_REASON } from '../services/urgentSymptomOnLine';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import { BILLING_FILES_WITHOUT_DOB } from '../config/surgeryIntakeRules';
import { ticketIdentityFields } from './ticketIdentity';
import { dobStatusNote } from './dobEscape';
import { callValue, noteCallValue } from './gateAttempts';
import { checkCallback, resolveDob, spokeSpanish, SPANISH_SPEAKER_LINE } from './queueLineGuards';
import {
  BILLING_DEPARTMENT_ID,
  CALLER_BELIEFS,
  CALLER_BELIEF_TEXT,
  billingLineElsewhere,
  billingReasonById,
  classifyBillingRequest,
  redactCardNumbers,
  type CallerBelief,
} from './billingTaxonomy';

/** The per-call marker that the details question has been asked once. */
const DETAILS_ASKED = 'billing_details_asked';
/** The per-call marker that the callback number has been read back once. */
const CALLBACK_ASKED = 'billing_callback_asked';
const CALLBACK_UNCONFIRMED_LINE = 'CALLBACK UNCONFIRMED — the caller did not confirm this number; verify it before calling.';

const CARD_FIX =
  'A card number was in what you sent. It was NOT filed. This line never takes card numbers or payments: ' +
  'tell the caller you cannot take payment information on this call and the billing team will call them back.';

// ---------------------------------------------------------------- what kind

registerTool({
  name: 'classify_billing_request',
  layer: 'agent',
  timeoutMs: 1000,
  description:
    "Work out which of the two billing calls this is, in the practice's own categories: a question " +
    'about a bill (balance, refund, statement, a bill that never came, a payment plan, a denied claim, ' +
    'an EOB, collections), or a question about a PRICE before anything was billed. Call it with the ' +
    "caller's own words before filing, and pass its request_reason_id to file_billing_ticket.",
  input_schema: {
    type: 'object',
    properties: {
      request_description: {
        type: 'string',
        description: "What the caller wants, in their words. e.g. 'I got a bill for $80 but I paid my copay at the visit'.",
        askAs: 'Can you tell me a bit more about the bill or the charge?',
      },
    },
    required: ['request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    const c = classifyBillingRequest(redactCardNumbers(str(input.request_description)).value);
    return {
      success: true,
      kind: c.kind,
      classified: !c.isCatchAll,
      department_id: c.departmentId,
      request_type_id: c.requestTypeId,
      request_reason: c.requestReason,
      request_reason_id: c.requestReasonId,
      ...(c.kind === 'price'
        ? {
            fix:
              `A price question goes to our ${c.departmentName} team, who will call back. Never quote a price, ` +
              'an estimate or what insurance will pay. Take the message and file it with file_billing_ticket.',
          }
        : c.isCatchAll
          ? { fix: 'Nothing specific matched, so this files as "Other - See Description". Make sure the description says what they asked.' }
          : {}),
    };
  },
});

// ---------------------------------------------------------------- file it

registerTool({
  name: 'file_billing_ticket',
  layer: 'agent',
  timeoutMs: 30000,
  description:
    'File the message for a callback. This is the last step of the call. It needs the PATIENT\'s name ' +
    'and date of birth (even when someone else is calling) and a confirmed callback number. For a ' +
    'bill, also pass the date of service, the amount, what the caller believes and whether they have ' +
    'a receipt. Never pass a card number. Pass the request_reason_id from classify_billing_request.',
  input_schema: {
    type: 'object',
    properties: {
      first_name: { type: 'string', description: "The PATIENT's first name.", askAs: 'May I please have the patient\'s first name?' },
      last_name: { type: 'string', description: LAST_NAME_FIELD_DESCRIPTION, askAs: LAST_NAME_ASK },
      date_of_birth: {
        type: 'string',
        description: "The PATIENT's date of birth, exactly as said. ALWAYS pass it when given — leaving it out is what refuses the ticket.",
        askAs: 'And may I please have the date of birth, starting with the month, then the day, then the year?',
      },
      callback_number: { type: 'string', description: 'Best number to reach the caller, confirmed with them.', askAs: 'What is the best number to reach you?' },
      request_description: { type: 'string', description: 'What they need, in their words. Never a card number.', askAs: 'What can we help you with?' },
      date_of_service: { type: 'string', description: 'The visit date the bill is for, as they said it.', askAs: 'What was the date of the visit this bill is for?' },
      amount: { type: 'string', description: 'The amount on the bill or text, as they said it.', askAs: 'And what amount does it show?' },
      caller_belief: {
        type: 'string',
        enum: [...CALLER_BELIEFS],
        description: 'What the caller believes: already_paid, should_be_covered (insurance should pay), does_not_recognize the charge, or other.',
        askAs: 'Do you believe it was already paid, that insurance should have covered it, or do you not recognize the charge?',
      },
      has_receipt: { type: 'string', enum: ['yes', 'no', 'unknown'], description: 'Whether they have a receipt or proof of payment.', askAs: 'Do you have a receipt for it?' },
      caller_name: { type: 'string', description: "The CALLER's name, when they are calling for someone else." },
      caller_relationship: { type: 'string', description: "The caller's relationship to the patient when calling for someone else: spouse, son, daughter, parent, caregiver, other." },
      caller_language: { type: 'string', description: "The language the call is in, e.g. 'es' for Spanish." },
      request_reason_id: { type: 'number', description: 'From classify_billing_request.' },
      email: { type: 'string', description: EMAIL_FIELD_DESCRIPTION },
      callback_confirmed: { type: 'boolean', description: 'True only after you read the number back and the caller said it is right. If they cannot confirm one, leave it out: the ticket files flagged "callback unconfirmed".' },
      call_sid: { type: 'string', description: 'The call id, so a retry cannot double-file.' },
      caller_phone: { type: 'string', description: 'The number they called from.' },
      dialed_number: { type: 'string', description: 'The number they dialled.' },
    },
    required: ['first_name', 'last_name', 'callback_number', 'request_description'],
  },
  handler: async (input): Promise<ToolResult> => {
    // No card number reaches any stored field (Codex, PR #570).
    const first = redactCardNumbers(str(input.first_name)).value;
    const last = redactCardNumbers(str(input.last_name)).value;
    const dob = str(input.date_of_birth);
    const callSid = str(input.call_sid);

    const cb = checkCallback(str(input.callback_number));
    if (!cb.ok) return cb.result;

    // No card number is ever filed, logged or read back.
    const desc = redactCardNumbers(str(input.request_description));
    const amountRaw = redactCardNumbers(str(input.amount));
    const cardSeen = desc.removed || amountRaw.removed;
    const description = desc.value;
    const amount = amountRaw.removed ? '' : amountRaw.value;

    // ai-bridge #124: this line cannot transfer, so an urgent symptom files to
    // After Hours, exactly as on the other queue lines.
    const onLine = urgentSymptomOnLine({ callSid, callId: str(input.call_id), texts: [description] });
    if (onLine.status === 'clarify') return onsetClarifyResult('file_billing_ticket', onLine.ask);
    const urgentSymptom = onLine.status === 'urgent';

    // A confirmed callback number (the Research pattern): read it back and get
    // a yes. Asked once; a caller who cannot confirm one is filed anyway, with
    // a flag, because a message with a doubtful number beats a caller turned
    // away. An urgent symptom is never held for it.
    const callbackConfirmed = input.callback_confirmed === true;
    if (!callbackConfirmed && !urgentSymptom && isTwilioCallSid(callSid) && !callValue(callSid, CALLBACK_ASKED)) {
      noteCallValue(callSid, CALLBACK_ASKED, '1');
      return missing(
        ['callback_confirmed'],
        'Is that the best number to reach you?',
        'Nothing was filed yet. Read the callback number back to the caller and wait for a yes, then call file_billing_ticket again with callback_confirmed true. ' +
          'If they cannot confirm a number, call it again with callback_confirmed false and it files flagged "callback unconfirmed".' +
          (cardSeen ? ` ${CARD_FIX}` : ''),
      );
    }

    // Which of the two calls. The model's reason stands only when it is one of
    // the nine Billing reasons AND the words are a bill; a price always goes to
    // the product's department, whatever reason was passed.
    const clsBilling = classifyBillingRequest(description);
    // Not about money at all (an appointment, a refill, glasses status): the
    // shared cross-queue router sends it where the other queue lines would.
    const elsewhere = billingLineElsewhere(description);
    const cls = elsewhere
      ? {
          kind: 'other' as const, departmentId: elsewhere.departmentId, departmentName: elsewhere.departmentName,
          requestTypeId: elsewhere.requestTypeId, requestReasonId: elsewhere.requestReasonId, requestReason: elsewhere.requestReason,
          isCatchAll: false,
        }
      : clsBilling;
    const named = Number(input.request_reason_id);
    const billReason = cls.kind === 'bill' && Number.isFinite(named) ? billingReasonById(named) : null;
    const departmentId = urgentSymptom ? URGENT_NON_TRANSFER_FILING.departmentId : cls.departmentId;
    const requestTypeId = urgentSymptom ? URGENT_NON_TRANSFER_FILING.requestTypeId : billReason?.requestTypeId ?? cls.requestTypeId;
    const requestReasonId = urgentSymptom ? URGENT_NON_TRANSFER_FILING.requestReasonId : billReason?.requestReasonId ?? cls.requestReasonId;
    const requestReason = urgentSymptom ? URGENT_FILING_REASON : billReason?.requestReason ?? cls.requestReason;

    // The details a Billing clerk works from. Asked once, as a group, on a
    // bill; never a gate after that.
    const dateOfService = str(input.date_of_service);
    const belief = (CALLER_BELIEFS as readonly string[]).includes(str(input.caller_belief))
      ? (str(input.caller_belief) as CallerBelief) : null;
    const receipt = ['yes', 'no'].includes(str(input.has_receipt)) ? str(input.has_receipt) : '';
    if (!urgentSymptom && cls.kind === 'bill' && !callValue(callSid, DETAILS_ASKED)) {
      const gaps = [
        !dateOfService && 'date_of_service',
        !amount && 'amount',
        !belief && 'caller_belief',
        !receipt && 'has_receipt',
      ].filter(Boolean) as string[];
      if (gaps.length && isTwilioCallSid(callSid)) {
        noteCallValue(callSid, DETAILS_ASKED, '1');
        return missing(
          gaps,
          'So the billing team can look into it before they call, ' +
            [
              !dateOfService && 'what was the date of the visit',
              !amount && 'what amount does it show',
              !belief && 'do you believe it was already paid, should have been covered, or do you not recognize it',
              !receipt && 'and do you have a receipt',
            ].filter(Boolean).join(', ') + '?',
          'Nothing was filed yet. Ask these ONE AT A TIME, then call file_billing_ticket again with the answers. ' +
            'This is asked once: if they do not know, file with what you have.' + (cardSeen ? ` ${CARD_FIX}` : ''),
        );
      }
    }

    // v303: no ticket without the PATIENT's date of birth; an urgent symptom
    // still files without one.
    const d = resolveDob({
      callSid, first, last, dob, toolName: 'file_billing_ticket', lane: 'billing',
      filesWithoutDob: BILLING_FILES_WITHOUT_DOB, urgent: urgentSymptom,
    });
    if ('refusal' in d) return d.refusal;

    const spanish = spokeSpanish(callSid, str(input.caller_language));
    const callerName = str(input.caller_name);
    const relationship = str(input.caller_relationship);
    const forSomeoneElse = Boolean(relationship && !/^(?:self|patient|me|myself)$/i.test(relationship)) || Boolean(callerName);

    const lines = [
      spanish ? SPANISH_SPEAKER_LINE : '',
      cls.kind === 'price' && !urgentSymptom ? 'Price question — taken on the Billing line and routed here. No price was quoted.' : '',
      description,
      callbackConfirmed ? '' : CALLBACK_UNCONFIRMED_LINE,
      forSomeoneElse ? `Caller: ${callerName || 'name not given'}${relationship ? ` (${relationship})` : ''}, calling for the patient` : '',
      dateOfService ? `Date of service: ${dateOfService}` : '',
      amount ? `Amount: ${amount}` : '',
      belief ? CALLER_BELIEF_TEXT[belief] : '',
      receipt ? `Receipt: ${receipt === 'yes' ? 'Yes' : 'No'}` : '',
    ].filter(Boolean);
    const { sanitizeForSms } = await import('../services/gsm7');
    // Every field, not just the request: no card number reaches the ticket.
    const filedDescription = redactCardNumbers(sanitizeForSms(lines.join('\n')).value).value;

    // Wayne, 2026-12-10: a number the caller rejected is never filed; the request still files.
    const rejectedNumber = rejectedOnTheCall(callSid, normalizePhone(cb.base).replace(/\D/g, '').slice(-10));
    const staffNote = [
      d.status ? dobStatusNote(d.status) : undefined,
      rejectedNumber ? `${CALLBACK_NOTE_PREFIX}${REJECTED_NUMBER_NOTE}` : callbackConfirmed ? undefined : CALLBACK_UNCONFIRMED_LINE,
    ].filter(Boolean).join('\n') || undefined;
    const res = await createTicketDurable({
      ...ticketIdentityFields(callSid, first, last, dob),
      departmentId,
      requestTypeId,
      requestReasonId,
      patientFirstName: first,
      patientLastName: last,
      patientPhone: rejectedNumber ? PHONE_NOT_PROVIDED : normalizePhone(cb.base),
      patientEmail: redactCardNumbers(str(input.email)).value || undefined,
      preferredContactMethod: 'phone',
      ...(d.parts ? { patientBirthMonth: d.parts.month, patientBirthDay: d.parts.day, patientBirthYear: d.parts.year } : {}),
      description: filedDescription,
      priority: urgentSymptom ? URGENT_NON_TRANSFER_FILING.priority : 'medium',
      callData: {
        agentUsed: 'billing',
        ...(callSid ? { callSid } : {}),
        ...(staffNote || cb.extension
          ? { transcript: [staffNote, cb.extension ? `Callback extension: ${redactCardNumbers(cb.extension).value}` : null].filter(Boolean).join('\n') }
          : {}),
      },
      ...(isTwilioCallSid(callSid) ? { idempotencyKey: `call-${callSid}` } : {}),
    });

    if (!res.success || !res.ticketNumber) return postFailureToolResult(res, 'file_billing_ticket');

    const routedName = urgentSymptom ? 'After Hours' : cls.departmentName;
    const routedElsewhere = departmentId !== BILLING_DEPARTMENT_ID;
    const appended = res.consolidated === true;
    return {
      success: true,
      ticket_number: res.ticketNumber,
      department_id: departmentId,
      request_reason: requestReason,
      request_reason_id: requestReasonId,
      spanish_marked: spanish,
      callback_confirmed: callbackConfirmed,
      ...(routedElsewhere ? { routed_to: routedName, routed_department_id: departmentId } : {}),
      ...(appended ? { added_to_open_ticket: true } : {}),
      message: appended
        ? `Added to the open request ${res.ticketNumber}. Tell the caller it was added to their existing request and our ${routedElsewhere ? routedName : 'billing'} team will follow up.`
        : routedElsewhere
          ? `Filed as ${res.ticketNumber} with our ${routedName} team. Read the ticket number back and say that team will call them back.`
          : `Filed as ${res.ticketNumber}. Read the ticket number back and say the billing team will call them back.`,
      fix:
        'Never promise a refund, a date or an amount, never read a balance aloud, and never quote a price.' +
        (cardSeen ? ` ${CARD_FIX}` : ''),
      ...repeatFilingFields(res),
    };
  },
});
