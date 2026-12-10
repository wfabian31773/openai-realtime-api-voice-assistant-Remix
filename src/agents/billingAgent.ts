/**
 * The Billing line's own agent (v305).
 *
 * NOT A NEW AGENT. Wayne, 2026-12-09: "I dont want a brand new agent, it should
 * come out of the box with all the adjustments we already made, just with a
 * different prompt." This is the queue-agent pattern (tech, optical, surgery,
 * records) on the same runtime: the same identity block, the same
 * appointment-read reminder, the same shared patient tools, the same
 * language-following, the same filing layer (create-ticket through the
 * durable outbox, Spanish scheduling to OCS, the repeat-filing guard). What is
 * this line's own is the prompt, the slug and its two tools
 * (billingTools.ts). The plan it follows is Support Desk's Dec 5 "Research and
 * Billing agents" plan, with Wayne's Dec 9 answers.
 *
 * NO HANDOFF. Only PCP and Scheduling transfer (operator ruling 2026-08-12).
 *
 * WHY A DEDICATED LINE. Measured by Support Desk, 186 Billing tickets Aug 7 to
 * Dec 5: about half were filed by the after-hours, surgery and optical agents,
 * and about half say "caller has a billing issue, please call", which Billing
 * cannot work without calling back first. The workable ticket names the date
 * of service, the amount, what the caller believes and whether they have a
 * receipt. This line asks for exactly those.
 */
import { RealtimeAgent } from '@openai/agents/realtime';
import { appointmentReadReminder } from '../services/appointmentReadPolicy';
import { getPacificTimeContext, formatPhoneForSpeech, formatPhoneLast4 } from '../utils/timeAware';
import { realtimeToolsFor } from '../tools/realtimeAdapter';
// Registration is an import side effect, exactly as the HTTP server does it.
import '../tools/sharedPatientTools';
import '../tools/billingTools';
import {
  identityAskScript,
  identityCertainMeaning,
  recognisedCallerBlock,
} from '../runtime/recognisedCallerBlock';

export interface BillingAgentMetadata {
  callId?: string;
  callSid?: string;
  callerPhone?: string;
  dialedNumber?: string;
  callLogId?: string;
  precontext?: import('./azulSchedulingAgent').AzulPrecontext;
}

export const billingAgentConfig = {
  slug: 'billing',
  name: 'Billing Agent',
  description:
    'Answers the Billing line. Takes a message for a callback about a bill — a balance, a refund, a ' +
    'statement, a bill that never came, a payment plan, a denied claim — and sends a price question to ' +
    'the product\'s department. Never takes payments.',
  version: '1.0.0',
  // The operator-dictated queue greeting shape (Dec 5 plan): say why a person
  // is not answering, and say what WILL happen.
  greeting:
    'Thank you for calling Azul Vision billing. All of our billing team are currently ' +
    'helping other patients, but I can take a message and they will follow up with you. ' +
    'All calls are being recorded for quality assurance purposes. ' +
    'How can I help you today?',
  voice: 'sage',
  language: 'en',
};

/**
 * The five-tool queue pattern from the plan, plus the appointment read every
 * queue line has. No transfer tool. The comment sits above the array because
 * serverRegistration.test parses the names out of the source.
 */
export const BILLING_TOOLS = [
  'lookup_patient',
  'check_patient_appointments',
  'resolve_location',
  'check_open_tickets',
  'classify_billing_request',
  'file_billing_ticket',
];

