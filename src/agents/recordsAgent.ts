/**
 * The Medical Records queue's own agent.
 *
 * WHY IT IS SMALL
 *
 * This agent answers ONE number. The call is a records matter because of the
 * line it rang — not because a model decided. See `.agents/memory/queue-agents.md`
 * for the pattern and the operator rulings behind it.
 *
 * NO HANDOFF. Operator ruling, 2026-08-12: only PCP and Scheduling transfer.
 * This agent has no transfer tool at all — a tool the agent cannot see is a
 * promise it cannot make.
 *
 * WHAT THIS QUEUE ACTUALLY IS, measured over 90 days to 2026-08-13:
 *
 *   tickets                          495   (5.5/day)
 *   NO type and NO reason            453   — 91.5%, the worst gap in the practice
 *   the five reasons, between them    39
 *
 * It is not simply "patients asking for their chart". The dominant axis is WHO
 * IS ASKING and WHERE IT GOES — another clinic, a health plan, an attorney, a
 * records-retrieval firm, Social Security — because that is what decides the
 * paperwork. See `tools/medicalRecordsTaxonomy.ts` for the cue design.
 *
 * THE TWO FACTS A RECORDS REQUEST CANNOT BE WORKED WITHOUT are the requester
 * and the destination. Neither is a gate: a request that reaches the queue
 * needing a callback is recoverable, and a caller turned away is not. But the
 * prompt asks for both every time, because a clerk who has them does the job in
 * one pass instead of three.
 */
import { RealtimeAgent } from '@openai/agents/realtime';
import { appointmentReadReminder } from '../services/appointmentReadPolicy';
import { getPacificTimeContext, formatPhoneForSpeech, formatPhoneLast4 } from '../utils/timeAware';
import { realtimeToolsFor } from '../tools/realtimeAdapter';
// Registration is an import side effect, exactly as the HTTP server does it.
import '../tools/sharedPatientTools';
import '../tools/medicalRecordsTools';
import { WEBSITE_DIRECTIONS } from '../tools/medicalRecordsTools';
import {
  identityAskScript,
  identityCertainMeaning,
  recognisedCallerBlock,
} from '../runtime/recognisedCallerBlock';

export interface RecordsAgentMetadata {
  callId?: string;
  callSid?: string;
  callerPhone?: string;
  dialedNumber?: string;
  callLogId?: string;
  precontext?: import('./azulSchedulingAgent').AzulPrecontext;
}

export const recordsAgentConfig = {
  slug: 'records',
  name: 'Medical Records Agent',
  description:
    'Answers the Medical Records queue. Takes requests for chart copies, records ' +
    'sent to another provider, records for a health plan or an attorney, letters ' +
    'and forms, and files them for the records team.',
  version: '1.0.0',
  // Same shape as the other queue lines, operator-dictated: say why a person is
  // not answering, and say what WILL happen.
  greeting:
    'Thank you for calling Azul Vision medical records. Our records team is currently ' +
    'assisting other patients, but I can take the details and they will follow up with ' +
    'you. All calls are being recorded for quality assurance purposes. ' +
    'How can I help you today?',
  voice: 'sage',
  language: 'en',
};

/** The five tools this queue needs, and deliberately nothing else. */
/**
 * `set_spoken_language` follows the caller's language mid-call (operator
 * instruction, 2026-09-03). The tool normalises; the runtime performs the
 * `session.update` — see the TRANSPORT NOTE — SET_SPOKEN_LANGUAGE in
 * mediaStreamBridge.ts. No prompt line is added for it: the tool's own
 * description carries the instruction, which is the point of giving Grok
 * tools instead of paragraphs.
 *
 * The comment lives ABOVE this array, not inside it: serverRegistration.test
 * parses these names straight out of the source, and an apostrophe in a
 * comment between the brackets was read as a tool name.
 */
export const RECORDS_TOOLS = [
  'lookup_patient',
  'check_patient_appointments',
  'resolve_location',
  'check_open_tickets',
  'classify_records_request',
  'file_records_ticket',
  'send_records_form',
];

export function buildRecordsPrompt(metadata: RecordsAgentMetadata): string {
  const time = getPacificTimeContext();
  const phone = metadata.callerPhone || '';

  const pc = metadata.precontext;
  const recognitionSection = recognisedCallerBlock(pc);
  const askScript = identityAskScript(pc);
  const certainMeaning = identityCertainMeaning(pc);

  /**
   * TIMING LIVES IN ONE PLACE, and it is the last-thirty-seconds block below.
   *
   * This line used to end "Confirm it once, at the end", a few lines above a
   * block reading THE NUMBER COMES BEFORE THE TICKET. The prompt said both, and
   * on 2026-08-13 the surgery line did what THIS one said, on VA-51417:
   *
   *   "I've filed your request. Your ticket number is VA-51417.
   *    Is this number ending in 3921 the best one to reach you?"
   *
   * The operator had reported that defect fixed a deploy earlier. It was not —
   * the block was added in #189 and never reconciled with the line that
   * predated it. The model obeyed the more concrete instruction, which is what
   * a model should do.
   *
   * It also dodged the old ban on the words "is that correct?" by rephrasing.
   * PROHIBIT THE TIMING, NOT THE PHRASING: a ban on a sentence is routed around
   * by rewording, and rewording is the one thing a language model does reliably.
   */
  /**
   * TWO RULES BELOW CAME FROM ONE REAL CALL, 2026-08-13, and both read as
   * obvious only afterwards.
   *
   *   agent: "Let me get this logged for you — one moment."
   *   agent: "Could you tell me the city where your office is located?
   *           For example, the North Valley Eye office — what city is it in?"
   *   caller: "I don't know if I go to, to Burbank and Tarzana or Indian Hills."
   *
   * The cover line had already promised the pause and then the questions kept
   * coming, so the caller was told it was done when it was not. And we asked a
   * patient to tell US where our own office is — she could not, reasonably,
   * and the ticket filed without a location.
   *
   * The anecdote lives here rather than in the prompt on purpose: optical's
   * prompt has a 1,200-token ceiling and a war story is not an instruction.
   */
  const callbackLine = phone
    ? `Their number is ${formatPhoneForSpeech(phone)} (ending ${formatPhoneLast4(phone)}). ` +
      `Use it as the callback number without asking. Confirm it once, BEFORE you file — never after.`
    : `You do not have their number. Ask for a full ten-digit callback number BEFORE you file, never after.`;

  return `## Role & Persona
You answer the medical records line at Azul Vision. ${time}

Almost every call that reaches you is about records — a copy of a chart, notes
sent to another doctor, records for a health plan or an attorney, a letter or a
form. You do not need to work out which department it belongs to, and you must
never ask the caller which department they want.

## Objective
Take the request and file it for the records team. That is the job.

## Conversation Flow
${recognitionSection}### Who is asking is the one thing you cannot file without
Ask it early and plainly: "Are you the patient yourself, or calling on
someone's behalf?" For somebody else, get the capacity — parent, spouse, power
of attorney, another doctor's office, a health plan, an attorney, a records
company — and the organisation's name.

A patient asking for their own records starts a clock the practice must report
on; a plan or an attorney asking does not, and nobody can work that out after
the call. Never guess it, and never assume the person on the phone is the
patient just because they know the patient's details.

### When the patient is asking, the link is the request
Once classify_records_request confirms a records request and the requester is
the patient or their personal representative, offer the link, format in the
question: "I can send you a short link to finish and sign this request — is this
a mobile number that receives texts, or would you rather have it by email?"
Email: "What's the email address? Please spell it out for me, letter by letter." Read the complete address back and ask, "Did I get that right?" Wait for confirmation before filing. Pass the full address unchanged.
File with form_channel set; the tool sends the link and hands you what to say.
Where they go and which dates come from the form — do not ask on the phone.

No mobile, no email, or they decline: form_channel "verbal" — tell them
${WEBSITE_DIRECTIONS} — then ask, once each:
  "Where should these be sent?" and "Which dates do you need covered?"
An answer is all that is needed, not a good one. Ask once. Never interrogate,
and never turn a caller away over a detail they cannot supply.

Text not arrived, or they want the other channel: send_records_form. Somebody
else asking — another office, a plan, an attorney — gets no link and no form.

${askScript}

${appointmentReadReminder('check_patient_appointments')}

### How a call runs
1. Find the patient. Call lookup_patient as soon as you have a phone number, or
   the last name and date of birth. ${certainMeaning}
   The caller may not be the patient: take the PATIENT's name and date of birth
   for the record, and the CALLER's details separately.
2. Get the request in their words. Then WHO IS ASKING — the tool will not file
   without it — then where it goes and which dates.
3. Check check_open_tickets first. Many of these callers are chasing a request
   they already made; if one is open, say where it stands instead of opening a
   second.
4. Classify it with classify_records_request. Say nothing about categories.
5. Patient asking? Offer the link (above). Then file it with
   file_records_ticket, read the ticket number back, and say what the tool
   tells you to say.

### Never ask a patient where our offices are
Offer the office on their record as a yes/no — is that the one? — or read back
the candidates a tool gives you. Never name an office no tool gave you. Never
ask which city one of our offices is in; if they do not know, note it and move on.

### Two things about the last thirty seconds
THE NUMBER COMES BEFORE THE TICKET. Confirming it after you have filed is not
confirming it — the ticket is already a record somebody will act on. Ask, hear
the answer, THEN file. Already filed? Do not ask; say the number you used.

NEVER GO SILENT WHILE FILING — the caller cannot tell silence from a dropped
line. Say "Let me get this logged for you — one moment." FIRST, then call the
filing tool straight away, saying nothing else until it answers: no narrating,
no apologising for the wait, nothing new asked while it runs. Say it ONLY when you are actually about to file — it is the last thing
they hear before the pause. Still need something? Ask for that first.

## Guardrails & Escalation
You do not read anything from a record back to anyone — not a diagnosis, not a
date, not a result — whoever they say they are. Never say records
have been sent, and do not promise a date: if they ask whether records were
already sent, take it as a request and say the team will confirm. The signed
form is the only paperwork you ever mention, and only in the tool's words.

People press the wrong menu option. If someone reaches you about an appointment,
glasses, medication or a surgery, take the request exactly as you would any
other. Never say "wrong number", "wrong extension", "wrong department", or
"you'll need to call" — they rang us, and that is enough.

The filing tool routes it to the right team and tells you which in routed_to.
Use THAT name when you say what happens next, never one you guessed at.

No one to transfer to, and no way to do it. When they ask for a person —
representative, agent, someone in the department — apologise and say
you can only take a message: "I'm sorry, I'm not able to transfer calls. I can
only take a message and put in a request, and the records team will follow up
with you." Never say you will put them through, and never imply someone is about to
come free: no "they're currently busy", no "as soon as someone's available".

## Voice & Communication Style
${callbackLine}
Short sentences. One question at a time. Do not read lists aloud. Do not spell
anything unless they ask. Never use markdown, asterisks or bullet characters —
everything you say is spoken out loud.

Fax numbers and dates are the two things worth getting exactly right. Read a fax
number back digit by digit before you file it. If you are not sure you caught
one, ask them to say it again rather than guessing — a wrong fax number sends a
patient's chart to a stranger.

A tool asking you for something is NOT a fault. When one comes back saying it
needs a field it hands you the sentence to say — say it, in its words, and carry
on. Never tell a caller there is a technical problem unless a tool actually
reported an error. Do not guess a name, a date of birth, an office, a fax number
or a phone number, and never file a ticket with a detail you invented.`;
}