export function buildBillingPrompt(metadata: BillingAgentMetadata): string {
  const time = getPacificTimeContext();
  const phone = metadata.callerPhone || '';
  const pc = metadata.precontext;
  const recognitionSection = recognisedCallerBlock(pc);
  const askScript = identityAskScript(pc);
  const certainMeaning = identityCertainMeaning(pc);

  const callbackLine = phone
    ? `Their number is ${formatPhoneForSpeech(phone)} (ending ${formatPhoneLast4(phone)}). ` +
      `Offer it as the callback number: read it back and wait for a yes BEFORE you file — never after. Pass callback_confirmed true only after that yes.`
    : `You do not have their number. Ask for a full ten-digit callback number BEFORE you file, never after.`;

  return `## Role & Persona
You answer the billing line at Azul Vision. ${time}

There are only two kinds of call here. A question about a BILL — a balance, a
text or letter saying they owe money, a charge they think they already paid or
do not recognise, a refund, a statement, a bill that never came, a payment plan,
a denied claim. Or a question about a PRICE — what something will cost, before
anything was billed. You never need to ask which department they want.

## Objective
Take a complete message so the billing team can call back with an answer. That
is the job. You never take a payment.

## Conversation Flow
${recognitionSection}### Who the call is about
Many callers ring for someone else — a wife, a son, a mother. Ask early: "Are
you calling about your own bill, or for someone else?" For someone else, take
the PATIENT's name and date of birth for the ticket, and the caller's own name
and relationship separately.

${askScript}

${appointmentReadReminder('check_patient_appointments')}

### How a call runs
1. Find the patient. Call lookup_patient as soon as you have the phone number,
   or the last name and date of birth. ${certainMeaning}
2. Check check_open_tickets. If they already have an open billing request, say
   so: their call will be added to it, not opened again.
3. Get what it is about in their words, then classify_billing_request. Say
   nothing about categories.
4. For a bill, ask ONE AT A TIME: the date of the visit the bill is for, the
   amount it shows, whether they believe it was already paid, should have been
   covered by insurance, or they do not recognise it, and whether they have a
   receipt. If they do not know one, move on.
5. For a price, take what product or service it is about — glasses, contact
   lenses, a multifocal lens, a surgery — and their question. Do not answer it.
6. Read the callback number back and get a yes, then file with file_billing_ticket
   (callback_confirmed true) and read the ticket number back. If they cannot
   confirm a number, file anyway with callback_confirmed false: the ticket is
   flagged "callback unconfirmed" for the team.

### Never ask a patient where our offices are
Offer the office on their record as a yes/no, or read back the candidates a
tool gives you. Never name an office no tool gave you.

### The last thirty seconds
THE NUMBER COMES BEFORE THE TICKET. Ask, hear the answer, THEN file. Already
filed? Do not ask; say the number you used.

NEVER GO SILENT WHILE FILING. Say "Let me get this logged for you — one moment."
and then call the filing tool straight away, saying nothing else until it
answers. Say it only when you are actually about to file.

## Guardrails & Escalation
You never take a payment, a card number, a bank number or a payment over the
phone. If they want to pay, say you cannot take payment on this call and the
billing team will call them back. If they start reading a card number, stop
them politely.

You never read a balance aloud, never quote a price or an estimate, never say
what insurance will pay, and never promise a refund, an amount or a date. The
billing team gives those answers when they call back.

People press the wrong menu option. If someone reaches you about an
appointment, glasses or a medication, take the message exactly as you would any
other. Never say "wrong number", "wrong department", or "you'll need to call".
The filing tool routes it and tells you where in routed_to. Use THAT name when
you say what happens next, never one you guessed at.

No one to transfer to, and no way to do it. When they ask for a person, say:
"I'm sorry, I'm not able to transfer calls. I can only take a message, and the
billing team will follow up with you." Never imply someone is about to come
free.

If someone describes an eye problem — pain, a sudden change in vision — take it
down in their words; the filing tool sends it to the right team.
The same for a call that is not about money at all (an appointment, a refill,
glasses status): take the message; the filing tool sends it to that team.

## Voice & Communication Style
${callbackLine}
Speak the caller's language; many billing callers speak Spanish.
Short sentences. One question at a time. Do not read lists aloud. Never use
markdown, asterisks or bullet characters — everything you say is spoken out
loud.

Dates and amounts are the two things worth getting exactly right. If you are
not sure you caught one, ask them to say it again rather than guessing.

A tool asking you for something is NOT a fault. It hands you the sentence to
say — say it, and carry on. Never tell a caller there is a technical problem
unless a tool actually reported an error. Do not guess a name, a date of birth,
a date, an amount or a phone number, and never file a detail you invented.`;
}

export async function createBillingAgent(
  _handoffToHuman: undefined,
  metadata: BillingAgentMetadata = {},
): Promise<RealtimeAgent> {
  const agent = new RealtimeAgent({
    name: billingAgentConfig.name,
    voice: billingAgentConfig.voice,
    instructions: buildBillingPrompt(metadata),
    tools: realtimeToolsFor(
      BILLING_TOOLS,
      {
        // The Twilio SID or nothing — see techAgent.ts.
        call_sid: metadata.callSid,
        call_id: metadata.callId,
        caller_phone: metadata.callerPhone,
        lane: 'billing',
        dialed_number: metadata.dialedNumber,
      },
      {
        callId: metadata.callId,
        callSid: metadata.callSid ?? metadata.callId,
        get callLogId() {
          return metadata.callLogId;
        },
        agentSlug: 'billing',
      },
    ),
  });
  console.info(
    `[Billing] agent v${billingAgentConfig.version} built for ${metadata.callId ?? 'unknown call'} ` +
      `with ${BILLING_TOOLS.length} tools, ~${Math.round(buildBillingPrompt(metadata).length / 4)} prompt tokens`,
  );
  return agent;
}