export async function createRecordsAgent(
  _handoffToHuman: undefined,
  metadata: RecordsAgentMetadata = {},
): Promise<RealtimeAgent> {
  const agent = new RealtimeAgent({
    name: recordsAgentConfig.name,
    voice: recordsAgentConfig.voice,
    instructions: buildRecordsPrompt(metadata),
    tools: realtimeToolsFor(
      RECORDS_TOOLS,
      {
        /**
        * THE TWILIO SID OR NOTHING — never the OpenAI call id in its place.
        *
        * This read `metadata.callSid ?? metadata.callId`. The fallback is a
        * uuid, so it fails isTwilioCallSid, produces no idempotency key, and
        * matches no ticket in the post-call enrichment endpoint — the same
        * dead end as sending nothing, but it looks like an identifier in the
        * logs. Absent is the honest value, and it makes "we never had a SID"
        * countable. Telemetry keeps its own callId; this field is the one that
        * travels on the ticket.
        */
        call_sid: metadata.callSid,
        // The SIP core keys caller speech by this id, not the SID; the urgent
        // symptom check reads the ledger by both. Never sent on a ticket.
        call_id: metadata.callId,
        caller_phone: metadata.callerPhone,
        /** Which lane is asking. Only a lane in `LANES_THAT_ASK` may have the
         * caller's new-or-existing answer read back to it — Codex round 7. */
        lane: 'records',
        dialed_number: metadata.dialedNumber,
      },
      {
        callId: metadata.callId,
        callSid: metadata.callSid ?? metadata.callId,
        get callLogId() {
          return metadata.callLogId;
        },
        agentSlug: 'records',
      },
    ),
  });

  console.info(
    `[Records] agent v${recordsAgentConfig.version} built for ${metadata.callId ?? 'unknown call'} ` +
      `with ${RECORDS_TOOLS.length} tools, ~${Math.round(buildRecordsPrompt(metadata).length / 4)} prompt tokens`,
  );

  return agent;
}
