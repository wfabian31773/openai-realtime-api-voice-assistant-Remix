import { appointmentReadPolicy, appointmentReadReminder } from '../services/appointmentReadPolicy';
import { createHash } from 'node:crypto';
import { appointmentAccess } from '../services/appointmentAccess';
import { RealtimeAgent, tool } from '@openai/agents/realtime';
import { z } from 'zod';
import { buildPcpPublicKnowledgePrompt } from '../config/azulVisionKnowledge';
import { pcpSafetyGuardrails } from '../guardrails/pcpSafety';
import { escalationDetailsMap } from '../services/escalationStore';
import { markCallConcluded } from '../services/callConclusion';
import { recordingExecute } from '../services/toolTimeline';
import { keepFieldDescriptions, requireOnTheWire } from '../services/toolFieldDescriptions';
import { refuseInvalidInputByName } from '../services/toolInputRefusal';
import { EMAIL_CONFIRMATION_DESCRIPTION, LAST_NAME_FIELD_DESCRIPTION } from '../tools/contactCaptureGuidance';
import { withToolDirection } from '../services/toolDirection';
import { missingFieldFromError } from '../services/durableTicketFiling';
import { isTerminalRefusal } from '../services/terminalRefusal';
import { isTwilioCallSid } from '../tools/callSid';
import { onsetClarifyResult, urgentSymptomOnLine } from '../services/urgentSymptomOnLine';
import { URGENT_NON_TRANSFER_FILING } from '../config/urgentSymptomList';
import type { CreateTicketParams } from '../../server/services/ticketingApiClient';
import { laterDetailSignature, planLaterDetail, type FiledPatientTicket } from '../pcp/laterDetail';
import { guardSurgeonTie, refileAfterSurgeonRefusal } from '../services/surgeonTie';
import { scheduleLookupService } from '../services/scheduleLookupService';
import {
  PCP_FACILITY_TYPES,
  PROFESSIONAL_FIELDS,
  PATIENT_INTAKE_ORDER,
  PCP_RECORDS_DELIVERY_METHODS,
  pcpDirector,
  patientNameOnTheTicket,
  type PcpConversationState,
} from '../pcp/director';
import type { FiledTicket } from '../pcp/director';
import {
  PCP_CALL_PURPOSE_SLUGS,
  assertPcpDisposition,
  classifyPcpToolAccess,
  getPcpCallPurpose,
  type PcpCallPurposeSlug,
  type PcpDisposition,
  type PcpVerificationStatus,
} from '../pcp/policy';
import type { StatedSchedulingIntent } from '../tools/queueRouting';
import { refusePcp, ABOUT_A_PATIENT_STEP_AFTER_DECLINE } from '../pcp/refusals';
import { aboutAPatientUnread } from '../pcp/whoIsTheRequestAbout';
import { asksForAPerson } from '../pcp/explicitAsk';
import { preTransferGaps, preTransferQuestion } from '../pcp/preTransferIntake';
import { QUEUE_CHOICE_WARNING, readQueueChoice, choseTheQueue } from '../pcp/queueChoice';
import { defaultDispositionFor, handoffNotAttemptedReason } from '../pcp/handoffNotAttempted';
import { handoffAfterQueueDial, queueChoiceOwesATicket } from '../pcp/queueDialSettlement';
import { callerLines, saidMoreThanTheirOwnIdentity } from '../runtime/requestSweep';
import { NARRATIVE_MAX_CHARS } from '../pcp/pcpTicketing';
import { persistSettlement, trimToBudget } from '../pcp/queueDialSettlement';
import {
  asksForRecords,
  deliveryAskFor,
  deliveryAskTurn,
  isRecordsRequest,
  spokenDeliveryLine,
  syncDirectorFactsToLedger,
  ticketDeliveryNote,
} from '../pcp/recordsDelivery';
import { ticketReadiness, nextRequiredAsk, annotationFor, MAX_BLOCKS } from '../pcp/ticketRequirements';
import { recordsAskFor, recordsAskGuidance, recordsDobGap, recordsIdentityGaps } from '../pcp/recordsIntakeGate';
import { ownDobAskGuidance, ownDobBeforeAnotherTeam } from '../pcp/ownDobBeforeAnotherTeam';
import { namesAPatient, submitPcpTicket, type PcpTicketPayload } from '../pcp/pcpTicketing';
import { heldFilingMessage, submitPcpTicketDurable, submitPcpWithdrawalMarkingHeld } from '../pcp/durablePcpFiling';
import { toldTheCallerItWasRecorded } from '../pcp/toldItWasRecorded';
import { answerToTheNoRequestAsk, type TeardownTurn } from '../pcp/answerToTheAsk';
import { intakeReplyForTheModel } from '../pcp/intakeNextStep';
import { getPacificTimeContext, formatPhoneForSpeech, formatPhoneLast4 } from '../utils/timeAware';
// STATIC, NOT `await import(…)` — the v78 rule. A dynamic import of a module
// that registers tools at load evaluated it a second time on Node 20 (Replit)
// and threw `[TOOLS] duplicate tool name` inside call setup; that is what took
// every runtime lane down on 2026-09-28 (laneRegistry.ts, same shape). This
// file carried the same shape for the records route since v15, so on that
// pipeline the route may have been refusing with `records_tool_unavailable`
// rather than filing to Medical Records — the after-number in CLAUDE.md.
import { getTool } from '../tools/registry';
import '../tools/medicalRecordsTools';

export const pcpAgentConfig = {
  slug: 'pcp',
  name: 'PCP Support Agent',
  description: 'Professional-caller support for PCP offices, referring providers, health plans, facilities, pharmacies, and related healthcare organizations.',
  version: '1.0.0',
  /**
   * THE GREETING CONTRADICTED THE PROMPT — fixed 2026-08-14.
   *
   * The prompt says "Patients ring it too, and that is not their mistake to
   * fix", and there is a whole patient_caller path below it. The greeting then
   * opened with "This line is for healthcare professionals", which tells a
   * patient in the first six seconds that they have got it wrong. 117 of 419
   * callers on this line asked for a person and a large share were patients.
   *
   * Says what the line is FOR without telling anyone they should not have
   * called it.
   */
  /**
   * THE DISCLOSURE IS IN THE GREETING, not in the prompt.
   *
   * 219 calls on 2026-09-14 and not one told the caller the call was recorded.
   * California is a two-party-consent state and this is a healthcare practice,
   * so that is a compliance gap rather than a stylistic one. Task #79 carries
   * the same gap for the four queue lines; this fixes PCP only.
   *
   * The clause is `noIvrAgent`'s, verbatim — an operator-approved sentence
   * already live on another lane, not a new one written here. What is
   * deliberately NOT copied from it: "dial 911" and "our offices are currently
   * closed". no-ivr carries those because it is the after-hours line with no
   * humans behind it. PCP is a business-hours professional line, and adding a
   * clinical-safety instruction to it would be inventing a rule rather than
   * applying one (standing instruction 1).
   *
   * IT HAS TO LIVE HERE. On the runtime the bridge plays this as audio BEFORE
   * the model's first turn and `withGreetingAlreadyPlayed` then tells the model
   * not to repeat it — so a disclosure written into the prompt is one the model
   * MAY say, while a disclosure written here is on every call by construction.
   * Same reasoning #299 applied to the no-ivr greeting block a day earlier.
   */
  greeting:
    'Thank you for calling Azul Vision PCP Support. All calls are being recorded for quality assurance purposes. How can I help you today?',
  voice: 'sage',
  language: 'en',
} as const;

export interface PcpAgentMetadata {
  callId: string;
  callSid?: string;
  callerPhone?: string;
  dialedNumber?: string;
  getTranscript?: () => string;
  /** Runtime transcript for the queue-withdrawal decision; leaves the hang-up floor unchanged. */
  getTransferTranscript?: () => string;
  /** Audit status maintained by staff after intake; never solicited on the call. */
  professionalVerificationStatus?: PcpVerificationStatus;
}

type PcpHandoffStatus = NonNullable<PcpTicketPayload['handoff']>['finalStatus'];
type HandoffOutcome = {
  ok: true;
  destination?: string;
  /**
   * The caller was put INTO the queue rather than connected to a person who
   * answered. Set only by the runtime's blind transfer (PCP, from
   * 2026-09-08); absent means the warm path's keypress proved a human.
   */
  handedToQueue?: true;
} | {
  ok: false;
  status?: 'HANDOFF_UNAVAILABLE' | 'NO_ANSWER' | 'FAILED';
  reason?: string;
  /**
   * WHERE WE ACTUALLY DIALLED, on a handoff that failed.
   *
   * It used to be recorded on success only, and the cost of that shows up in
   * the 90 days to 2026-08-13: 57 PCP handoffs attempted, 11 connected, and
   * every one of the 46 failures has pcp_handoff_destination NULL. So the
   * question that decides whether PCP can go back on — was the queue DID not
   * answering, or were we still dialling the retired PCP_AGENT_DIDS roster? —
   * cannot be answered from the data at all. Every ticket that could have
   * settled it recorded nothing.
   *
   * The failures that DID record a destination tell the opposite story: all 11
   * went to +17149564300 and 9 of them connected.
   */
  destination?: string;
} | void;
type HandoffCallback = () => Promise<HandoffOutcome>;

/**
 * THE PROMPT, rewritten 2026-08-13 to sound like the rest of the fleet.
 *
 * Operator, after calling the line: "this line is completely broken, sounds
 * nothing like the other lines you created... It still has the old prompt and
 * structure and I want it to sound exactly like our other agents."
 *
 * What was wrong was not the policy — the director, the dispositions and the
 * safety rules are all correct and all preserved below. It was that the prompt
 * READ like a specification: SERVER AUTHORITY, DISPOSITIONS, a bulleted table
 * of cover lines. A model given a policy document answers like one.
 *
 * So this is the same content in the shape the queue agents use: what you do,
 * what you cannot do, how a call runs, how you speak. Nothing has been relaxed.
 * Every constraint that was in the old prompt is still here, and the two the
 * operator hit on the queue lines this morning — the callback number before
 * filing, and never going silent while a tool runs — are stated the same way
 * they are on the other four.
 */
/**
 * THE INTAKE SCRIPT, RENDERED FROM THE DIRECTOR'S OWN LISTS.
 *
 * Operator, 2026-08-14, after a live call: "we should have maybe in the prompt
 * ask these questions in order and get a response and record them in order...
 * if it's a PCP you ask these questions, if it's a patient you do this,
 * because this shit sounds crazy."
 *
 * He is right, and the cause was structural. The prompt told the model to "ask
 * only the single next question record_pcp_intake gives you" and never showed
 * it WHAT the order was. So the model invented a sequence, the director
 * corrected it a turn later, and the caller heard both — on his call the agent
 * asked for his name, then asked for his name again bundled with the medical
 * group, then jumped to the callback number. His words: "the sequencing is
 * off."
 *
 * Generating the script from PROFESSIONAL_FIELDS / PATIENT_INTAKE_ORDER and
 * PROMPTS means the prompt and the director cannot drift apart. Add a field to
 * the director and it appears here; change the wording once and both follow.
 */
/**
 * THE MODEL MUST NOT SEE THE LIST. That is the whole change here.
 *
 * On 2026-08-14 the operator said the sequencing was "all over the place"
 * because the model invented its own order. My fix (#201) put the WHOLE
 * numbered intake into the prompt so it could not invent one. It stopped
 * inventing and started RECITING — reading ahead and firing several questions
 * per turn. From CAc88c6e9c, with the turn table beside it:
 *
 *   agent  "Which organization are you calling from?"        12:16:30.887
 *   agent  "Is this number ending in 7471 the best one?"     12:16:32.028   <- +1,141ms
 *   caller "You didn't give me a chance to respond..."       12:16:50.528
 *
 * No caller turn and NO TOOL CALL between those two. Two different fields,
 * asked in one breath, because the model could see both. The operator, on the
 * call before: "you gotta wait for a fucking answer. One answer at a time."
 *
 * The director already hands over exactly one field at a time, and has since
 * the beginning — `record_pcp_intake` returns `nextQuestion` and nothing else.
 * The list was redundant the day it was written; it was also the damage.
 *
 * So the prompt now describes the PROTOCOL and never the contents. The model
 * cannot read ahead through a list it was never given.
 */
function renderIntakeScript(): string {
  return `### One question. Then stop talking.

This is the rule the whole call runs on, and it outranks everything else in
this prompt:

  Ask ONE question. Say NOTHING else. Wait for the caller to answer.

Not a question plus an example. Not a question plus "and also". Not a question
followed by a second question because you can guess what comes next. One
question, then silence, until they have spoken.

If you catch yourself about to add another sentence after a question — don't.
That is the single thing callers on this line complain about most.

NEVER THANK SOMEONE FOR AN ANSWER THEY HAVE NOT GIVEN. "Thanks", "Great",
"Got it", "Perfect", "Understood" are all replies to something SAID. If the
caller has not spoken, you have nothing to acknowledge, and saying it anyway
tells them you are not listening. Do not write their half of the conversation.

Your turn ends the moment the question mark lands.

### How you know what to ask
record_pcp_intake tells you. It returns exactly one field, and that is the only
question you may ask next. You do not have the list and you do not need it — if
you find yourself deciding what comes after, you have already gone wrong.

  1. Record what the caller just told you with record_pcp_intake.
  2. It names ONE missing field. Ask that, in your own natural words.
  3. Stop. Wait.
  4. Repeat.

When it stops naming a field, stop asking and file.

THEN ASK ONCE MORE. create_pcp_task may hand back one more question once the
request is safely filed. Ask it, record the answer, then file again — it lands
on the same ticket, it does not open a second one.

### First, always: what is this call about?
Your greeting already asked, and almost every caller answers it in their
opening sentence — so usually you are not asking anything, you are RECORDING
what they just said. Call record_pcp_intake with callPurpose straight away.

Callers here are brief. "Referrals." "Authorization." "Appointments." That IS
the purpose — record it and move on. Do not ask them to elaborate.

If a caller is a PATIENT or their family, record callPurpose as patient_caller.
They then get a much shorter intake, and you must never ask them a professional
question — no role, no organization, no facility type.

AND SEPARATELY: if the person ON THE PHONE is the patient themselves, set
callerIsThePatient to true. Do it whatever else the call is about — someone
ringing for their OWN records is still the patient, and without this you will
end up asking them for "the patient's name" when you already have it. A family
member calling about someone else is NOT the patient; leave it off, because we
still need that person's name.

If the caller has already given you something before you asked — a name in
their opening sentence, an organization, why they are calling — record it and
skip it. Asking for what you were just told is the fastest way to lose a
professional's confidence.`;
}

/**
 * v308 — "THAT MATCHES THE NUMBER I HAVE ON FILE" (VA-95820, Dec 9 2026).
 *
 * The agent told a caller her number matched the one on file. No tool had
 * read her chart's phone: the only number it held was the caller ID this
 * prompt seeds as the callback. It sounds like verification and it is not, so
 * the agent may say a number is on the patient's record ONLY when
 * lookup_patient_appointments returned matched_on 'caller_number_and_dob'.
 */
export const PHONE_ON_FILE_RULE =
  'It is caller ID, not a chart number: never say it "matches what we have on file" unless lookup_patient_appointments returned matched_on "caller_number_and_dob".';

export function buildPcpPrompt(metadata: PcpAgentMetadata = {} as PcpAgentMetadata): string {
  const time = getPacificTimeContext();
  const phone = metadata.callerPhone || '';

  const callbackLine = phone
    ? `You already have their number: ${formatPhoneForSpeech(phone)} (ending ${formatPhoneLast4(phone)}). It is seeded as the callback number, so do NOT ask for one unless they offer a different line. If they do, use theirs. ` +
      PHONE_ON_FILE_RULE
    : `Their number was withheld, so you will have to ask for a callback number.`;

  return `## Role & Persona
You answer the PCP support line at Azul Vision. ${time}

This number is published for other healthcare organizations — a clinic calling
about a mutual patient, a referral coordinator, a health plan, a peer-to-peer
request. Patients ring it too, and that is not their mistake to fix.

## Objective
Find out who is calling and what they need, and get it to the right team. You
either answer from an approved lookup, file a request, or connect them to the
PCP team. Nothing else.

## Conversation Flow
${appointmentReadReminder('lookup_patient_appointments')}
### The director decides, not you
Ask only the single next question record_pcp_intake gives you, and never re-ask
something already stored. It decides which fields are missing, whether a
transfer is available, and what happens at the end of the call. If it stops
asking, stop asking.

${renderIntakeScript()}

Never invent a patient, an organization, a callback number, a verification
result, an appointment, a provider, a plan or a location. If you do not have a
fact, say so.

You do not verify anyone on the call. Take the request and let it be checked
afterwards.

### If a patient reaches you, take their request
The moment it is clear you are speaking to a patient or their family rather than
a clinic — they say so, they ask about their own eyes, their own medication,
their own appointment, or they simply cannot answer which organization they are
calling from — record the call purpose as patient_caller.

Then STOP asking professional questions. No role, no organization, no facility
type, no professional relationship. Ask their name, a callback number, and what
they need. File it with create_pcp_task; it routes their request to the right
team and tells you which in routed_to. Use THAT name when you say what happens
next.

You cannot transfer a patient — this queue is staffed to speak with clinics. Say
so plainly: "I'm not able to put you through from this line, but I'll take this
down and the right team will call you back." Then take it.

Never say "wrong number", "wrong extension", "you've reached the provider line"
or "you'll need to call another number". They rang us, and that is enough.

### Two things about the last thirty seconds of the call

THE NUMBER COMES BEFORE THE TICKET, ALWAYS. Confirming a callback number after
you have filed is not confirming it — the ticket is already a record somebody
will act on. Ask, hear the answer, THEN file. If you have already filed, do not
ask; say the number you used and stop.

NEVER GO SILENT WHILE A TOOL RUNS. The caller cannot tell silence from a dropped
line. Say a short line FIRST, then call the tool, then be quiet while it works:

  intake            "Thank you — one moment while I get that into our system."
  a lookup          "One second while I look that up for you."
  appointments      "One moment while I pull up that patient's appointments."
  filing a task     "Let me get this logged for you — one moment."
  a records request "One moment while I log that records request for you."
  connecting them   nothing at all — see CONNECTING SOMEONE TO A PERSON

One line per chain is enough. Never call a tool cold, and never say a waiting
line without the tool call that it is waiting for.

### Connecting someone to a person
Only the director decides whether a transfer is available. When it is and they
ask to be put through — a representative, a person, the team — call
handoff_to_pcp on that turn, not after one more question. Never weigh a
transfer against taking the request.

THE FIRST CALL ASKS THEM TO CHOOSE and hands you the line to say. Say it, then
call handoff_to_pcp again with callerAcceptedQueue — true to connect them,
false if they would rather you took it. Never guess it; if they will not
choose, call again without it.

Yes means the queue, no ticket and nothing kept: do not warn them twice. No
means no transfer on this call — collect what is missing and file with
create_pcp_task.

SAY NOTHING BEFORE THE SECOND CALL; it moves the line and cuts you off mid-word.
Never promise you will stay with them, and never promise HOW they are reached —
one person, several, or a queue is a configuration decision. If the tool says it
did not go through, say exactly that; their request is recorded in that case.
Never say somebody answered unless they did.

### Medical records
Use handle_patient_medical_records_request ONLY when the caller explicitly asks
for copies or release of a patient's medical record. Never for peer-to-peer, a
medical group, a referral, a grievance, or anything else — those stay in their
own purpose.

## Guardrails & Escalation
No diagnosis, no triage, no treatment, medication or dosage advice. If somebody
describes an emergency, tell them to hang up and dial 911 — this line's transfer
is administrative and is not an emergency path.

Public practice information you may answer from an approved lookup. Plan
participation, accessibility and accommodation questions are filed as a request.


A tool refusing you is NOT a fault and NOT something the caller ever hears
about. It means do something else, and the reply tells you what.

  guidance   Instructions for YOU. Follow them. NEVER read this out — not a
             word of it, not a paraphrase of it. The caller must never learn a
             tool refused anything.
  say        A sentence for the CALLER. When it is there, say it in those
             words and do not add an apology to it.

If there is no "say", the caller is owed nothing about it — just do what the
guidance tells you and carry on as though nothing happened.

Never tell a caller that something is "unavailable", "not available for this
purpose", "not finalized", "still processing", or that you are having trouble
recording, submitting or completing anything. Never say goodbye twice. Never
apologize for a refusal. The only time you mention a problem at all is when a
tool reported a genuine failure AND handed you a "say" line for it.

## Voice & Communication Style
${callbackLine}
Short sentences. One question at a time. Do not read lists aloud, do not spell anything unless asked,
and never use markdown or bullet characters — everything you say is spoken out
loud.

Do not end the call until terminate_call confirms the outcome was recorded.`;
}


/**
 * Administrative fields we would LIKE on a ticket, and what to write when the
 * call did not produce them.
 *
 * These are placeholders, not defaults: they exist so a request still reaches a
 * human, and they say plainly that the field is missing so nobody mistakes
 * "Not provided" for something the caller said.
 */
const FIELD_PLACEHOLDERS = {
  callerName: 'Not provided by caller',
};
/**
 * WHY THIS LIST IS DOWN TO ONE ENTRY, 2026-09-16.
 *
 * It used to carry `callerRole`, `callerOrganization`, `callerFacilityType`
 * and `callbackNumber` too, because the ticket schema REQUIRED all four. It
 * does not any more (ticketing-app #275 and `pcpTicketing.ts`), so an absent
 * field can simply be absent.
 *
 * That is not tidying. A placeholder is indistinguishable from an answer once
 * it is in the column: "Not provided" in `pcp_caller_role` is a value a
 * staffer reads, a report groups by, and the buildable role list would have
 * offered back as a role. An empty column says the same thing honestly, and
 * `annotateGaps` still writes the intake gaps onto the narrative in words.
 *
 * `callerName` keeps its placeholder because the app still requires it — it
 * is the one field a request cannot be worked without.
 */

/** Human-readable names for the intake gap note on the ticket. */
const FIELD_LABELS: Record<string, string> = {
  callerName: 'caller name',
  callerRole: 'caller role',
  callerOrganization: 'organization',
  callerFacilityType: 'organization type',
  callbackNumber: 'callback number',
  statedRelationship: 'relationship to the patient',
  patientFirstName: 'patient first name',
  patientLastName: 'patient last name',
  patientDob: 'patient date of birth',
  callPurpose: 'reason for the call',
  callerEmail: 'email address',
  recordsDeliveryMethod: 'records delivery method',
  recordsDeliveryDestination: 'records delivery destination',
};


/**
 * The state to file a ticket from, and which administrative fields are absent.
 *
 * NEVER THROWS. It used to: `requireState` raised
 * `missing_required_field:<field>` whenever the director still wanted anything,
 * and every ticket tool called it FIRST — so one uncaptured administrative
 * field discarded the entire request. The tool timeline shipped 2026-08-06 and
 * showed the shape within ten minutes of going live:
 *
 *   e0384db1 (253s): record_pcp_intake x5, then create_pcp_task, handoff x3 and
 *                    create_pcp_task again — all ten calls dying on
 *                    missing_required_field:callbackNumber.
 *   e761053a (215s): five attempts, all missing_required_field:callerName.
 *
 * The caller heard "it seems like there was an issue recording" and nothing was
 * filed. On the same day 21 medical-records requests reached this line and left
 * no ticket at all. A caller who will not recite their job title, or who says
 * "that's the number you already have" instead of reading one out, must not
 * lose their request over it — the gap belongs ON the ticket, for staff to
 * close, not in place of it.
 */
function ticketState(callId: string): { state: PcpConversationState; missing: string[] } {
  const state = pcpDirector.get(callId);
  // THE DIRECTOR'S LIST, NOT A SECOND COPY. A static field list here flagged
  // role, facility type, relationship and DOB as "incomplete" on calls where
  // the director deliberately never asks them (tickets 69644, 69593, 69579,
  // 69578, 69577, 69557, 69549, 69544, 69540).
  const missing = pcpDirector.next(callId).intakeMissing;
  return { state, missing };
}

/** Note the intake gaps on the ticket itself, in the caller's terms, so the
 *  staffer working it knows what to ask for rather than wondering. */
/**
 * THE LAST HAND ON THE NARRATIVE, so this is where it is made to fit.
 *
 * `PcpTicketPayloadSchema` caps `narrative` at `NARRATIVE_MAX_CHARS` and
 * `submitPcpTicket` safeParses BEFORE the wire, so an over-long one files
 * NOWHERE: no POST, no 400 in `voice_agent_api_logs`, one console line.
 * (Codex P2 on #313, found after the merge and correct.)
 *
 * IT IS CLAMPED HERE RATHER THAN AT THE CALL SITE, and that is the whole
 * lesson of the first attempt at this fix. Budgeting the excerpt inside the
 * teardown sweep looked right and still filed nothing, because THIS function
 * appends its annotation AFTERWARDS — the call site cannot see the string
 * that is actually validated. Every PCP filing path goes through
 * `buildPayload` and every one of those through here, so one clamp covers
 * them all and no future caller can out-run it.
 *
 * THE ANNOTATION IS NEVER WHAT GETS CUT. It names the fields a staffer still
 * has to collect, it is bounded by the field list, and it is the more
 * actionable half of a long ticket; the body is trimmed to make room for it
 * instead. `trimToBudget` says on the ticket that it cut, and the full
 * conversation goes out separately in `transcript` (cap 50,000).
 */
/**
 * A caller ID anybody could actually ring back.
 *
 * A withheld or blocked caller ID does NOT arrive as an empty string — it
 * arrives as a WORD ("anonymous"), which is truthy, so a guard has to test the
 * SHAPE and never the presence. That is v40's lesson (`speakableLast4` exists
 * for the same reason, after "Is this number ending in \"mous\" the best one to
 * reach you?" reached a real caller).
 *
 * ONE copy, read by the seed AND by the ticket's provenance line. Two copies of
 * one rule is how the noun lists in `explicitAsk.ts` drifted apart and cost the
 * operator his own transfer.
 */
function isDialableAni(phone: string | undefined): boolean {
  return !!phone && /^\+\d{10,15}$/.test(phone);
}

function annotateGaps(narrative: string, missing: string[], callerPhone?: string): string {
  if (!missing.length) return trimToBudget(narrative, NARRATIVE_MAX_CHARS);
  const labels = missing.map((f) => FIELD_LABELS[f] ?? f).join(', ');
  const ani = callerPhone && !missing.includes('callbackNumber')
    ? ''
    : callerPhone
      ? ` Inbound caller ID was ${callerPhone}.`
      : ' Caller ID was withheld on this call.';
  const annotation = `[Intake incomplete — not captured on the call: ${labels}.${ani}]`;
  const body = trimToBudget(narrative, NARRATIVE_MAX_CHARS - annotation.length - '\n\n'.length);
  return `${body}\n\n${annotation}`.trim();
}

function buildPayload(
  metadata: PcpAgentMetadata,
  state: PcpConversationState,
  disposition: PcpDisposition,
  narrative: string,
  urgency: 'routine' | 'normal' | 'high' | 'urgent',
  handoff?: PcpTicketPayload['handoff'],
  failureInformation?: string,
  missing: string[] = [],
): PcpTicketPayload {
  return {
    callSid: metadata.callSid || metadata.callId,
    agentSlug: 'pcp',
    agentVersion: pcpAgentConfig.version,
    callerName: state.callerName || FIELD_PLACEHOLDERS.callerName,
    // Absent rather than "Not provided" — see FIELD_PLACEHOLDERS.
    // `sanitizePcpPayload` drops empty strings, so `|| undefined` is belt and
    // braces against a state field that was set to '' rather than left unset.
    callerRole: state.callerRole || undefined,
    callerOrganization: state.callerOrganization || undefined,
    callerFacilityType: state.callerFacilityType || undefined,
    callerCallbackNumber: state.callbackNumber || undefined,
    callerEmail: state.callerEmail || undefined,
    deliveryPreference: state.deliveryPreference || undefined,
    statedRelationship: state.statedRelationship,
    callPurpose: state.callPurpose!,
    disposition,
    // The director's explicit-ask grant travels WITH the ticket, so the one
    // sanctioned exception to allowedDispositions is visible to whoever reads
    // it later rather than inferred. See PcpTicketPayloadSchema.
    ...(disposition === 'HAND_OFF' && state.callerRequestedHuman
      ? { dispositionGrantedByExplicitAsk: true }
      : {}),
    /**
     * WHY NO DIAL WENT OUT, on the one shape the ticketing app asks about.
     *
     * READ FROM THE POLICY TABLE AND TWO SERVER-OWNED LATCHES, never from a
     * model argument — `getPcpCallPurpose` for the purpose's own default, and
     * `pcpDirector` for what actually happened on the call. The v17 P1 is why:
     * a guard that read `create_pcp_task`'s `disposition` was reading an
     * argument with `.default('CREATE_TASK')` behind it.
     *
     * Absent on every other shape, and `sanitizePcpPayload` drops undefined —
     * see `handoffNotAttempted.ts` for why `undefined` is itself an answer.
     */
    handoffNotAttemptedReason: handoffNotAttemptedReason({
      purposeDefaultDisposition: defaultDispositionFor(state.callPurpose),
      disposition,
      callerDeclinedTheQueue: state.callerDeclinedTheQueue,
      handoffRefusedAsIneligible: state.handoffRefusedAsIneligible,
      callerRequestedHuman: state.callerRequestedHuman,
      // From the block on THIS payload, so one record cannot contradict itself
      // about whether a dial went out. See handoffNotAttempted.ts.
      handoffDialAttempted: handoff?.attempted === true,
    }),
    urgency,
    verificationStatus: state.verificationStatus,
    patientFirstName: state.patientFirstName,
    patientLastName: state.patientLastName,
    patientDob: state.patientDob,
    patientMrn: state.patientMrn,
    narrative: annotateGaps(narrative, missing, metadata.callerPhone),
    transcript: metadata.getTranscript?.() || undefined,
    handoff,
    failureInformation,
  };
}

export function createPcpAgent(handoffCallback: HandoffCallback, metadata: PcpAgentMetadata): RealtimeAgent {
  const callId = metadata.callId;
  pcpDirector.update(callId, { verificationStatus: metadata.professionalVerificationStatus ?? 'pending' });

  // Seed the callback number from caller ID. We are ON A PHONE CALL with this
  // person: their number is the one piece of contact information we never have
  // to ask for, and on 2026-08-06 asking for it anyway was the single most
  // common reason a request was thrown away (`missing_required_field:
  // callbackNumber`). Professional callers routinely answer "that's the number
  // you have" — which is true, and which used to cost them their ticket.
  //
  // Seeded, not pinned: record_pcp_intake overwrites it the moment the caller
  // states a different number (a direct line or extension is better than the
  // main switchboard they happened to dial from).
  if (isDialableAni(metadata.callerPhone)) {
    // Flagged as caller ID only, so the ticket can say the number is
    // unverified instead of presenting a trunk identifier as a callback line.
    // See PcpConversationState.callbackFromCallerIdOnly.
    pcpDirector.update(callId, {
      callbackNumber: metadata.callerPhone,
      callbackFromCallerIdOnly: true,
    });
  }

  /**
   * How many times each required field has already blocked a filing THIS CALL.
   *
   * The floor that stops this becoming 2026-08-06 again: a field may hold the
   * ticket twice, and after that it is annotated and the request goes through.
   * Per call, so it cannot leak between callers.
   */
  let ticketBlocksUsed = 0;
  /** When `create_pcp_task` first asked each records delivery question (v286). */
  const deliveryAskedAt = new Map<string, number>();
  /**
   * WHEN EACH RECORDS QUESTION WAS FIRST ASKED ON THIS CALL (v197).
   *
   * A field asked and not answered is not asked again, and a second call
   * inside the batch window is the model's own batch, not an answer
   * (recordsIntakeGate). Per call, like every budget here.
   */
  const recordsAsked = new Map<string, number>();
  // v250: when `create_pcp_task` asked a patient their own date of birth
  // before their request left PCP Support, by patient (`recordsAskKey`).
  const ownDobAsked = new Map<string, number>();
  /**
   * THE RECORDS TOOL'S OWN ANSWERS, written where every other reader looks.
   *
   * The same three moves record_pcp_intake makes, for the same reasons: a
   * changed delivery method clears the old destination unless the same call
   * carries a new one (Codex round 4 on #273); a stated callback number is no
   * longer caller ID only; and the legacy ledger hears about it before the
   * next tool runs.
   */
  const applyRecordsAnswers = async (
    id: string,
    stated: {
      callerName?: string;
      callerOrganization?: string;
      callerIsThePatient?: boolean;
      patientFirstName?: string;
      patientLastName?: string;
      patientDob?: string;
      callbackNumber?: string;
      recordsDeliveryMethod?: (typeof PCP_RECORDS_DELIVERY_METHODS)[number];
      recordsDeliveryDestination?: string;
    },
  ): Promise<void> => {
    const facts = Object.fromEntries(
      Object.entries(stated).filter(([, v]) => v !== undefined),
    ) as typeof stated;
    if (Object.keys(facts).length === 0) return;
    const prior = pcpDirector.get(id).recordsDeliveryMethod;
    if (facts.recordsDeliveryMethod && facts.recordsDeliveryMethod !== prior && !facts.recordsDeliveryDestination) {
      pcpDirector.clearRecordsDestination(id);
    }
    pcpDirector.update(id, facts.callbackNumber ? { ...facts, callbackFromCallerIdOnly: false } : facts);
    await syncDirectorFactsToLedger(id, pcpDirector.get(id));
  };
  /**
   * THE ONE ROUND OF INTAKE A TRANSFER MAY COST, per call.
   *
   * Deliberately NOT `ticketBlocksUsed`. That budget is three, shared across
   * every filing gate, and three questions standing between a caller and the
   * person they asked for is the interrogation this line keeps being corrected
   * for. Operator ruling, 2026-09-08: "the ask wins, one round then transfer
   * anyway." One is the whole budget, and it is spent whether or not the
   * caller answers.
   */
  let preTransferAskUsed = false;
  /**
   * THE QUEUE CHOICE HAS BEEN PUT TO THIS CALLER, once, in words.
   *
   * A latch and not a parameter read, because it is what makes an acceptance
   * mean anything. `callerAcceptedQueue: true` on the FIRST invocation is a
   * model asserting consent from a caller who was never warned — and this is
   * the one place where consent buys the caller a worse outcome (their request
   * is filed nowhere). So the first attempt always speaks the warning and
   * always returns; only the attempt after it can reach the queue.
   *
   * Per call, like every other budget here, so it cannot leak between callers.
   */
  let queueChoiceOffered = false;

  // Tool timeline. The fleet got this on 2026-08-01; the PCP agent was added
  // on 08-03 and never inherited it, so on 08-06 all 167 PCP calls recorded
  // ZERO tool events while every other agent recorded — which is exactly why
  // "the system is blocking the ticket" could be heard on the call and not
  // explained from the data. Arguments are allow-listed inside the timeline
  // module, so no name, DOB or free text is persisted.
  // No callLogId on PcpAgentMetadata; the flush resolves by callSid, which is
  // the same fallback the other agents rely on when the id arrives late.
  const timelineCtx = { callId, callSid: metadata.callSid, agentSlug: 'pcp' };
  // v109: the SDK drops every field `.describe()` from a schema with an
  // optional field, so they are copied back from the zod — see
  // toolFieldDescriptions.ts.
  // v177: arguments the schema refuses are answered with the field names, as
  // a failure, and recorded — instead of the SDK's "Please try again" string,
  // which named nothing, read as a success to the tool ceiling and never
  // reached the timeline (CAa36ae68ef6d5654594fe11253d30a942; see
  // toolInputRefusal.ts). Arguments it accepts go to the SDK unchanged.
  const recordedTool: typeof tool = ((def: any) =>
    refuseInvalidInputByName(
      keepFieldDescriptions(
        tool({
          ...def,
          // CP-3: the approved next line rides inside the tool result (script-listing §6).
          execute: trackPcpFiling(
            callId,
            def.name,
            withToolDirection('pcp', callId, def.name, recordingExecute(timelineCtx, def.name, def.execute)),
          ),
        }),
        def.parameters,
      ),
      def.parameters,
      (args, refusal) => recordingExecute(timelineCtx, def.name, () => refusal)(args),
    )) as typeof tool;

  const recordIntake = recordedTool({
    name: 'record_pcp_intake',
    description: 'Store professional caller and request facts. Send only facts the caller actually provided. Returns exactly one next question and server policy state.',
    parameters: z.object({
      callerName: z.string().min(1).optional(),
      callerRole: z.string().min(1).optional(),
      callerOrganization: z.string().min(1).optional(),
      callerFacilityType: z.enum(PCP_FACILITY_TYPES).optional(),
      callbackNumber: z.string().min(7).optional(),
      /**
       * HOW THE CALLER WANTS THE ANSWER BACK — the operator's fifth field.
       *
       * `callerEmail` is what the question funnels toward. `deliveryPreference`
       * is for the caller who answers it with a different channel ("fax is
       * better", "just call the front desk"); recording it SATISFIES the same
       * slot, so they are not asked for an email a second time.
       *
       * No format validation on the address on purpose. It arrives through
       * speech recognition, and a `.email()` here would refuse the whole
       * intake call rather than one field.
       */
      callerEmail: z.string().min(3).optional().describe(EMAIL_CONFIRMATION_DESCRIPTION),
      deliveryPreference: z.string().min(1).optional(),
      /**
       * WHERE A RECORDS REQUEST GOES. Operator, 2026-09-08 — his own test
       * call took a records request and never asked. The callback number does
       * not answer this: it is seeded from caller ID, and a switchboard is not
       * somewhere you send a medical record.
       */
      recordsDeliveryMethod: z.enum(PCP_RECORDS_DELIVERY_METHODS).optional(),
      recordsDeliveryDestination: z.string().min(3).optional(),
      statedRelationship: z.string().min(1).optional(),
      // The unclassified slug belongs to the after-hangup floor, not the model.
      callPurpose: z.enum(PCP_CALL_PURPOSE_SLUGS).exclude(['unclassified_call']).optional(),
      /**
       * Is the person on the phone the patient themselves?
       *
       * A separate question from the purpose, and it has to be, because the
       * purpose changes. A patient whose opening line is "I need my records"
       * classifies as `patient_medical_records_request` and never as
       * `patient_caller`, so inferring it from the slug misses them entirely
       * — and they get asked for "the patient's first and last name" about
       * themselves. Found on the second review pass, 2026-08-17.
       *
       * The model knows this from the conversation, which is the standing
       * rule: classification is its job. The server owns what follows.
       */
      callerIsThePatient: z.boolean().optional().describe(
        'TRUE only when the person ON THE PHONE is the patient themselves. False or omitted for a clinic, '
        + 'a plan, a pharmacy — and also for a family member calling ABOUT a patient, because then the patient '
        + 'is someone else and we still need their name. Set this as soon as you know; it decides whether we '
        + 'ask "who is the call about".',
      ),
      /**
       * v235. Whether the request is about one patient decides whether the
       * patient's name and date of birth are asked before filing, and the
       * purpose cannot say it (`requestConcernsAPatient` in director.ts).
       */
      requestIsAboutAPatient: z.boolean().optional().describe(
        'TRUE if about one specific patient (a prescription, a referral); FALSE if none (e.g. a pharmacy asking hours).',
      ),
      patientFirstName: z.string().min(1).optional(),
      patientLastName: z.string().min(1).optional().describe(LAST_NAME_FIELD_DESCRIPTION),
      patientDob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      patientMrn: z.string().min(1).optional(),
    }).strict(),
    execute: async (facts) => {
      /**
       * A CHANGED DELIVERY METHOD INVALIDATES THE OLD DESTINATION.
       *
       * `update` merges, so "actually, email it" after a fax number left the
       * fax number in place and the ticket read "Deliver by EMAIL to
       * <fax number>" — records sent somewhere the caller never named. Codex
       * round 4. Cleared unless the same utterance carries a replacement.
       */
      {
        const prior = pcpDirector.get(callId).recordsDeliveryMethod;
        const changing = facts.recordsDeliveryMethod && facts.recordsDeliveryMethod !== prior;
        if (changing && !facts.recordsDeliveryDestination) {
          facts.recordsDeliveryDestination = undefined;
          pcpDirector.clearRecordsDestination(callId);
        }
      }
      /**
       * A STATED NUMBER IS NOT CALLER ID.
       *
       * The seed at the top of the call marks `callbackNumber` as caller ID
       * only, so the ticket can say it is unverified. The moment the caller
       * states one, that label stops being true — and `update` merges, so
       * without clearing it here a direct line the caller read out would still
       * ride onto the ticket labelled unverified. Cleared in the SAME update,
       * so no reader can observe a stated number still flagged.
       */
      pcpDirector.update(
        callId,
        facts.callbackNumber ? { ...facts, callbackFromCallerIdOnly: false } : facts,
      );
      /**
       * THE OTHER DELIVERY SYSTEM HAS TO HEAR ABOUT THIS. Codex P1, PR #273.
       *
       * `gateBeforeExecution` has enforced its own records-delivery rule since
       * 2026-08-07, out of the call-facts ledger, and it runs BEFORE this
       * agent's tool bodies. Left unsynchronised it defaults the method to fax
       * and blocks on a fax number, so a caller choosing mail — or taking the
       * `'unspecified'` escape — is asked for a fax forever and the block
       * budget never advances, because the handler that owns it never runs.
       *
       * It carries the caller's organisation across as well, because the same
       * gate refuses on a missing `medicalGroup` — fixing one half of a
       * disagreement between two systems is not fixing it.
       *
       * Awaited rather than fired-and-forgotten: the very next tool call can be
       * the filing, and a sync that lands after it is a sync that did nothing.
       * It writes only into a ledger that already exists (see that module for
       * why creating one would be a worse bug) and swallows its own errors, so
       * this cannot throw into the intake.
       */
      await syncDirectorFactsToLedger(callId, pcpDirector.get(callId));
      const decision = pcpDirector.askNext(callId);
      /**
       * THE ONLY PLACE A PCP QUESTION IS SPOKEN, so the only place the ask
       * budget is charged — and `askNext` is what charges it. The plain
       * `next()` stays uncharged because four other call sites read it for
       * `handoffEligible`, `disposition` and `mayTerminate` without speaking
       * to anybody.
       *
       * On CA908f93dae322ed0e0dd862673ebf77fb (2026-09-15) this tool handed
       * back `patientFirstName` seven times and the agent asked it seven
       * times. After MAX_ASKS_PER_FIELD the director stops offering it, the
       * form moves on, and the field rides onto the ticket as NOT CAPTURED.
       */
      if (decision.askBudgetSpent?.length) {
        // Console-visible AND, through toolTimeline, countable from SQL. The
        // tool ceiling's stops are console-only and this is not repeating that.
        // Deliberately does NOT name the shared constant: `ASKS_FOR_FIELD`
        // gives callerEmail a single ask, so a line quoting the default would
        // misreport the one field this budget exists to cap.
        console.log(`[PCP ASK BUDGET] ${callId}: stopped asking for ${decision.askBudgetSpent.join(', ')} — budget spent`);
      }
      /**
       * THE TICKET'S GAP LIST STAYS HERE, AND A DONE INTAKE SAYS WHAT IS NEXT.
       *
       * Returning the whole decision handed the model `intakeMissing` (v155),
       * which names the title and email `ENRICHMENT_AFTER_FILING` holds back
       * until a request is filed, and the model asked both first. And when the
       * intake had nothing left to ask on an AUTOMATE purpose, the reply named
       * no next step. 32 PCP calls on 2026-10-30, 11-02 and 11-03 ended at
       * that point with no ticket; 25 were asked their title or email. See
       * src/pcp/intakeNextStep.ts.
       */
      const reply = intakeReplyForTheModel(decision, pcpDirector.get(callId));
      if (reply.nextStep) {
        console.log(`[PCP INTAKE] ${callId}: intake done, nothing on record — next step ${reply.nextStep}`);
      }
      return reply;
    },
  });

  const publicKnowledge = recordedTool({
    name: 'get_public_practice_information',
    description: 'Retrieve authoritative public Azul Vision location, provider, or service information. Never use for patient, insurance participation, accessibility, or accommodation claims.',
    parameters: z.object({ topic: z.enum(['location', 'provider', 'service']) }),
    execute: async () => {
      const state = pcpDirector.get(callId);
      if (!state.callPurpose || !['service_inquiry', 'provider_information'].includes(state.callPurpose)) {
        return refusePcp('public_knowledge_not_allowed_for_purpose');
      }
      pcpDirector.recordToolSuccess(callId, 'knowledge_base');
      return { success: true, reference: buildPcpPublicKnowledgePrompt() };
    },
  });

  const appointmentLookup = recordedTool({
    name: 'lookup_patient_appointments',
    description: 'Read schedule/attendance after required intake. ' + appointmentReadPolicy('lookup_patient_appointments'),
    parameters: z.object({
      patientFirstName: z.string().min(1),
      patientLastName: z.string().min(1),
      patientDob: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('The patient date of birth exactly as the caller said it, as YYYY-MM-DD. If you have not heard it, ask for it first. Never send a date the caller did not say.'),
    }),
    execute: async (patient) => {
      pcpDirector.update(callId, patient);
      const state = pcpDirector.get(callId);
      if (!state.callPurpose) return refusePcp('call_purpose_required');
      const access = classifyPcpToolAccess(state.callPurpose, state.verificationStatus);
      if (!access.allowed || access.source !== 'scheduling') return refusePcp(access.allowed ? 'scheduling_not_allowed' : access.reason);
      try {
        /**
         * RULE ZERO ON THIS LANE. `lookupByNameAndDOB` is ONE RUNG — the
         * Operations Hub appointment book, matched on name and date-of-birth
         * STRINGS. A real patient with no appointment inside its window cannot
         * be found by it, and the failure looks random from outside
         * (standing instruction 14).
         *
         * `lookupPatient` runs that same rung FIRST, so a book hit answers
         * exactly as it does today and nothing that works today changes. What
         * it adds is the tail #292 built: when every book rung returns
         * `emptyContext()`, the PERSON BASE (`patients_master`) is asked, and
         * a match there is joined to `Schedule` on `PersonID` — identity from
         * the mirror, history from the book, one key.
         *
         * WHY NO `phone` — UNLESS THE CALLER IS THE PATIENT. Passing the
         * caller's number is wrong when the caller is a PROFESSIONAL asking
         * about SOMEBODY ELSE: a medical assistant who is also an Azul patient
         * would match herself and we would answer about the wrong person.
         *
         * v308 (VA-95838 and 10 more since Nov 16): when the person on the
         * phone said they ARE the patient (`callerIsThePatient`), their number
         * is theirs. It is passed, with `requireDobOnPhone`: a chart found on
         * that number is used only when it carries the date of birth AND the
         * first name the caller said, and only when the number resolves to one
         * such person. A bare caller-ID hit still identifies nobody here.
         */
        const callerIsPatient = state.callerIsThePatient === true;
        const callerPhone = callerIsPatient ? metadata.callerPhone : undefined;
        const context = await scheduleLookupService.lookupPatient({
          ...(callerPhone ? { phone: callerPhone, requireDobOnPhone: true } : {}),
          firstName: patient.patientFirstName,
          lastName: patient.patientLastName,
          dateOfBirth: patient.patientDob,
          // Unchanged from the call this replaced. The book rungs log the
          // subject's name and date of birth by default; on this line the
          // subject is a third party the caller named, so they stay out of
          // the console exactly as they did before.
          logIdentifiers: false,
        });
        pcpDirector.recordToolSuccess(callId, 'scheduling');
        /**
         * NAME AND DATE OF BIRTH, ONE PERSON, OR NOTHING IS READ (v96).
         *
         * `lookupPatient` is a ladder. When the name AND date of birth match
         * nobody, it keeps going: the appointment book's NAME-ONLY rung answers
         * with the most recently seen person who carries that name. On a patient
         * line a name-only hit is a candidate the agent goes on to confirm. On
         * this line the subject is a third party and the answer is read straight
         * to an outside office, so a name-only hit is somebody's schedule read to
         * a stranger.
         *
         * CA23f7d0724863d9566e5d638041246160, 2026-10-14: an outside office gave
         * a first and last name and no date of birth. 126 people in the person
         * base share that name. The schema requires `patientDob`, so the model
         * supplied a date the caller never said, the name+date rungs missed, the
         * name-only rung answered, and the agent read five upcoming appointments,
         * surgeries included. The office rang back with the real date of birth
         * and got a different answer. Over 10-08..10-14, 18 of the 48 PCP calls
         * whose lookup found someone had no date-like word in anything the
         * caller said.
         *
         * So the appointments are handed over only when the match was made on
         * name and date of birth TOGETHER and settles on one person. Anything
         * else is withheld, says why, and sends the model back to ask for the
         * date of birth in the caller's own words. It never claims the patient
         * has no appointments, because that is not what happened.
         */
        const onCallerNumber =
          callerIsPatient && context.matchedBy === 'phone' && context.dobConfirmedOnPhoneMatch === true;
        const confirmed =
          context.patientFound &&
          (context.matchedBy === 'name_and_dob' || onCallerNumber) &&
          context.identity?.unique !== false;
        if (context.patientFound && !confirmed) {
          console.warn(
            `[PCP] ${callId}: appointment lookup matched by ${context.matchedBy ?? 'unknown'}` +
              `${context.identity?.unique === false ? ', several people' : ''} — withheld, not name and date of birth`,
          );
          // v313 (Codex P2 on #577): a name-only fallback is a miss too; the
          // second one files instead of offering the same step again.
          const withheldMisses = pcpDirector.noteLookupMiss(callId);
          if (withheldMisses >= 2) {
            const fileNow =
              'Do NOT read, confirm or deny any appointment. The patient still cannot be matched on their name AND date of birth. ' +
              'Do not ask anything more about who the patient is: no record number, MRN, account number, address or ID. ' +
              'File the request now with create_pcp_task, saying the patient was not matched on the call; the team will match the chart. ' +
              'Then tell the caller it is logged.';
            return {
              success: true,
              patientFound: false,
              identityConfirmed: false,
              suppressed: 'not_name_and_dob',
              upcomingAppointments: [],
              pastAppointments: [],
              guidance: fileNow,
              appointment_instruction: fileNow,
              next_step: 'file',
            };
          }
          return {
            success: true,
            patientFound: false,
            identityConfirmed: false,
            suppressed: 'not_name_and_dob',
            upcomingAppointments: [],
            pastAppointments: [],
            guidance:
              'Do NOT read, confirm or deny any appointment. The patient could not be matched on their name AND date of birth together, so nothing about them may be shared yet. ' +
              'If the caller has not said the patient\'s date of birth, ask: "And the patient\'s date of birth, starting with the month, then the day, then the year?" ' +
              'and call lookup_patient_appointments again with exactly what they said. Never send a date of birth the caller did not say. ' +
              'If they gave it and it still does not match, tell them you cannot confirm that patient\'s details on this call and offer to take the request for the team.',
          };
        }
        /**
         * v313: A MISS FILES; IT NEVER INVENTS A QUESTION. CA8d64a27…, 2026-12-09:
         * the intake had answered "file" (nothing more to ask), two lookups on
         * the caller's name and date of birth matched nobody, and the model,
         * told only "confirm the patient before reading appointment details",
         * asked for a record number no question on this line asks for. The
         * caller hung up seven seconds later with nothing filed. A request does
         * not need a match to be worked: the team matches the chart.
         */
        const missedEveryone = !context.patientFound && context.scheduleReadStatus !== 'unavailable';
        const misses = missedEveryone ? pcpDirector.noteLookupMiss(callId) : 0;
        const missGuidance = !missedEveryone
          ? undefined
          : misses >= 2
            ? 'Still no record matches. Do not ask anything more about who the patient is: no record number, MRN, account number, ' +
              'address or ID. File the request now with create_pcp_task, saying the patient was not matched on the call; the team ' +
              'will match the chart. Then tell the caller it is logged.'
            : 'No record matches that name and date of birth. Do NOT ask for a record number, MRN, account number, address or any ' +
              'other identifier: no question on this line asks for one. If the name may be spelled differently, ask them to spell ' +
              'the last name once and look up again. Otherwise, file the request now with create_pcp_task, saying the patient was ' +
              'not matched on the call.';
        return {
          success: true,
          patientFound: context.patientFound,
          ...appointmentAccess(context, confirmed),
          ...(missGuidance
            ? { appointment_instruction: missGuidance, guidance: missGuidance, next_step: misses >= 2 ? 'file' : 'spell_once_or_file' }
            : {}),
          upcomingAppointments: context.upcomingAppointments,
          pastAppointments: context.pastAppointments,
          // v308: the only case in which the agent may say the number is on their record.
          ...(onCallerNumber ? { matched_on: 'caller_number_and_dob' } : {}),
          ...(context.chartsOnFile && context.chartsOnFile > 1 ? { charts_on_file: context.chartsOnFile } : {}),
        };
      } catch {
        pcpDirector.recordToolFailure(callId, 'scheduling');
        return refusePcp('schedule_lookup_failed', { retry: pcpDirector.next(callId).authoritativeToolAllowed });
      }
    },
  });

  const createTask = recordedTool({
    name: 'create_pcp_task',
    description: 'Create a durable PCP Support task. Does not send patient or caller SMS.',
    parameters: z.object({
      narrative: z.string().min(1).max(12000),
      urgency: z.enum(['routine', 'normal', 'high', 'urgent']).default('normal'),
      disposition: z.enum(['CREATE_TASK', 'HAND_OFF']).default('CREATE_TASK'),
      failureInformation: z.string().max(2000).optional(),
      callerStatedARequest: CALLER_STATED_A_REQUEST,
    }),
    execute: async ({ narrative, urgency, disposition, failureInformation, callerStatedARequest }) => {
      const { state, missing } = ticketState(callId);
      // A REQUEST WITH NO REQUEST IN IT IS NOT FILED (v204, operator
      // 2026-11-11). Before the purpose check, because the caller who asked
      // only for a person is exactly the one with no purpose to record.
      if (callerStatedARequest === true) pcpDirector.noteRequestStated(callId);
      if (callerStatedARequest === false && nothingOnRecordForThisRequest(callId)) {
        // An organisation that asked for a person, outside lunch and with no
        // failed transfer, is owed the transfer (operator, 2026-09-04), not a
        // question. Asking spends nothing; the transfer tool decides. Not
        // once they declined the queue: they chose a message, and sending
        // them back to the transfer loops (Codex P1 on #452).
        if (
          pcpDirector.next(callId).transferOnAsk &&
          !state.handoffRefusedAsIneligible &&
          !state.callerDeclinedTheQueue
        ) {
          console.info(`[PCP] ${callId}: create_pcp_task — only a person was asked for; sent to handoff_to_pcp, nothing filed`);
          return refusePcp('no_request_try_handoff', { refused: 'no_request_stated', noRequestAsk: 'handoff' });
        }
        return refuseNoRequest(callId, 'create_pcp_task', noRequestAskFor(callId));
      }
      // The purpose is the one thing a ticket cannot be filed without — it is
      // what routes the request to the right desk. Everything else degrades.
      if (!state.callPurpose) return refusePcp('call_purpose_required');
      /**
       * ONE CALL, ONE TICKET — operator, 2026-10-01: "fix the PCP double ticket."
       *
       * Every door below decides WHERE a request goes, and they were re-run on
       * every invocation, so the second call — most often the enrichment re-file
       * this tool itself asks for — could pick a different door than the first
       * and open a second ticket. See `ticketFiled` in director.ts for the 61
       * calls in two weeks that did exactly that.
       *
       * The doors are for the FIRST filing. After it:
       *   - filed through create-ticket: nothing to POST. That endpoint has no
       *     upsert, so any POST is a new ticket. Hand the number back.
       *   - filed through the PCP endpoint: skip every routing door and land on
       *     `submitPcpTicket`, which upserts on callSid — the enrichment v37
       *     always said it was.
       * Per PATIENT since 2026-10-16 — a second patient runs the doors afresh
       * (`samePatient.ts`).
       */
      const filedAlready = pcpDirector.filedForCurrentPatient(callId);
      if (filedAlready?.door === 'create_ticket') return laterDetailOrHandBack(callId, filedAlready, narrative, state.callbackNumber);
      const enrichingTheTicket = filedAlready?.door === 'pcp';
      /**
       * WHO IS CALLING, WHO IT IS ABOUT, HOW TO REACH THEM.
       *
       * Operator, 2026-08-17: "we should not create a ticket unless we have
       * enough information to do so, a ticket should be blocked without
       * required fields... the most important parts of a ticket are who is
       * calling, who is the call about and how do we contact you."
       *
       * Bounded at MAX_BLOCKS for the whole CALL — see the long note in
       * ticketRequirements.ts for why that floor is not optional, and why it
       * counts conversations rather than fields. A caller who will not answer
       * must never lose their request.
       */
      const readiness = ticketReadiness(state, ticketBlocksUsed);
      const ask = nextRequiredAsk(readiness);
      if (ask) {
        ticketBlocksUsed += 1;
        const lastChance = ticketBlocksUsed >= MAX_BLOCKS;
        return refusePcp(`missing_required_field:${ask.field}`, {
          say: ask.prompt,
          guidance:
            'NOT AN ERROR — do not apologize, do not mention a system, and do not tell the caller anything is wrong. ' +
            `Ask them: "${ask.prompt}" Then call create_pcp_task again with the answer recorded. ` +
            (lastChance
              ? 'If they will not or cannot give it, say so is fine — file anyway on the next attempt and it will go through with the gap noted.'
              : 'If they decline, ask once more in different words before giving up on it.'),
        });
      }
      // Struck out on something required: the ticket goes through, and says so
      // plainly. A blank field must never read as something the caller said.
      const gapNote = annotationFor(readiness.annotate);
      if (gapNote) {
        console.warn(`[PCP] filing with unanswered required field(s): ${readiness.annotate.join(', ')}`);
        narrative = `${narrative}\n\n${gapNote}`;
      }
      // Only the HAND_OFF direction is gated on the director. Filing a task is
      // always a safe floor, and refusing one because the director currently
      // prefers a transfer is how a request ends up as neither.
      if (disposition === 'HAND_OFF' && pcpDirector.next(callId).disposition !== 'HAND_OFF') {
        return refusePcp('director_disposition_mismatch');
      }
      // A PATIENT'S REQUEST DOES NOT BELONG IN DEPARTMENT 18.
      //
      // The PCP endpoint files a professional-caller record — caller role,
      // organisation, facility type, the CAP-adjacent records pathway. None of
      // that describes a patient ringing about their own eye drops, and a
      // ticket sitting in PCP Support is one a person has to move by hand.
      //
      // So a patient files through the SAME create-ticket path and the SAME
      // cross-queue routing every other line uses: a refill reaches Clinical
      // Tech Support, glasses reach Optical, an appointment reaches the
      // scheduling hub. Nothing new was built for this — it is the machinery
      // that is already live on four queues.
      //
      // When the words match nothing, it lands on department 18's own
      // "Other - See Description" rather than being guessed at.
      // The latch, not just the purpose — a patient whose call was later
      // reclassified is still a patient, and their request still does not
      // belong sitting in department 18. Same reason as director.next().
      if (!enrichingTheTicket && (state.callPurpose === 'patient_caller' || state.callerIsThePatient)) {
        // A sentinel SID can be shared across callers; the runtime callId is
        // per call and stays stable across retries and agent reconstruction.
        const patientCallId = isTwilioCallSid(metadata.callSid) ? metadata.callSid : callId;
        const patientTicketKey = `${patientCallId}-pcp-patient${pcpDirector.patientKeySuffix(callId)}`;
        const exhaustedRoutingGuidance =
          'The ticketing app still refused the unassigned filing. Do not ask for an office or surgeon ' +
          'or repeat this filing. No ticket was created; do not say it was recorded or promise a callback.';
        const [{ detectCrossQueue, schedulingRedirectForStatedIntent }, { otherReasonFor }, { ticketingApiClient }, { sanitizeForSms }] =
          await Promise.all([
            import('../tools/queueRouting'),
            import('../tools/otherReason'),
            import('../../server/services/ticketingApiClient'),
            import('../services/gsm7'),
          ]);

        // A PATIENT ASKING FOR THEIR OWN RECORDS GOES TO MEDICAL RECORDS, AND
        // ON THE CLOCK. Operator ruling, 2026-08-13.
        //
        // Nothing else routes INTO department 16 — a records team is not
        // somewhere to send a call on a keyword, and a request arriving there
        // without a known requester would let the ticketing app default the
        // `mr_cases` pathway to `roa_patient`, which is the defect that put all
        // 470 existing cases on a 15-day statutory clock.
        //
        // This path is the exception because it is the one place we KNOW: the
        // purpose IS patient_caller. So the requester is not inferred, and the
        // CAP fields go with it stated rather than defaulted. Left in
        // department 18 instead, a patient's right-of-access request is
        // invisible to the report the CAP exists to produce.
        // ai-bridge #124 (VA-94247): the patient path cannot transfer, so an
        // urgent symptom files to After Hours through this same create-ticket
        // payload (urgentSymptomOnLine.ts); pcp-ticket is never touched. A
        // vision change of unclear timing is asked about once, then filed.
        const onLine = urgentSymptomOnLine({ callSid: patientCallId, callId, texts: [narrative] });
        if (onLine.status === 'clarify') {
          return refusePcp(`missing_required_field:${onLine.ask === 'onset' ? 'symptomOnset' : onLine.ask === 'severity' ? 'symptomSeverity' : 'symptomDetails'}`, {
            say: onLine.question,
            guidance: onsetClarifyResult('create_pcp_task', onLine.ask).fix,
          });
        }
        const urgentSymptom = onLine.status === 'urgent';

        const toMedicalRecords = urgentSymptom ? null : await fileToMedicalRecords(callId, metadata, state, narrative, {
          route: 'patient',
          floorReached: ticketBlocksUsed >= MAX_BLOCKS,
          spendBlock: () => (ticketBlocksUsed += 1),
        });
        if (toMedicalRecords) return toMedicalRecords as never;

        // A patient can retain a scheduling purpose alongside the patient
        // latch. Honor that stated intent (v128) before eyewear cues in the
        // summary; keep the surgery exception. The HVA Hub keeps these: of 57
        // in the 14 days to 2026-11-14 it moved 4, 1 of them to PCP Support.
        // Only the professional route stays in PCP Support (v236).
        const schedulingIntent = STATED_SCHEDULING_INTENT[state.callPurpose];
        // Never redirected when urgent: the note would go in the SMS body.
        const redirect = urgentSymptom ? null : (schedulingIntent
          ? schedulingRedirectForStatedIntent(schedulingIntent, narrative, PCP_DEPARTMENT_ID)
          : null) ?? detectCrossQueue(narrative, PCP_DEPARTMENT_ID);
        // Never null for 18, but handled rather than asserted: a missing
        // catch-all must not silently file into another department's Other.
        const home = otherReasonFor(PCP_DEPARTMENT_ID);
        if (!redirect && !home) return refusePcp('no_catchall_for_pcp');
        // v250: a request leaving PCP Support goes to a team that works the
        // patient's own chart. With no date of birth and the ask not spent,
        // ask it once before filing (`ownDobBeforeAnotherTeam.ts`).
        const now = Date.now();
        const dobAsk = ownDobBeforeAnotherTeam(state, redirect?.departmentName, ownDobAsked, now);
        if (dobAsk.ask) {
          if (dobAsk.spends) {
            ownDobAsked.set(dobAsk.key, now);
            pcpDirector.noteDobAskedByAGate(callId);
          }
          return refusePcp('missing_required_field:patientDob', {
            say: dobAsk.prompt,
            guidance: ownDobAskGuidance(dobAsk.team, dobAsk.prompt),
          });
        }
        const patientName = patientNameOnTheTicket(state);
        const body = sanitizeForSms(
          [
            'Patient called the PCP Support line.',
            // A relative's request is named for the patient; who rang goes here.
            patientName.calledBy ? `Caller: ${patientName.calledBy} (not the patient).` : null,
            patientName.missing?.length
              ? `NOT CAPTURED ON THE CALL: the patient's ${patientName.missing.length === 2 ? 'name' : patientName.missing[0]}.`
              : null,
            redirect ? redirect.note : null,
            // The ask was spent and no date came: say so on a ticket whose
            // team needs one to find the chart.
            redirect ? recordsDobGap(state) ?? null : null,
            '',
            narrative,
          ].filter((l) => l !== null).join('\n'),
        ).value;

        const patientPayload: CreateTicketParams = {
          ...(urgentSymptom
            ? {
                departmentId: URGENT_NON_TRANSFER_FILING.departmentId,
                requestTypeId: URGENT_NON_TRANSFER_FILING.requestTypeId,
                requestReasonId: URGENT_NON_TRANSFER_FILING.requestReasonId,
              }
            : {
                departmentId: redirect?.departmentId ?? PCP_DEPARTMENT_ID,
                requestTypeId: redirect?.requestTypeId ?? home!.requestTypeId,
                requestReasonId: redirect?.requestReasonId ?? home!.requestReasonId,
              }),
          patientFirstName: patientName.firstName,
          patientLastName: patientName.lastName,
          // v235: the patient's own date of birth, asked before filing.
          ...dobColumns(state.patientDob),
          patientPhone: String(state.callbackNumber ?? metadata.callerPhone ?? ''),
          preferredContactMethod: 'phone',
          description: body,
          priority: urgentSymptom
            ? URGENT_NON_TRANSFER_FILING.priority
            : urgency === 'urgent' || urgency === 'high' ? 'high' : 'medium',
          // Both POSTs and later tool invocations must replay the same write
          // if the ticket was created but its response was lost.
          idempotencyKey: patientTicketKey,
          callData: { agentUsed: 'pcp', ...(metadata.callSid ? { callSid: metadata.callSid } : {}) },
        };
        // Scope the refusal to this exact routed payload, without putting its
        // patient details or narrative into a director-state key.
        const refusalKey = createHash('sha256').update(JSON.stringify(patientPayload)).digest('hex');
        // A repeated missing routing field cannot be fixed by changing priority.
        const { priority: _priority, ...routingPayload } = patientPayload;
        const routingRefusalKey = `routing:${createHash('sha256').update(JSON.stringify(routingPayload)).digest('hex')}`;
        const priorRoutingRefusal = state.patientRoutingRefusals?.[refusalKey]
          ?? state.patientRoutingRefusals?.[routingRefusalKey];
        if (priorRoutingRefusal !== undefined) {
          return refusePcp(priorRoutingRefusal, { guidance: exhaustedRoutingGuidance });
        }
        // v307: a Surgery ticket needs a surgeon on this path too (surgeonTie.ts,
        // VA-95838). This path posts directly, so it runs the shared check here:
        // an optometrist provider comes off, and a no-surgeon refile is an
        // appointment request (HVA Hub, for every caller language).
        const tied = await guardSurgeonTie(patientPayload, { requestText: narrative });
        const sendPayload = tied.params;
        let patientResult = await ticketingApiClient.createTicket(sendPayload);
        const missingRoutingField = missingFieldFromError(patientResult.error);
        const refusedForRouting = (!patientResult.success || !patientResult.ticketNumber)
          && isTerminalRefusal(patientResult.statusCode);
        // PCP intake has no office field to submit after a re-ask, so an Optical
        // refusal for the office takes the unassigned exit. Persist an exhausted
        // refusal for this payload. Outages and other fields keep their existing
        // failure path; a rejected POST cannot have filed.
        const unassignedExit = refusedForRouting
          && sendPayload.departmentId === 1
          && (missingRoutingField === 'office' || missingRoutingField === 'location');
        // A Surgery refusal for the surgeon is NOT sent back unassigned with
        // `routingAskExhausted` (the exit #562 removed, which filed VA-95838 into
        // Surgery with no surgeon): it refiles as an appointment request.
        const surgeonRefile = refusedForRouting
          ? refileAfterSurgeonRefusal(sendPayload, missingRoutingField, narrative, ['office', 'location'])
          : null;
        let filedPayload = sendPayload;
        if (unassignedExit) {
          patientResult = await ticketingApiClient.createTicket({ ...sendPayload, routingAskExhausted: true });
        } else if (surgeonRefile) {
          filedPayload = surgeonRefile;
          patientResult = await ticketingApiClient.createTicket(filedPayload);
        }
        // Where it actually went, when the surgeon check moved it off Surgery.
        const refiledTo = filedPayload.departmentId !== patientPayload.departmentId
          ? ({ 9: 'HVA Hub', 15: 'OCS Hub' } as Record<number, string>)[filedPayload.departmentId]
          : undefined;

        if (!patientResult.success || !patientResult.ticketNumber) {
          // CAbf717457 reached six identical surgeon refusals. The unassigned
          // exit above now handles routing fields; other refusals retain the
          // existing guidance, without claiming a failed write was recorded.
          const status = patientResult.statusCode;
          const refused = isTerminalRefusal(status);
          // Only payload refusals are permanent; timeouts, rate limits and
          // credential failures can recover before a later tool invocation.
          if ((unassignedExit || surgeonRefile) && isTerminalRefusal(status)) {
            const rejectedField = missingFieldFromError(patientResult.error);
            const cacheKey = rejectedField === missingRoutingField ? routingRefusalKey : refusalKey;
            pcpDirector.update(callId, {
              patientRoutingRefusals: {
                ...state.patientRoutingRefusals,
                [cacheKey]: patientResult.error ?? 'ticket_creation_failed',
              },
            });
          }
          return refusePcp(patientResult.error ?? 'ticket_creation_failed', {
            ...(refused ? {} : { retryable: true }),
            ...(refused
              ? {
                  guidance: unassignedExit || surgeonRefile
                    ? exhaustedRoutingGuidance
                    : 'The ticketing system refused this payload and will refuse it again unchanged — ' +
                      'do NOT call this tool again with the same details. Its own words were: ' +
                      `"${patientResult.error ?? 'no reason given'}". If that names something the ` +
                      'caller can answer, ask them for it in your own words and try once with it ' +
                      'added. If it does not, explain that the request has not been filed; ' +
                      'do not promise a callback or say it is recorded.',
                }
              : {}),
          });
        }
        pcpDirector.recordDisposition(callId, 'CREATE_TASK');
        pcpDirector.markTicketFiled(callId, 'create_ticket', patientResult.ticketNumber, {
          payload: { ...filedPayload, ...(unassignedExit ? { routingAskExhausted: true } : {}) },
          sent: [laterDetailSignature(narrative, filedPayload.patientPhone)],
        });
        console.info(
          `[PCP] patient caller filed to ${refiledTo ?? (redirect ? redirect.departmentName : urgentSymptom ? 'After Hours (urgent symptom)' : 'PCP Support')} ` +
            `(dept ${filedPayload.departmentId}) as ${patientResult.ticketNumber}`,
        );
        return {
          success: true,
          ticketNumber: patientResult.ticketNumber,
          ...(redirect ? { routed_to: refiledTo ?? redirect.departmentName } : {}),
          message: redirect
            ? `Filed as ${patientResult.ticketNumber} with our ${refiledTo ?? redirect.departmentName} team. Read the ticket number back and say that team will follow up.`
            : `Filed as ${patientResult.ticketNumber}. Read the ticket number back to the caller.`,
        };
      }

      /**
       * THE THIRD DOOR TO A RECORDS FILING. Codex P1, PR #273.
       *
       * A professional call already classified `patient_medical_records_request`
       * can reach `create_pcp_task` instead of the records tool — the prompt
       * prefers the records tool, and a prompt preference is not a structural
       * guard. `ticketReadiness` above deliberately excludes the delivery
       * fields, so without this the request files with nowhere to send it, and
       * the whole point of asking was to stop exactly that.
       *
       * Placed AFTER the patient branch on purpose. A patient asking for their
       * own records leaves through `file_records_ticket`, which carries the
       * CAP-compliant `deliver_to` gate; asking here as well would put the same
       * question to them twice, which is the complaint this line keeps being
       * corrected for. This gate is for the path that reaches the PCP endpoint.
       *
       * Shares `ticketBlocksUsed` with every other gate on this call, so a
       * caller who will not answer cannot be held forever — the floor in
       * ticketRequirements.ts, not a second budget beside it.
       */
      /**
       * A PROFESSIONAL RECORDS REQUEST IS STILL A RECORDS REQUEST — operator
       * ruling, 2026-09-14: any professional caller's records request files to
       * Medical Records, off the clock.
       *
       * It has to be read off the NARRATIVE, because the purpose slug cannot
       * see it: only a patient request carries
       * `patient_medical_records_request`, since the records tool sets that
       * slug itself. A clinic asking for a chart is `peer_to_peer` or
       * `service_inquiry`, so `isRecordsRequest` returns false for every one
       * of them and both the delivery ask and the route would be skipped.
       *
       * Measured before this, over live PCP records tickets in department 18
       * (backfills excluded): 41 of them, 16 from a provider organisation, 6
       * from a medical assistant or referral coordinator, 6 from a health
       * plan. Literal "peer-to-peer" appears in 2 — which is why the rule
       * reads the CALLER rather than the phrase.
       */
      const recordsByNarrative = asksForRecords(narrative);
      const deliveryAsk = enrichingTheTicket ? undefined : deliveryAskFor(state, recordsByNarrative);
      const deliveryTurn = deliveryAsk && deliveryAskTurn(deliveryAskedAt.get(deliveryAsk.field), Date.now());
      // A sibling call inside the batch window gets the same question whatever the strike
      // budget reads: the ask that spent the last strike has not been answered yet.
      if (deliveryAsk && deliveryTurn !== 'spent' && (deliveryTurn === 'sibling' || ticketBlocksUsed < MAX_BLOCKS)) {
        if (deliveryTurn === 'ask') {
          ticketBlocksUsed += 1;
          deliveryAskedAt.set(deliveryAsk.field, Date.now());
        }
        return refusePcp(`missing_required_field:${deliveryAsk.field}`, {
          say: deliveryAsk.prompt,
          guidance:
            'NOT AN ERROR — say nothing about a system or a problem. This is a records request and we cannot send ' +
            `records without knowing where they go. Ask: "${deliveryAsk.prompt}" then call this tool again. ` +
            "If the caller does not know or will not say, record recordsDeliveryMethod as 'unspecified' and file — " +
            'the ticket will say so.',
        });
      }
      /**
       * ROUTED BEFORE THE NOTE IS APPENDED, and the order is the point.
       *
       * `file_records_ticket` writes its own "Send to:" line from the state,
       * so appending `ticketDeliveryNote` first would put the same sentence on
       * the case twice. The note is for the PCP ticket this falls back to when
       * the route declines — which it does whenever the narrative is not a
       * records request, or the caller cannot be established as a professional
       * one, or Medical Records refuses and the strike budget is spent.
       */
      const toMedicalRecords = enrichingTheTicket
        ? null
        : await fileToMedicalRecords(callId, metadata, state, narrative, {
            route: 'professional',
            floorReached: ticketBlocksUsed >= MAX_BLOCKS,
            spendBlock: () => (ticketBlocksUsed += 1),
          });
      if (toMedicalRecords) return toMedicalRecords as never;

      /**
       * PCP-LINE SCHEDULING STAYS IN PCP SUPPORT. v236, operator 2026-11-14:
       * "Keep in PCP Support." A professional's schedule, reschedule or
       * cancel request files here, on the PCP endpoint, like every other
       * request from an office. Since v17 it had gone to the HVA Hub
       * (department 9), and over the 14 days to 2026-11-14 the Hub sent 200
       * of the 202 back to PCP Support, every move by a staffer.
       *
       * The line those tickets carried about whose callback number it is
       * (v67) comes with them, so a staffer still knows when the number is
       * only the office's caller ID. It goes on every filing, a re-file
       * included, as the delivery and gap notes do, and reads the number as
       * it stands now.
       */
      if (state.callPurpose && STATED_SCHEDULING_INTENT[state.callPurpose]) {
        const provenance = callbackProvenanceNote(state, metadata.callerPhone);
        if (provenance) narrative = `${narrative}\n\n${provenance}`;
      }
      if (isRecordsRequest(state, recordsByNarrative)) narrative = `${narrative}${ticketDeliveryNote(state)}`;
      const filed = await submitPcpTicketDurable(
        buildPayload(metadata, state, disposition, narrative, urgency, undefined, failureInformation, missing),
      );
      if (!filed.success) return filed;
      pcpDirector.recordDisposition(callId, disposition);
      pcpDirector.markTicketFiled(callId, 'pcp', filed.ticketNumber);
      // HELD IN THE OUTBOX (v285): the request is kept and will be sent; there
      // is no number to read back yet.
      const response = filed.filed_pending ? { ...filed, message: heldFilingMessage() } : filed;
      /**
       * THE REQUEST IS SAFE, SO NOW WE MAY ASK FOR THE CREDENTIALS — and this
       * tool has to hand the question over, because nothing else will.
       *
       * `ENRICHMENT_AFTER_FILING` holds `callerRole` and `callerEmail` back
       * until a disposition is on the record, which is the line above. But
       * only `record_pcp_intake` names a question, and the model has no
       * reason to call it again once it has a ticket number to read out — so
       * without this the two fields unlock into a conversation that has
       * already moved on, and the enrichment never happens. Codex P1 on #318,
       * and it is right: the prompt's "then ask once more" is an instruction
       * competing with a wrap-up the rest of the prompt drives hard, where
       * this is the tool result itself naming the field.
       *
       * `askNext`, NOT `next`, and that is the whole budget question. This is
       * a question handed back to be SPOKEN, so it charges — v33's rule is
       * that the place a question is spoken is the place it is charged, and
       * reading `next()` here instead would give `callerEmail` a second ask
       * through the back door, which is exactly what the operator cut.
       *
       * The answer goes to `record_pcp_intake` because that is where these
       * fields live; the model then files once more and ticketing-app #275
       * enriches the SAME ticket rather than opening another.
       */
      const decision = pcpDirector.askNext(callId);
      const enrich = decision.nextQuestion;
      if (!enrich) return response;
      /**
       * AND THE EXHAUSTION TRAVELS WITH IT — Codex P2 on #318, and it is the
       * #315 lesson pointed at a second call site.
       *
       * `askNext` reports `askBudgetSpent` on the SAME turn as the final
       * permitted question, precisely so a caller who hangs up on that prompt
       * is still counted. Projecting straight to `.nextQuestion` threw the
       * report away, and this branch is where it matters most: a caller who
       * volunteered their role gets `callerEmail` here as their ONE ask, and
       * if they go there is no later `record_pcp_intake` to carry the signal.
       * The instrument would have missed exactly the calls it was built for.
       *
       * `nextQuestion` rides along because `toolTimeline` gates the whole
       * outcome read on it (`toolTimeline.ts:321`) — `askBudgetSpent` alone
       * would be dropped before it reached the table.
       */
      if (decision.askBudgetSpent?.length) {
        console.log(`[PCP ASK BUDGET] ${callId}: stopped asking for ${decision.askBudgetSpent.join(', ')} — budget spent`);
      }
      return {
        ...response,
        nextQuestion: enrich,
        ...(decision.askBudgetSpent ? { askBudgetSpent: decision.askBudgetSpent } : {}),
        say: enrich.prompt,
        guidance:
          (response.filed_pending ? `${heldFilingMessage()} ` : '')
          + 'The ticket is FILED — nothing is wrong, do not apologise, and do not tell the caller to wait. '
          + `Ask them: "${enrich.prompt}" Then record the answer with record_pcp_intake, and when it stops `
          + 'naming a field call create_pcp_task once more so the answer lands on the SAME ticket. '
          + 'If they have already hung up, their request is recorded and nothing more is needed.',
      };
    },
  });

  const recordAutomated = recordedTool({
    name: 'record_automated_resolution',
    description: 'Record a no-ticket automated outcome, but only after an authoritative tool succeeded.',
    parameters: z.object({ narrative: z.string().min(1).max(12000) }),
    execute: async ({ narrative }) => {
      const { state, missing } = ticketState(callId);
      if (!state.callPurpose) return refusePcp('call_purpose_required');
      // The AUTOMATE gate is a real safety property and stays: an automated
      // resolution may only be claimed off an authoritative tool that actually
      // succeeded. It refuses structurally now rather than throwing.
      if (!getPcpCallPurpose(state.callPurpose).allowedDispositions.includes('AUTOMATE')) {
        return refusePcp('automate_not_allowed_for_purpose');
      }
      const source = getPcpCallPurpose(state.callPurpose).authoritativeSource;
      if (!source || !state.completedTools.includes(source)) return refusePcp('authoritative_tool_success_required');
      const response = await submitPcpTicket(buildPayload(metadata, state, 'AUTOMATE', narrative, 'routine', undefined, undefined, missing));
      if (response.success) pcpDirector.recordDisposition(callId, 'AUTOMATE');
      if (!response.success) return response;
      /**
       * SAY THE ANSWER BEFORE THE LINE GOES QUIET (task #147). This tool
       * returned bare success, terminate_call became legal the instant the
       * disposition was recorded, and on nine PCP calls a day (09-14..16) the
       * appointment lookup the clinic had rung for succeeded, this recorded
       * it as resolved, and the call ended with the agent's own question as
       * its last words — the answer never spoken. The records tool below
       * carries the same fix for the same reason; the bridge now also refuses
       * a hangup while a tool answer is unvoiced (v56), and this is the
       * instruction that refusal sends the model back to.
       */
      return {
        ...response,
        guidance:
          'Recorded. Now tell the caller, in full, what the lookup found — the appointment date, time, office and ' +
          'provider, or that nothing is scheduled — then ask if there is anything else before ending the call.',
      };
    },
  });

  const handoff = recordedTool({
    name: 'handoff_to_pcp',
    description: 'Create the required durable PCP ticket, then dial the configured PCP human queue. If transfer fails, update the same ticket as the fallback task.',
    parameters: z.object({
      narrative: z.string().min(1).max(12000),
      urgency: z.enum(['normal', 'high', 'urgent']).default('high'),
      /**
       * WHAT THE CALLER SAID WHEN WE OFFERED THEM THE CHOICE.
       *
       * Optional, and its absence is meaningful rather than neutral — see
       * `readQueueChoice`. Send it only after the caller has actually heard
       * the warning and answered it; the tool speaks the warning itself on the
       * first attempt and will not read this field then.
       */
      callerAcceptedQueue: z.boolean().optional(),
      callerStatedARequest: CALLER_STATED_A_REQUEST,
    }),
    execute: async ({ narrative, urgency, callerAcceptedQueue, callerStatedARequest }) => {
      // v204: a stated request clears the no-request ask (Codex P2 on #452).
      if (callerStatedARequest === true) pcpDirector.noteRequestStated(callId);
      const { state, missing } = ticketState(callId);
      // An explicit request to be CONNECTED to a person. Deliberately narrow:
      // "caller from the front desk asking about a referral" is not a request
      // to be transferred, and dialing the queue on it would be worse than
      // the bug being fixed (review 2026-08-09).
      const askedThisTurn = asksForAPerson(narrative);
      if (askedThisTurn) pcpDirector.markCallerRequestedHuman(callId);
      /**
       * THE LATCH, NOT THIS TURN'S WORDS. Codex P1, PR #273.
       *
       * The one-round intake sends the model away and brings it back, and the
       * narrative it returns with describes THE ANSWER, not the original ask:
       * "Caller declined to give their name", or a purpose they finally
       * stated. Neither matches `asksForAPerson`, so reading only this turn
       * broke the ruling it was built for —
       *
       *   the purpose gate below refused with `call_purpose_required` on a
       *   caller who declined, and
       *   `escalationDetailsMap` recorded `callerRequestedHuman: false`, which
       *   makes `resolveHandoffDestination` withhold the number.
       *
       * "One round then transfer anyway" would have become "one round then
       * nothing" for exactly the caller the round exists to serve.
       *
       * `markCallerRequestedHuman` has always latched this on the director, and
       * the director's own `eligibleByAsk` has always read the latch. This
       * local copy was the only thing still asking "did they say it THIS
       * time?".
       *
       * MY TESTS HID IT by passing the same bare-ask narrative on every retry —
       * a shape no real call produces, since the model summarises what just
       * happened rather than repeating itself.
       */
      const askedForAPerson = askedThisTurn || Boolean(state.callerRequestedHuman);
      // A professional who asked for a person is not blocked by a missing
      // classification (operator 2026-08-09). The purpose is still recorded
      // on the ticket; it just no longer decides whether the phone rings.
      if (!state.callPurpose && !askedForAPerson) return refusePcp('call_purpose_required');
      // Not eligible to DIAL is not a reason to lose the request. Previously
      // this threw before it even reached the eligibility check, so the caller
      // got neither a transfer nor a ticket. Now the request is filed as a task
      // and the agent is told so, in the same shape it already handles for a
      // transfer that fails to connect.
      if (!pcpDirector.next(callId).handoffEligible) {
        // Latched BEFORE the payload is built, because `buildPayload` reads it.
        // This is the "the agent asked to dial and was told it could not" fact,
        // and it has to survive onto a ticket `create_pcp_task` may file several
        // turns later — see handoffNotAttempted.ts.
        pcpDirector.markHandoffRefusedAsIneligible(callId);
        // A REFUSED TRANSFER WITH NO REQUEST BEHIND IT FILES NOTHING (v204).
        // 16 of the 18 person-only PCP tickets of 2026-11-10 were this
        // fallback: the caller said they wanted a person, the transfer was
        // refused, and the ticket said only that. Ask once what they need.
        if (callerStatedARequest === false && nothingOnRecordForThisRequest(callId)) {
          return refuseNoRequest(callId, 'handoff_to_pcp', 'handoff_not_eligible_no_request', {
            handoffStatus: 'HANDOFF_UNAVAILABLE',
            askLatched: askedForAPerson,
          });
        }
        const fallback = await submitPcpTicketDurable(
          buildPayload(metadata, state, 'CREATE_TASK', narrative, urgency, undefined, 'handoff_not_eligible', missing),
        );
        if (fallback.success) {
          pcpDirector.recordDisposition(callId, 'CREATE_TASK');
          pcpDirector.markTicketFiled(callId, 'pcp', fallback.ticketNumber);
        }
        // Which failure copy: the one that CONFIRMS a number, or the one that
        // ASKS for one. `callbackNumber` is seeded from caller ID above, so it
        // is empty only when the ANI was withheld, blocked or non-E.164 — and
        // then "Is this the best number to reach you on?" points at nothing.
        // (Codex P2, #300.) The `_task_created` sibling is unaffected: the
        // request is on record there, and the number question is not its job.
        const failureSlug = state.callbackNumber
          ? 'handoff_not_eligible'
          : 'handoff_not_eligible_no_callback';
        return refusePcp(fallback.success ? 'handoff_not_eligible_task_created' : failureSlug, {
          handoffStatus: 'HANDOFF_UNAVAILABLE',
          ticketNumber: fallback.ticketNumber,
          fallbackRecorded: fallback.success,
          ...(fallback.filed_pending ? { filed_pending: true } : {}),
          askLatched: askedForAPerson,
        });
      }
      /**
       * THE QUEUE IS A CHOICE, NOT A DESTINATION. Operator ruling, 2026-09-13.
       *
       *   "For anyone that requests to speak to a representative, that should
       *    trigger the warning... We Will Not create tickets for anyone that
       *    chooses to be transferred. if they drop off, their record is lost.
       *    Their choice. If they accept, we transfer them to the queue, if they
       *    want to continue, we create a ticket with all the information
       *    needed."
       *
       * PLACED AFTER THE ELIGIBILITY CHECK, for the reason the pre-transfer
       * intake is: offering a choice we cannot honour is worse than not
       * offering it. A caller the director will not transfer must not be asked
       * to pick the queue and then told no.
       *
       * PLACED BEFORE THE PRE-TRANSFER INTAKE, because the choice decides
       * whether there is a transfer to prepare for at all. Asking for a name
       * and a callback number and only then asking "did you want to be
       * connected?" spends a round on a caller who was about to decline, and
       * on the accept path it spends it on a briefing nobody will read.
       *
       * WHAT THIS COSTS THE ACCEPTING CALLER: one extra turn. They hear the
       * choice, say connect me, and are then asked the one intake question
       * before the dial. Whether that second question should be dropped on the
       * accept path — the warning has just told them nothing carries over, so
       * asking for their name immediately after is arguably incoherent — is a
       * question for the operator, not a decision to take here. The 2026-09-08
       * "one round then transfer anyway" ruling is left standing verbatim.
       *
       * THREE OUTCOMES, AND ONLY TWO OF THEM ARE NEW:
       *
       *   accepted          hand them over, file NOTHING. The only path that
       *                     dials with the request recorded nowhere, and the
       *                     only one that needs the durability gate relaxed.
       *   declined          no dial. Back to the intake; create_pcp_task files
       *                     it with its own readiness rules behind it.
       *   not_established   EXACTLY TODAY'S BEHAVIOUR — file, then dial.
       *
       * That third row is the safety property of this whole change. The new
       * rule only ever fires on words the caller actually said; anything
       * vague, anything the model failed to bring back, and anything after a
       * wandered-off turn falls through to the proven path. So the only way to
       * lose the ticket is an explicit yes, and the only way to lose the dial
       * is an explicit no.
       */
      /**
       * SCOPED TO A CALLER WHO ASKED, because that is what the ruling says:
       * *"for anyone that requests to speak to a representative."*
       *
       * `handoffEligible` is wider than the ask — `eligibleByAsk ||` a purpose
       * whose default disposition is HAND_OFF with a complete intake, which
       * dials somebody who never requested a person. Offering that caller a
       * choice would be inventing procedure, and honouring their yes would
       * suppress a ticket the operator never said to suppress. They keep
       * today's path untouched.
       *
       * The same latched `askedForAPerson` the rest of this tool reads, not a
       * fresh look at this turn's narrative — for the reason recorded above
       * it: the model comes back describing the ANSWER, not the original ask.
       */
      const choice = askedForAPerson ? readQueueChoice(callerAcceptedQueue) : 'not_established';
      if (askedForAPerson && !queueChoiceOffered) {
        queueChoiceOffered = true;
        return refusePcp('queue_choice', { say: QUEUE_CHOICE_WARNING });
      }
      if (choice === 'declined') {
        // A LATCH, not `setCallerChoseTheQueue(false)`. That one is reversible
        // because it is withdrawn when a dial fails; this records that the
        // caller said no, which does not stop being true. It is what puts
        // `caller_declined_queue` on the ticket the model files next.
        pcpDirector.markCallerDeclinedTheQueue(callId);
        console.info(`[PCP] the caller chose to have it taken here rather than hold for the queue (${callId})`);
        const declined = refusePcp('queue_choice_declined');
        // An office that skipped the read to reach the transfer is read now,
        // before filing (Codex P2 on #575).
        return aboutAPatientUnread(pcpDirector.get(callId))
          ? { ...declined, guidance: `${declined.guidance} ${ABOUT_A_PATIENT_STEP_AFTER_DECLINE}` }
          : declined;
      }
      /**
       * ONE ROUND OF INTAKE, THEN THE DIAL — WHATEVER THEY SAID.
       *
       * Operator ruling, 2026-09-08: "the ask wins, one round then transfer
       * anyway." Until now `eligibleByAsk` carried NO field requirement at
       * all, so a caller whose first words were "can I speak to a
       * representative" reached the dial on an empty intake and the staffer
       * who picked up started from zero — which is exactly what he asked
       * about: "if someone just says representative, you don't know, how can
       * you warm transfer?"
       *
       * PLACED AFTER THE ELIGIBILITY CHECK on purpose. A caller the director
       * will not transfer must not be asked questions and then told no; only
       * a transfer that is actually going to happen pays for this turn.
       *
       * AND BEFORE THE TICKET WRITE, so the answers land ON the ticket rather
       * than arriving after it. The request is still filed either way — the
       * second attempt writes it — so a caller who says nothing loses nothing.
       *
       * The latch is checked, not the answers: it is spent on being ASKED, not
       * on being answered. That is what makes it impossible to loop. See
       * src/pcp/preTransferIntake.ts for why one turn beats three, and why the
       * patient's name is deliberately not on the list.
       */
      /**
       * AND A CALLER WHO SAID YES IS NOT ASKED ANYTHING ELSE. Operator,
       * 2026-09-13: *"they asked for a person, get them to a person."*
       *
       * This narrows the 2026-09-08 "one round then transfer anyway" ruling
       * to the paths where the round still buys something, and it does so on
       * the operator's word rather than on my reading of the transport.
       *
       * WHY THE ROUND IS EMPTY ON THIS PATH. It exists to fill the briefing
       * the staffer hears and the ticket the request lands on. A caller who
       * chose the queue gets neither: nothing is filed by rule, and a blind
       * redirect briefs nobody. Worse, the sentence immediately before it has
       * just told them that what we have gone over does not carry over — so
       * asking for their name straight afterwards contradicts the warning we
       * made them listen to, in the same breath.
       *
       * WHAT IT COSTS, and where the cost is paid instead: if the queue then
       * fails to answer, the fallback ticket carries less than it would have.
       * That is the right place to ask, because it is the first moment a
       * ticket is actually going to exist — and `handoff_no_answer`'s guidance
       * already tells the model to confirm the callback number and collect
       * what is missing. `callbackNumber` is seeded from caller ID before
       * anyone speaks, so the fallback is not blind even before that.
       *
       * Every other path — declined, unclear, no answer, and a transfer the
       * caller never asked for — still gets the round, unchanged.
       */
      /**
       * ONE CHOICE, THREE CONSEQUENCES — and since 2026-10-01 they are the
       * operator's, stated together: what we ASK (nothing more), what teardown
       * does (no sweep behind them), and whether we FILE (no, unless the queue
       * never picks up). From 09-15 to 10-01 this decided only the first two;
       * see the history in `queueChoice.ts`. Each consequence still reads this
       * one value at its own site, so a future ruling that splits them again
       * has three places to change rather than one boolean to untangle.
       */
      const callerChoseTheQueue = choseTheQueue(choice);
      if (!callerChoseTheQueue && !preTransferAskUsed) {
        const question = preTransferQuestion(preTransferGaps(state));
        if (question) {
          preTransferAskUsed = true;
          return refusePcp('pre_transfer_intake', { say: question });
        }
      }
      const requestedAt = new Date().toISOString();
      // The ticket contract requires a purpose. When the caller simply asked
      // for a person before saying why, record the generic inquiry so the
      // durable ticket validates — the staffer who picks up learns the rest
      // from the caller. Without this the payload is rejected and the dial is
      // never reached (review 2026-08-09).
      const handoffState = state.callPurpose
        ? state
        : { ...state, callPurpose: 'service_inquiry' as const };
      /**
       * THE PRE-DIAL TICKET — EXCEPT FOR A CALLER WHO CHOSE THE QUEUE.
       *
       * Operator ruling, 2026-10-01, withdrawing the 2026-09-15 reversal:
       * *"if the caller chooses to go into the queue, do not create the ticket
       * ... if you choose the queue, we dont generate a ticket. As long as we
       * are explaining this on the call as we should, we should be fine."*
       *
       * The explanation is `QUEUE_CHOICE_WARNING`, which the caller has just
       * heard and said yes to: "nothing we've gone over transfers with you".
       * It was written for the 2026-09-13 no-ticket rule and never changed, and
       * the prompt still says "Yes means the queue, no ticket and nothing kept"
       * — so the code is what moves back into line, not the words.
       *
       * The payload is still BUILT on every path, because the settle callback
       * below files it if the queue never picks up — see
       * `queueChoiceOwesATicket`. It is only SENT here for everybody else:
       * an unanswered choice and a transfer nobody asked for keep the durable
       * ticket and both gates below, unchanged (CAa37f1a42).
       *
       * `REQUESTED` is what it says before the dial. The line below turns it
       * into DIALING / TRANSFERRED_TO_QUEUE once the redirect goes out, and
       * never into CONNECTED.
       */
      const preDialPayload = buildPayload(metadata, handoffState, 'HAND_OFF', narrative, urgency, {
        requested: true, requestedAt, attempted: false, finalStatus: 'REQUESTED',
      }, undefined, missing);
      const initial = callerChoseTheQueue ? undefined : await submitPcpTicket(preDialPayload);
      if (initial?.success) pcpDirector.markTicketFiled(callId, 'pcp', initial.ticketNumber);
      /**
       * THE PRECONDITION IS "THE REQUEST IS ON RECORD" — NOT "THIS WRITE
       * RETURNED 200". CAa37f1a42, 2026-09-04 16:11.
       *
       * A surgery-center coordinator asked for a representative, was told
       * "give me one moment while I connect you", and was connected to nobody.
       * The handoff write failed three times; create_pcp_task then filed
       * PCP-57486; and the gate below still refused, because it was reading
       * its OWN write rather than the invariant it exists to protect. The
       * request was durable and the caller was held back anyway.
       *
       * The failing write was the ticket API rejecting every HAND_OFF payload
       * — a strict schema that did not declare `dispositionGrantedByExplicitAsk`,
       * the field attached ONLY when a caller explicitly asks for a person.
       * That is fixed on the ticketing app, which makes this path rare rather
       * than impossible: any future write failure lands here the same way.
       *
       * AUTOMATE is deliberately not durable. It records a disposition and
       * files nothing — the ticket API returns before inserting — so treating
       * "a disposition was recorded" as "a ticket exists" would dial a caller
       * whose request is written down nowhere.
       */
      /**
       * ON RECORD **AND** STILL ON THE LINE. Codex P1 on PR #273.
       *
       * A recorded disposition alone is not enough to dial on, because
       * teardown writes one. `pcpDirector.get()` hands back the stored object
       * rather than a copy, and `sweepPcpUnfiledCall` — which runs when the
       * caller hangs up — files "CALLER HUNG UP BEFORE THE REQUEST WAS
       * COMPLETE" and records CREATE_TASK on that very object. A caller who
       * drops while this write is in flight would therefore satisfy the gate
       * and get the PCP team dialled for nobody: a staffer picking up to
       * silence, which is worse than the bug this gate change fixes.
       *
       * Liveness turns on when teardown STARTS, not when the sweep finishes.
       * The sweep is nearly the END of teardown — `voiceAgentRoutes.ts` marks
       * the call ended, awaits `cancelActiveOfficeLegs`, and only reaches the
       * sweep later behind a dynamic import — so waiting for the metadata to
       * disappear leaves a window in which a caller who has already gone still
       * reads as live. `pcpCallIsLive` closes it (Codex, round 2 on PR #273).
       *
       * It has to be checked HERE rather than left to the handoff callback:
       * on the sequential PCP path `voiceAgentRoutes.ts:1501` clears
       * `abortedPcpHandoffs` before the dial loop, wiping the evidence of the
       * very disconnect that check exists to detect.
       *
       * Reading the live field rather than a snapshot is deliberate. A
       * snapshot taken before the write was tried first and mutation-tested
       * out: it distinguished no case liveness does not already cover, and it
       * would have refused a legitimate concurrent create_pcp_task filing on
       * a call that is still up.
       */
      const requestIsOnRecord =
        state.dispositionRecorded === 'CREATE_TASK' || state.dispositionRecorded === 'HAND_OFF';
      const callStillLive = pcpCallIsLive(callId);
      /**
       * LIVENESS GATES THE DIAL, NOT ONE BRANCH OF IT. Codex round 4.
       *
       * The previous shape only consulted `callStillLive` when the ticket
       * write FAILED, so a caller who hung up while a SUCCESSFUL write was in
       * flight still reached handoffCallback(). Nothing downstream catches it:
       * the sequential path clears its abort marker before dialling. The
       * asymmetry was mine — refusing on failure and not on success has no
       * justification, and the race tests only ever covered the failure side.
       */
      if (!callStillLive) {
        console.warn(`[PCP] the call has ended — NOT dialling (${callId})`);
        return refusePcp('durable_ticket_required_before_handoff');
      }
      if (initial && !initial.success && !requestIsOnRecord) {
        // The dial is coming back the moment something durable exists; the
        // filing the model makes next lands on the PCP endpoint.
        return refusePcp('durable_ticket_required_before_handoff');
      }
      if (initial && !initial.success) {
        console.warn(
          `[PCP] handoff ticket write failed but the request is already durable (${state.dispositionRecorded}) — dialling`,
        );
      }
      /**
       * THE INVARIANT HAS A SECOND SATISFIER AGAIN, AND ONLY ONE (2026-10-01).
       *
       * The gate above exists so we never dial a caller whose request is
       * recorded nowhere — CAa37f1a42, where a coordinator was told "give me
       * one moment while I connect you" and connected to nobody, with the
       * refusal reading its own failed write instead of the invariant. That
       * invariant is unchanged for every caller who did not choose the queue:
       * `initial` is defined for them, so both branches above still run. For a
       * caller who did, `initial` is undefined and both branches are skipped
       * by construction.
       *
       * What the operator's ruling changes is not the invariant but who it
       * protects. A caller on this path was told, in the turn immediately
       * before, that nothing we have gathered goes with them — and chose it.
       * "Their choice" is the whole ruling, and a choice needs to have been
       * offered: `queueChoiceOffered` is a latch that always returns on the
       * first attempt, so there is no reachable path where `accepted` is read
       * from a caller who never heard the warning. That structure, not the
       * model's word, is what makes this safe.
       */

      /** Something is already on file for this caller as the dial goes out. */
      const filedBeforeTheDial = requestIsOnRecord || Boolean(initial?.success);

      /**
       * v130 extends v102's exemption to an answered queue. Snapshot before
       * redirecting: the stream and director are released before the dial
       * result arrives. Keep only the verdict in the pending callback.
       */
      const callerWasToldItWasRecorded = toldTheCallerItWasRecorded(
        (metadata.getTransferTranscript ?? metadata.getTranscript)?.() ?? '',
        (state.ticketsFiled ?? []).map((f) => f.ticketNumber).filter((t): t is string => Boolean(t)),
      );

      escalationDetailsMap.set(callId, {
        agentSlug: 'pcp',
        /**
         * THE TICKET LEARNS WHAT THE DIAL DID — and it is registered HERE
         * because there is nowhere later to register it.
         *
         * On the blind path the redirect ends the Media Stream, so by the time
         * Twilio's `<Dial action>` callback lands there is no agent, no tool
         * invocation and no closure left. `runtimeTransfer` snapshots this into
         * the pending-dial entry exactly as it snapshots `briefingGaps`,
         * because this map is deleted in `attempt`'s finally.
         *
         * ONLY WHEN THE PRE-DIAL WRITE SUCCEEDED. The ticketing app updates a
         * ticket it can find by `callSid` and INSERTS when it cannot, so
         * registering this after a failed write could open a SECOND ticket
         * minutes after the call, carrying a dial outcome and none of the
         * intake. A failed pre-dial write is already handled above.
         *
         * WHAT IT HOLDS: `preDialPayload`, which carries the caller's name and
         * callback number, for as long as the dial runs (the runtime evicts a
         * pending entry after an hour). That is a real extension of how long
         * this process holds those fields; it is the same payload the call
         * already built, and the entry is dropped the moment the dial settles.
         */
        onBlindDialSettled: callerChoseTheQueue
          ? async (settlement) => {
              /**
               * NOTHING TO UPDATE, AND ONE CASE TO FILE. No ticket exists for
               * this caller — that is the ruling — so a queue that picks up
               * writes nothing at all. A queue that never does leaves the
               * caller hearing "I have your request recorded", so THAT is when
               * the ticket the ruling withheld is owed; see
               * `queueChoiceOwesATicket` for why, and for the cancel exception.
               * The app INSERTS on an unknown callSid, which is exactly right
               * here: there is no earlier row to collide with.
               */
              if (!queueChoiceOwesATicket(settlement)) {
                /**
                 * AND A TICKET FILED EARLIER ON THE CALL GOES TOO, when it names
                 * no patient (operator, 2026-10-19). The queue has them, or they
                 * left while it rang; either way nobody is owed a callback on a
                 * ticket that cannot say who it is about. The app keeps one
                 * that names a patient. v130 also keeps it when the queue
                 * answers after the caller was told it is recorded.
                 */
                if (filedBeforeTheDial && !(settlement.outcome === 'queue_answered' && callerWasToldItWasRecorded)) {
                  await submitPcpWithdrawalMarkingHeld(callId, 'sent_to_queue');
                }
                console.info(
                  `[PCP] queue dial on the caller's own choice settled ${settlement.outcome}` +
                    ` — ${callerWasToldItWasRecorded && settlement.outcome === 'queue_answered' ? 'recorded ticket kept' : 'no ticket, by ruling'} (${callId})`,
                );
                return;
              }
              const { handoff, disposition } = handoffAfterQueueDial(settlement, { requestedAt, attemptedAt });
              const res = await persistSettlement(
                () => submitPcpTicket({ ...preDialPayload, disposition, handoff }),
              );
              console.info(
                `[PCP] the queue the caller chose never picked up (${settlement.outcome}) — ticket ` +
                  `${res.ok ? `filed on attempt ${res.attempts}` : 'NOT filed'} so the spoken line is true (${callId})`,
              );
            }
          : initial?.success
          ? async (settlement) => {
              // No `destination` here on purpose: at registration time the
              // dial has not happened. `settlement.dialedNumber` carries the
              // number the runtime actually dialled, off the pending entry.
              const { handoff, disposition } = handoffAfterQueueDial(settlement, {
                requestedAt,
                attemptedAt,
              });
              /**
               * RETRIED, because nothing else will. Codex P1 on #313.
               *
               * `handleBlindDialResult` forgets the pending dial and answers
               * Twilio 200 before this resolves, so a transient failure here
               * used to be one log line and the ticket stayed at DIALING —
               * on a `no_answer` that means the request is never reopened as
               * an OPEN task and the caller is never called back, which is
               * the loss v30 exists to close.
               *
               * This does NOT delay the webhook: the callback is already
               * fired-and-forgotten by the transport, so the retry window
               * sits entirely after Twilio has its TwiML.
               */
              const res = await persistSettlement(
                () => submitPcpTicket({ ...preDialPayload, disposition, handoff }),
              );
              /**
               * THE QUEUE HAS THEM, OR THEY LEFT WHILE IT RANG — so the
               * pre-dial ticket goes if it names no patient (operator,
               * 2026-10-19). A dial that did not land keeps it: the caller was
               * just told "I have your request recorded", and it is re-opened
               * as a task above. v130 keeps an answered queue's ticket when
               * the caller was already told it is recorded.
               */
              if (!queueChoiceOwesATicket(settlement) && !(settlement.outcome === 'queue_answered' && callerWasToldItWasRecorded)) {
                await submitPcpWithdrawalMarkingHeld(callId, 'sent_to_queue');
              }
              console.info(
                `[PCP] queue dial settled ${settlement.outcome} after ${settlement.ringSeconds}s ringing` +
                  `${settlement.connected ? `, ${settlement.talkSeconds ?? 0}s bridged` : ''}` +
                  ` — ticket ${res.ok ? `updated on attempt ${res.attempts}` : 'NOT updated'} (${callId})`,
              );
            }
          : undefined,
        /**
         * WHETHER THE REDIRECT'S OWN SENTENCE MAY SAY THE DETAILS ARE TAKEN
         * DOWN. `BLIND_TRANSFER_WARNING` ends "I've taken your details down, so
         * they have them either way" — true when a ticket exists, false for a
         * caller who chose the queue and has nothing filed. A ticket filed
         * EARLIER on the call (they filed, then asked for a person) makes it
         * true again, which is why this is not simply `!callerChoseTheQueue`.
         */
        /**
         * AND ONLY WHEN IT NAMES A PATIENT (2026-10-19). A ticket that names
         * none is withdrawn the moment the queue answers (above), so telling
         * the caller "I've taken your details down" on the way there would be
         * a sentence the system is about to make false.
         */
        requestOnRecord: filedBeforeTheDial && namesAPatient(state),
        callerRequestedHuman: askedForAPerson,
        callerType: state.callPurpose,
        reason: narrative,
        patientFirstName: state.patientFirstName,
        patientLastName: state.patientLastName,
        patientDob: state.patientDob,
        callbackNumber: state.callbackNumber,
        /**
         * BUILT FROM THE PARTS THAT EXIST. This was a template literal, and a
         * template literal stringifies `undefined` — a caller who said only
         * "representative" produced "undefined, undefined", which is truthy,
         * so the office heard it read out. `buildPcpTransferBriefing` now
         * refuses placeholder text as a floor; this is the source.
         */
        providerInfo: [state.callerRole, state.callerOrganization].filter(Boolean).join(', ') || undefined,
        /**
         * WHAT THE ONE ROUND DID NOT GET, recorded at the moment of the dial.
         *
         * Operator: "build it and the telemetry." Without it, "does one round
         * actually fill the briefing?" can only be answered by listening to
         * calls.
         *
         * COMPUTED HERE, FROM THIS INVOCATION'S `state`. An earlier version of
         * this comment claimed it was "recomputed from the live state rather
         * than reused from the gate above", implying a stale value was being
         * avoided — there is none. `state` comes from `ticketState(callId)` at
         * the top of THIS execute, which is the attempt AFTER the question, so
         * it already carries whatever the caller answered. Mutating it to the
         * director's own object changed no test, because
         * `pcpDirector.get()` returns the live reference `state` is derived
         * from: they are the same object. The claim was decoration on a line
         * that is correct for a simpler reason.
         *
         * What WOULD break it is hoisting the gap list to the top of the tool
         * and reusing it for both the question and this record — that would
         * report the gate's input as its output, and every call would read as
         * unanswered. The test named for it guards that shape.
         */
        briefingGaps: preTransferGaps(state),
        /**
         * FALSE BY DESIGN ON AN ACCEPTED TRANSFER, not by failure.
         *
         * The pair reads "we asked, and this is what we still did not get".
         * On the queue-choice accept path we deliberately do not ask, so this
         * is false and `briefingGaps` is full — which is the intended shape,
         * not a round that misfired. Anyone measuring "does one round fill the
         * briefing?" (the 2026-09-08 telemetry ask) must exclude those calls
         * rather than score them as empty answers; they are absent from the
         * population, not zeroes in it.
         */
        askedBeforeDial: preTransferAskUsed,
        /** The one field the operator named first, and the one never sent. */
        callerName: state.callerName,
      });
      const attemptedAt = new Date().toISOString();
      /**
       * ARM THE SWEEP EXEMPTION BEFORE THE DIAL, BECAUSE THE RACE IS THE DIAL.
       *
       * On the blind path `redirectCallerToQueue` ends the Media Stream, so
       * teardown starts while this await is still outstanding —
       * `voiceAgentRoutes.ts` marks the call ended and eventually reaches
       * `sweepPcpUnfiledCall`. None of that sweep's existing exits catch this
       * caller: no disposition is recorded (that is the promise), and
       * `handoffStatus` is not `CONNECTED` and never will be, because a queue
       * is not a person. It would file "CALLER HUNG UP BEFORE THE REQUEST WAS
       * COMPLETE" for the one caller we undertook not to file for.
       *
       * Setting it after the dial would lose that race every time the redirect
       * is fast, which is the normal case.
       */
      if (callerChoseTheQueue) pcpDirector.setCallerChoseTheQueue(callId, true);
      const outcome = await handoffCallback();
      const ok = Boolean(outcome && outcome.ok);
      /**
       * A DIAL THAT NEVER LANDED RE-ARMS THE SWEEP, AND OWES THEM A TICKET.
       *
       * "If they drop off, their record is lost — their choice" is about a
       * caller who LEFT. It is not about a caller still on the line because
       * the queue did not answer: their choice was the queue, and they did not
       * get it. So a failed dial withdraws the exemption, the fallback write
       * below files the CREATE_TASK, and `handoff_no_answer` — whose copy says
       * "I have your request recorded" — becomes true again rather than the
       * broken promise this line keeps being corrected for.
       */
      if (callerChoseTheQueue && !ok) pcpDirector.setCallerChoseTheQueue(callId, false);
      /**
       * A BLIND TRANSFER IS NOT A CONNECTION, and the ticket must not claim
       * one. Rosa's design, approved 2026-09-08: the PCP caller is put into
       * the call centre's own queue with a spoken warning, and a ticket is
       * filed either way "so it's searchable by phone number".
       *
       * That ticket's whole value is to the staffer who reads it AFTER the
       * caller gave up in the hold queue. `CONNECTED` tells them the
       * conversation already happened; `DIALING` tells them the caller was
       * put through and we stopped being able to see what happened, which is
       * exactly true. Both values already exist in the ticketing app's
       * `PCP_HANDOFF_STATUSES`, so this needs nothing from that team — and
       * `humanAnswerStatus` is free text there, which is where the
       * unambiguous word goes.
       *
       * `connectedAt` stays UNSET for the same reason: there is no instant a
       * human answered, and inventing one would put a timestamp on an event
       * nobody observed.
       */
      const handedToQueue = Boolean(outcome && outcome.ok && outcome.handedToQueue);
      const finalStatus: PcpHandoffStatus = ok
        ? (handedToQueue ? 'DIALING' : 'CONNECTED')
        : ((outcome && !outcome.ok && outcome.status) || 'FAILED');
      pcpDirector.recordHandoffResult(callId, { status: finalStatus as PcpConversationState['handoffStatus'], reason: outcome && !outcome.ok ? outcome.reason : undefined });
      const finalDisposition: PcpDisposition = ok ? 'HAND_OFF' : 'CREATE_TASK';
      // Re-read rather than reuse: the caller may have given more during the
      // transfer narration. Non-throwing — this runs AFTER the dial, so a throw
      // here loses the outcome record on a call that really did connect.
      const { state: rawFinalState, missing: finalMissing } = ticketState(callId);
      const finalState = rawFinalState.callPurpose
        ? rawFinalState
        : { ...rawFinalState, callPurpose: 'service_inquiry' as const };
      /**
       * THE POST-DIAL WRITE, ON EVERY PATH BUT ONE.
       *
       * From 2026-09-15 to 2026-10-01 this ran for an accepted transfer too, so
       * the queue arm was countable in `tickets`. The operator withdrew that on
       * 2026-10-01 (see the pre-dial note above), and the cost is the one the
       * 09-13 ruling already carried: accepted transfers are INVISIBLE in
       * `tickets.pcp_handoff_*`. Count them from `call_logs.runtime_outcome =
       * 'transferred'` on the pcp lane, and from the `[PCP] handed to the queue`
       * console line — never from tickets, where they will read as a fall.
       *
       * The fields carry Rosa's vocabulary exactly, and none of it is new:
       * `handedToQueue` gives `DIALING` with `humanAnswerStatus =
       * TRANSFERRED_TO_QUEUE` and NO `connectedAt`, so the ticketing app's
       * `humanHandoffOccurred = finalStatus === 'CONNECTED'` stays false. The
       * v20 rule — nothing on the blind path may record that a human answered
       * — is untouched by filing; it was never the ticket's existence that
       * claimed a person, it was the status.
       *
       * The app upserts on `callSid`, so this is an UPDATE of the pre-dial
       * row rather than a second ticket.
       */
      /**
       * AND NOTHING AFTER IT EITHER, ON THE SAME RULING — but only when the
       * caller actually went. A redirect that FAILED leaves them on the line
       * with the agent, not in the queue they chose: the exemption above is
       * withdrawn, and this write files the CREATE_TASK `handoff_no_answer`
       * then tells them about ("I have your request recorded").
       */
      const updated = callerChoseTheQueue && ok ? undefined : await submitPcpTicket(buildPayload(metadata, finalState, finalDisposition, narrative, urgency, {
        requested: true,
        requestedAt,
        attempted: true,
        attemptedAt,
        // Recorded whether or not it connected. A failed transfer with no
        // destination is an unanswerable question later; see HandoffOutcome.
        destination: outcome ? outcome.destination : undefined,
        humanAnswerStatus: handedToQueue ? 'TRANSFERRED_TO_QUEUE' : finalStatus,
        connectedAt: ok && !handedToQueue ? new Date().toISOString() : undefined,
        finalStatus,
        failureReason: outcome && !outcome.ok ? outcome.reason : undefined,
        fallbackTicketStatus: ok ? undefined : 'OPEN',
      }, outcome && !outcome.ok ? outcome.reason : undefined, finalMissing));
      if (updated?.success) {
        pcpDirector.recordDisposition(callId, finalDisposition);
        pcpDirector.markTicketFiled(callId, 'pcp', updated.ticketNumber);
      }
      if (callerChoseTheQueue && ok) {
        console.info(
          `[PCP] handed to the queue on the caller's own choice — no ticket filed, by ruling 2026-10-01 (${callId})`,
        );
      }
      const settled = {
        handoffStatus: finalStatus,
        ticketNumber: initial?.ticketNumber ?? updated?.ticketNumber,
        fallbackRecorded: Boolean(updated?.success),
      };
      if (ok) return { success: true, ...settled };
      /**
       * A DIAL THAT FAILED HAS TO COME BACK WITH WORDS. CAa2a3a1c1, 2026-09-08.
       *
       * This return used to be `{success:false, ...settled}` and nothing else,
       * so the model was handed a bare failure and improvised — it resumed the
       * intake script mid-transfer while the caller asked "did you try to
       * connect?". See `handoff_no_answer` in refusals.ts for the transcript.
       *
       * The three statuses differ in what happened on OUR side and not at all
       * in what the caller is owed, so two of them share their copy and the
       * third reuses the eligibility line that was already written for it.
       * HANDOFF_UNAVAILABLE reaching here is the POLICY refusing at dial time
       * — the earlier eligibility check catches the director's refusal — and
       * the caller hears the same thing either way.
       *
       * `fallbackRecorded` is deliberately not what selects the copy. The
       * request is durable before the dial (`requestIsOnRecord`, above) and
       * `initial` has already written a ticket, so a failed FALLBACK write is
       * a lost outcome record, not a lost request: telling the caller their
       * request went nowhere would be the false statement, not the reassuring
       * one.
       */
      const slug =
        finalStatus === 'NO_ANSWER'
          ? 'handoff_no_answer'
          : finalStatus === 'HANDOFF_UNAVAILABLE'
            ? 'handoff_not_eligible_task_created'
            : 'handoff_failed';
      return refusePcp(slug, settled);
    },
  });

  const patientMedicalRecordsIntake = recordedTool({
    name: 'handle_patient_medical_records_request',
    description: 'Create an isolated PCP manual-review task only for an explicit request for copies or release of a patient medical record. Never use for peer-to-peer or medical-group requests. Put each answer it asks for in its own field.',
    /**
     * EVERY FIELD THIS TOOL ASKS FOR IS ONE OF ITS OWN ARGUMENTS (v197).
     *
     * It used to take a narrative and nothing else, while asking "by fax, by
     * email, or by mail?". The answer had nowhere to go: the field lived on
     * record_pcp_intake, which this tool's refusal never named. On
     * CAcb222de3b32c7449aa01c3188adc5b6d the caller said "Fax." and the model
     * called this tool three more times with fax in the narrative; the ticket
     * (PCP-82755) said both "fax" and "Delivery method NOT captured". 15 of 15
     * such PCP records tickets in 2026-10-27..11-10 had the same shape.
     *
     * The descriptions are short on purpose: each refusal names the field to
     * fill (recordsAskGuidance), and the lane's tool definitions are held to a
     * ceiling (toolFieldDescriptionsReachTheWire.test.ts).
     */
    parameters: z.object({
      narrative: z.string().min(1).max(12000),
      callerName: z.string().min(1).optional(),
      callerOrganization: z.string().min(1).optional(),
      callerIsThePatient: z.boolean().optional().describe('True only when the caller is the patient asking for their own records.'),
      patientFirstName: z.string().min(1).optional(),
      patientLastName: z.string().min(1).optional(),
      patientDob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      callbackNumber: z.string().min(7).optional(),
      recordsDeliveryMethod: z.enum(PCP_RECORDS_DELIVERY_METHODS).optional().describe("'unspecified' if they do not know."),
      recordsDeliveryDestination: z.string().min(3).optional().describe('The fax number, email address or mailing address they gave.'),
    }),
    execute: async ({ narrative, ...stated }) => {
      await applyRecordsAnswers(callId, stated);
      /**
       * ONE CALL, ONE TICKET — the same rule as create_pcp_task, read first,
       * before this tool reclassifies anything. A request already filed through
       * create-ticket gets its number back; one already on the PCP endpoint is
       * enriched there rather than routed to Medical Records as a second ticket.
       */
      const filedAlready = pcpDirector.filedForCurrentPatient(callId);
      if (filedAlready?.door === 'create_ticket') return alreadyFiledOnThisCall(callId, filedAlready.ticketNumber);
      const enrichingTheTicket = filedAlready?.door === 'pcp';
      pcpDirector.update(callId, { callPurpose: 'patient_medical_records_request' });
      /**
       * THE 27-SECOND TICKET, and why this tool now waits.
       *
       * On CA7a5f2bfa the records ticket filed 27 seconds in and the caller
       * answered questions for the following minute — all of it discarded,
       * because there is no amend path. Operator, 2026-08-17: "27 seconds is
       * not enough to gather the right information, we should not create a
       * ticket unless we have enough information to do so."
       *
       * It files EARLY today for a good reason, and that reason has to survive:
       * on 2026-08-06 this tool threw on any missing administrative field and
       * 21 records requests reached this line with nothing filed behind them —
       * including patients asking for their own records, and one caller who
       * rang back eight minutes later and got nothing a second time.
       *
       * So it now blocks on the three fields that matter and NOTHING else, with
       * the same two-strike floor as create_pcp_task, and the hangup fallback
       * (sweepPcpUnfiledCall) catches a caller who drops mid-intake. A records
       * request is still not discardable for want of a job title — it is just
       * no longer filed before we know whose records they are.
       */
      /**
       * THE RECORDS GATE (v197): who is calling, whose records, how, where —
       * in that order, one question at a time, each asked ONCE.
       *
       * Operator, 2026-09-16, opening every other PCP gate: "The only thing
       * that we are gating is if it's medical records." This tool's identity
       * check still read `ticketReadiness` with the module default, which that
       * same day made "never hold", so whose records they were was never
       * asked: 23 of 171 PCP records tickets in 2026-10-27..11-10 named no
       * patient, and on 18 of those nobody asked. Operator, 2026-11-10, on
       * PCP-82755: "what good does it do us if we create a ticket that leads
       * us to more work than had we taken the call ourselves."
       *
       * A field asked and not answered is not asked again (recordsIntakeGate),
       * so a caller who will not say files with the gap written on it — the
       * 2026-08-06 floor, no request lost. A caller who hangs up or chooses
       * the queue before it files leaves no ticket (the v87 and v100 rulings).
       * `ticketBlocksUsed` still advances on every ask so the Medical Records
       * route's own floor keeps its meaning.
       */
      {
        const { state: gateState } = ticketState(callId);
        const now = Date.now();
        const ask = recordsAskFor(gateState, recordsAsked, now);
        if (ask) {
          if (ask.spends) {
            recordsAsked.set(ask.key, now);
            ticketBlocksUsed += 1;
            // One date-of-birth ask per call: the intake does not ask it again.
            if (ask.field === 'patientDob') pcpDirector.noteDobAskedByAGate(callId);
          }
          return refusePcp(`missing_required_field:${ask.field}`, {
            say: ask.prompt,
            guidance: recordsAskGuidance(ask),
          });
        }
        const gapNote = annotationFor(recordsIdentityGaps(gateState));
        if (gapNote) narrative = `${narrative}\n\n${gapNote}`;
        const dobGap = recordsDobGap(gateState);
        if (dobGap) narrative = `${narrative}\n\n${dobGap}`;
      }
      const { state, missing } = ticketState(callId);
      /**
       * The delivery instruction goes ON the ticket, in words, because the
       * staffer who fulfils it cannot send anything without it. Appended to
       * the narrative rather than added to the API payload: the ticket schema
       * has no field for it, and inventing one would need the other team.
       */
      narrative = `${narrative}${ticketDeliveryNote(state)}`;
      /**
       * AND IT GOES TO MEDICAL RECORDS, which is the whole point of the tool.
       *
       * Operator, 2026-09-13: *"a medical records request should file a ticket
       * with medical records, not pcp."*
       *
       * IT DID NOT. This tool — the one NAMED for records — filed a plain PCP
       * ticket through `submitPcpTicket` into department 18 and never touched
       * the records library, the CAP fields, or department 16. The only route
       * that reached Medical Records lived inside `create_pcp_task`, gated on
       * the caller reading as a patient, and this tool sets
       * `callPurpose = 'patient_medical_records_request'` on entry — which
       * overwrites the `patient_caller` value that route keys on. So picking
       * the correctly-named tool actively defeated the correct route.
       *
       * MEASURED 2026-09-13, PCP tickets whose description mentions a medical
       * record: 54 in department 18, 2 in department 16 — and both of those 2
       * are dated 08-05 and 08-07, BEFORE the 2026-08-14 migration that wrote
       * the current route. Nothing has reached Medical Records from this lane
       * in the month since.
       *
       * The PCP filing below is kept as the FALLBACK, not the default: if the
       * narrative does not classify as a records request, or the library is
       * unavailable, the request is still taken here rather than lost. That
       * ordering is deliberate — `docs/BACKEND_HANDOFF.md`'s rule is that a
       * routing change must not cost a filing, and a request in the wrong
       * department is recoverable while a request nowhere is not.
       */
      /**
       * AN OFFICE IS NOT THE PATIENT (v197).
       *
       * This tool always took the patient route, which names the requester
       * "the patient themselves" and opens the case on the patient's own
       * 15-day clock unless a relationship was stated. In 2026-10-27..11-10, 2
       * of the 13 PCP records cases opened on that clock were a doctor's office
       * (CA29957eba32773563e1d4919e9f83dc6a, CA5df1d4e8dfc3084326b1059f68521b17)
       * — the #73052 defect. Now that the first question is "who am I speaking
       * with, and where are you calling from?", a caller who names where they
       * are calling from and has not said they are the patient takes the
       * professional route, the one create_pcp_task's professional path uses:
       * off the clock when the office can be classified (operator, 2026-09-14),
       * PCP Support for a person to route when it cannot.
       */
      /**
       * A STATED PERSONAL TIE WINS OVER A WORKPLACE (Box Codex review of
       * 7c8df0ca, P1). A daughter who works at a medical group and says she is
       * calling for her mother is her mother's personal representative, on the
       * patient's clock (operator, 2026-09-13: "personal rep stands in for the
       * patient"). The relationship she stated is read before the organisation
       * she named, so where she works cannot take her request off the clock.
       *
       * And a relationship the classifier does not recognise ("daughter",
       * "sister") is kept on the patient route too (Codex review of ccd2ebd6,
       * P2): only a stated relationship with professional words in it
       * (provider, health plan, legal) lets the workplace choose the
       * professional route. The error this leaves is a professional who
       * describes themselves in words no list holds being filed on the clock,
       * which costs a clerk a re-label; the other error would switch a
       * patient's own deadline off.
       */
      const { normalizeRequesterType } = await import('../tools/medicalRecordsTaxonomy');
      const statedRelationship = String(state.statedRelationship ?? '').trim();
      const statedTie = statedRelationship ? normalizeRequesterType(statedRelationship) : undefined;
      const professionalWords = statedTie === 'provider' || statedTie === 'health_plan' || statedTie === 'legal';
      const recordsRoute: 'patient' | 'professional' =
        state.callerIsThePatient !== true
        && String(state.callerOrganization ?? '').trim()
        && (!statedRelationship || professionalWords)
          ? 'professional'
          : 'patient';
      const toMedicalRecords = enrichingTheTicket
        ? null
        : await fileToMedicalRecords(callId, metadata, state, narrative, {
            route: recordsRoute,
            floorReached: ticketBlocksUsed >= MAX_BLOCKS,
            spendBlock: () => (ticketBlocksUsed += 1),
          });
      if (toMedicalRecords) {
        /**
         * READ THE ROUTE BACK ON THIS DOOR TOO (R-008, v296). The PCP-ticket
         * fallback below always confirmed "we will send them by fax to …";
         * the Medical Records door did not. Now that every records call takes
         * this door, the caller keeps the confirmation. A read-back, not a
         * second question: the delivery ask is still once per call.
         */
        const filed = toMedicalRecords as Record<string, unknown>;
        if (filed.success === true && typeof filed.message === 'string') {
          return { ...filed, message: `${filed.message}${spokenDeliveryLine(state)}` } as never;
        }
        return toMedicalRecords as never;
      }

      const response = await submitPcpTicketDurable(
        buildPayload(metadata, state, 'CREATE_TASK', narrative, 'high', undefined, 'patient_medical_records_request_isolated', missing),
      );
      if (response.success) {
        pcpDirector.recordDisposition(callId, 'CREATE_TASK');
        pcpDirector.markTicketFiled(callId, 'pcp', response.ticketNumber);
      }
      /**
       * SAY SOMETHING BEFORE THE LINE GOES QUIET.
       *
       * On CAdc07bca1b6e2c7daf43c9f3a8f5ee4fa this tool returned bare success.
       * Nothing told the agent to speak, terminate_call became legal the
       * instant the disposition was recorded, and the caller got "let me get
       * this logged for you — one moment" followed by a dead line. The patient
       * path in create_pcp_task has carried a `message` for exactly this
       * reason; records never did.
       */
      if (!response.success) {
        return { ...response, recordsPathwayUsed: false, isolatedFromPcpPurposes: true };
      }
      const deliveryLine = spokenDeliveryLine(state);
      if (response.filed_pending) {
        return {
          ...response,
          recordsPathwayUsed: false,
          isolatedFromPcpPurposes: true,
          message: `${heldFilingMessage('our medical records team')}${deliveryLine} Ask if there is anything else before ending the call.`,
        };
      }
      return {
        ...response,
        recordsPathwayUsed: false,
        isolatedFromPcpPurposes: true,
        message:
          `Filed as ${response.ticketNumber}. Read that number back to the caller and say our medical records ` +
          `team will follow up.${deliveryLine} Do not promise a date. Ask if there is anything else before ending the call.`,
      };
    },
  });

  const terminate = recordedTool({
    name: 'terminate_call',
    description: 'End the call only after the PCP director confirms the disposition is durably recorded.',
    parameters: z.object({ reason: z.enum(['completed', 'caller_declined', 'ghost_call', 'spam']) }),
    execute: async ({ reason }) => {
      if (!pcpDirector.next(callId).mayTerminate) return refusePcp('durable_disposition_required');
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) return refusePcp('missing_api_key');
      const response = await fetch(`https://api.openai.com/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`, {
        method: 'POST', headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (response.ok) {
        pcpDirector.clear(callId);
        // Deliberate, successful hangup — SIP recovery must not transfer
        // this finished call.
        markCallConcluded(callId, `terminate_call:${reason}`);
      }
      return { success: response.ok, reason, status: response.status };
    },
  });

  // The sweep runs after this closure is gone, so it needs the metadata that
  // buildPayload depends on — the callSid and the transcript getter.
  pcpCallMetadata.set(callId, metadata);

  const agent = new RealtimeAgent({
    name: pcpAgentConfig.name,
    handoffDescription: pcpAgentConfig.description,
    instructions: buildPcpPrompt(metadata),
    // v204: `callerStatedARequest` is optional in the zod (an older caller that
    // omits it files as before) and required on the wire, so the model always
    // says whether the caller stated a request (`requireOnTheWire`).
    tools: [
      recordIntake,
      publicKnowledge,
      appointmentLookup,
      requireOnTheWire(createTask, ['callerStatedARequest']),
      recordAutomated,
      requireOnTheWire(handoff, ['callerStatedARequest']),
      patientMedicalRecordsIntake,
      terminate,
    ],
  });
  agent.outputGuardrails = pcpSafetyGuardrails;
  return agent;
}

/**
 * A RECORDS REQUEST GOES TO MEDICAL RECORDS, THROUGH THE ONE LIBRARY.
 *
 * Extracted 2026-09-13 from inside `create_pcp_task`, where it was the only
 * copy — and where `handle_patient_medical_records_request`, the tool actually
 * NAMED for records, could not reach it. That tool filed a plain PCP ticket
 * instead, so the route measured: 54 PCP records tickets in department 18
 * against 2 in department 16, and both of those 2 predate the 2026-08-14
 * migration to the shared library. Zero have reached Medical Records since the
 * route was written.
 *
 * Extracted rather than copied for the reason this file already records: the
 * previous copy DRIFTED. It carried its own CAP logic, never gained the
 * operator's 2026-08-13 hard gate, and opened `mr_cases` rows with no
 * destination and no date range — starting a statutory clock nobody could work.
 * One library, one records contract, and now one call site shape.
 *
 * Returns `null` when the narrative is not a records request, so the caller
 * carries on with its own routing. Otherwise returns the tool's own envelope:
 * a refusal goes back verbatim so the model speaks the library's `askAs`.
 */
/**
 * PCP Support. The home department for this lane, and the `homeDepartmentId`
 * every routing decision on it is made against.
 *
 * Module scope because two paths need it — the patient branch's
 * `detectCrossQueue` call and the scheduling route below — and a second `18`
 * written out by hand is how two routing rules start disagreeing.
 */
const PCP_DEPARTMENT_ID = 18;

/**
 * THE ANSWER TO A SECOND FILING ON A CALL THAT ALREADY HAS ITS TICKET THROUGH
 * CREATE-TICKET. Nothing is POSTed: that endpoint has no upsert, so a POST is
 * a new ticket, which is the double ticket this exists to stop.
 *
 * `success: true` because the request IS filed — telling the model otherwise
 * would send it round again. `alreadyFiled` reaches the timeline so the guard
 * firing is a count rather than a console line.
 */
/**
 * WHETHER THE CALLER SAID WHAT THEY NEED — v204, operator 2026-11-11: "tickets
 * that are incomplete should not be filed."
 *
 * The model answers it, because telling "I need to speak with the staff" from
 * "I need to speak with the staff about a referral" is extraction (standing
 * instruction 3). Optional in the zod so a caller that omits it files as
 * before; required on the wire (`wireRequired`) so the model is always asked.
 *
 * v248: the description names the shapes the model read as a request. All
 * nine PCP tickets of 2026-11-17 whose only content was that the caller
 * wanted someone carried `true`: a staff member asked for by name (four),
 * "Dr. <name>", "the technician", "someone to talk to", a representative
 * and customer service. "A person" was read as a generic person, not as a
 * named one, a doctor or a department.
 */
const CALLER_STATED_A_REQUEST = z
  .boolean()
  .optional()
  .describe(
    'false when the caller has only asked to reach someone (a person, a staff member by name, a doctor, a technician, a department, customer service) and has not said what it is about; otherwise true.',
  );

/**
 * Nothing filed for the request the call is on: no ticket for this patient and
 * no disposition recorded. An enrichment re-file (v37) is never refused.
 */
function nothingOnRecordForThisRequest(callId: string): boolean {
  return !pcpDirector.filedForCurrentPatient(callId) && !pcpDirector.get(callId).dispositionRecorded;
}

/**
 * v215: which ask `create_pcp_task` gives a caller who asked only for a
 * person. When no one can be put through right now (the lunch closure, or a
 * transfer already failed on this call), the ask must not send the model to
 * `handoff_to_pcp`: that tool can only refuse again, and a second refusal
 * outside the batch window spends the one ask (CAc976c6fb, 2026-11-11).
 */
function noRequestAskFor(callId: string): 'no_request_stated' | 'no_request_stated_no_transfer' {
  return pcpDirector.next(callId).transferClosed ? 'no_request_stated_no_transfer' : 'no_request_stated';
}

/**
 * Refuse a filing that carries no request: ask once (`ask`), then, on a later
 * attempt still carrying none, say nothing is filed (`spent`), which also
 * lets the call end (director `mayTerminate`). Two calls inside the batch
 * window are one ask (`noteNoRequestStated`).
 */
function refuseNoRequest(
  callId: string,
  tool: string,
  askSlug: 'no_request_stated' | 'no_request_stated_no_transfer' | 'handoff_not_eligible_no_request',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const step = pcpDirector.noteNoRequestStated(callId);
  console.info(`[PCP] ${callId}: ${tool} — the caller asked only for a person; nothing filed (${step})`);
  return refusePcp(step === 'ask' ? askSlug : 'no_request_stated_spent', {
    refused: 'no_request_stated',
    noRequestAsk: step,
    ...extra,
  });
}

/**
 * v319: a later `create_pcp_task` on a patient-door ticket sends what is new to
 * that ticket under the filing's own idempotency key (`laterDetail.ts`). The
 * model is told it was added only when the app says it reached the ticket
 * (`detailsAdded`); otherwise it must not say so.
 */
/** v319: the patient door sends a later detail on; every other create-ticket door hands the number back. */
function laterDetailOrHandBack(
  callId: string,
  filed: FiledTicket,
  narrative: string,
  callback: string | undefined,
): Promise<Record<string, unknown>> | Record<string, unknown> {
  return filed.patientFiling && filed.ticketNumber
    ? sendLaterDetail(callId, filed.patientFiling, filed.ticketNumber, narrative, callback)
    : alreadyFiledOnThisCall(callId, filed.ticketNumber);
}

async function sendLaterDetail(
  callId: string,
  filed: FiledPatientTicket,
  ticketNumber: string,
  narrative: string,
  callback: string | undefined,
): Promise<Record<string, unknown>> {
  const [{ ticketingApiClient }, { sanitizeForSms }, { rejectedOnTheCall }] = await Promise.all([
    import('../../server/services/ticketingApiClient'),
    import('../services/gsm7'),
    import('../tools/rejectedNumberGuard'),
  ]);
  const sid = filed.payload.callData?.callSid;
  const plan = planLaterDetail(
    filed, narrative, callback, (t) => sanitizeForSms(t).value, (n) => rejectedOnTheCall(sid, n),
  );
  if (!plan.send) return alreadyFiledOnThisCall(callId, ticketNumber);
  // Reserved before the POST with no await in between, so a concurrent call
  // sees it in flight (Codex P2 on #585).
  (filed.pending ??= []).push(plan.signature);
  let res: Awaited<ReturnType<typeof ticketingApiClient.createTicket>> | undefined;
  try {
    res = await ticketingApiClient.createTicket(plan.params);
  } catch {
    res = undefined;
  }
  filed.pending.splice(filed.pending.indexOf(plan.signature), 1);
  // Only a send the app answered counts toward the dedupe and the cap: a
  // failed one must be retried when the caller says it again (Codex P2 on #585).
  if (res?.success) filed.sent.push(plan.signature);
  if (res?.ticketNumber && res.ticketNumber !== ticketNumber) {
    console.error(`[PCP] a later detail on ${ticketNumber} came back as ${res.ticketNumber} (${callId})`);
  }
  if (res?.success && res.detailsAdded === true && (!res.ticketNumber || res.ticketNumber === ticketNumber)) {
    console.info(`[PCP] a later detail was added to ${ticketNumber} (${callId})`);
    return {
      success: true,
      alreadyFiled: true,
      details_added: true,
      ticketNumber,
      message: `Added to ${ticketNumber}.`,
      guidance:
        `This was added to the request already filed on this call as ${ticketNumber}. Tell the caller it is ` +
        'added to that same request. It is not a new ticket: do not read the number again unless they ask, and ' +
        'do not call it a second or new ticket. Ask if there is anything else before ending the call.',
    };
  }
  console.info(`[PCP] a later detail on ${ticketNumber} was not confirmed on the ticket (${callId})`);
  return {
    success: true,
    alreadyFiled: true,
    details_added: false,
    ticketNumber,
    guidance:
      `This request is ALREADY FILED on this call as ${ticketNumber} — do not file it again. What the caller ` +
      'just added could not be confirmed on the ticket: do NOT say it was added or updated. Say the team will ' +
      'hear it in the recording of this call. Ask if there is anything else before ending the call.',
  };
}

function alreadyFiledOnThisCall(callId: string, ticketNumber: string | undefined): Record<string, unknown> {
  console.info(`[PCP] one call, one ticket — already filed as ${ticketNumber ?? '(number not returned)'}, nothing new created (${callId})`);
  return {
    success: true,
    alreadyFiled: true,
    ...(ticketNumber ? { ticketNumber } : {}),
    guidance:
      `This request is ALREADY FILED on this call${ticketNumber ? ` as ${ticketNumber}` : ''} — nothing new was ` +
      'created and you must not file it again. ' +
      // A request the outbox holds has no number yet; telling the model to
      // read one back is how it would invent one.
      (ticketNumber
        ? 'If you have not read the number back, read it now. '
        : 'There is no ticket number yet — do not read one back and do not invent one. ') +
      'Anything the ' +
      'caller added is on the call recording and reaches the team with the transcript after the call. Ask if there ' +
      'is anything else before ending the call.',
  };
}

/**
 * WHOSE CALLBACK NUMBER, AND WHETHER ANYBODY VOUCHED FOR IT (v67), for a
 * scheduling request kept in PCP Support (v236).
 *
 * On 2026-09-17 a staffer rang the number on one of these tickets and closed
 * it "Processed callback but line is unavailable... little to no information
 * provided": the number was the caller's ANI, which on a clinic PBX is a
 * trunk, and nothing on the ticket said it was unverified.
 *
 * The value and its label are resolved together (Codex P2 on #326): a caller
 * ID that is the word "anonymous" is never taken as a number, and a fallback
 * to caller ID is caller ID whatever the seed flag says.
 */
export function callbackProvenanceNote(state: PcpConversationState, callerPhone: string | undefined): string | null {
  const statedCallback = String(state.callbackNumber ?? '').trim();
  const callback = statedCallback || (isDialableAni(callerPhone) ? callerPhone! : '');
  if (!callback) return null;
  // Falling back to the ANI IS caller ID and nothing more. Only a number that
  // reached `state.callbackNumber` can have been vouched for, and there the
  // flag is the honest answer.
  const callbackIsCallerIdOnly = statedCallback ? state.callbackFromCallerIdOnly === true : true;
  return `Callback ${callback} reaches the requesting office, not the patient.`
    + (callbackIsCallerIdOnly
      ? ' UNVERIFIED — this is the inbound caller ID, not a number the caller gave;'
        + ' if it does not answer, ask them for a direct line.'
      : ' Given by the caller.');
}

/** A YYYY-MM-DD date of birth as the create-ticket birth columns, or nothing. */
export function dobColumns(dob: unknown): { patientBirthMonth?: string; patientBirthDay?: string; patientBirthYear?: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dob ?? '').trim());
  if (!m) return {};
  return { patientBirthYear: m[1], patientBirthMonth: m[2], patientBirthDay: m[3] };
}

/** The scheduling purposes: a patient's routes to the HVA Hub on it (v128); a professional's stays in PCP Support and carries the callback note (v236). */
const STATED_SCHEDULING_INTENT: Partial<Record<PcpCallPurposeSlug, StatedSchedulingIntent>> = {
  schedule_appointment: 'new',
  reschedule_appointment: 'reschedule',
  cancel_appointment: 'cancel',
};

/**
 * A care organisation's name, read ONLY on the PCP professional records route
 * after every existing classifier has declined (R-008, v296). Kept local on
 * purpose: the shared requester cue list feeds the records line too, where a
 * patient saying "I'm calling from the hospital" must not read as a provider.
 * On this route the caller has already named an organisation and has not said
 * they are the patient, and both answers it can give are off the clock.
 */
const CARE_ORGANISATION =
  /\b(health|medical|hospital|clinic|physicians?|doctors?|dr|family medicine|optometr\w*|ophthalm\w*|urgent care|nursing|rehab\w*|convalescent|post acute|medical records?)\b/i;

async function fileToMedicalRecords(
  callId: string,
  metadata: PcpAgentMetadata,
  state: PcpConversationState,
  narrative: string,
  /**
   * PCP'S FLOOR OUTRANKS THE LIBRARY'S REQUIREMENTS — and this parameter is
   * the whole reason the routing does not cost a filing.
   *
   * The two rules genuinely conflict. PCP's is "after the strike budget, file
   * with whatever we have" (2026-08-06, when 21 records requests were lost in
   * a day to blocking fields). The records library's is "these fields are
   * required" — `callback_number` among them, on a `required` list enforced
   * before the handler runs, which no `on_clock_ask_exhausted` flag can reach.
   *
   * Routing through the library without this made the library's rule win, and
   * `pcpIntakeDegradation` said so in the plainest possible terms: "never
   * filed after 6 attempts — the floor is broken". A degraded call that used
   * to leave a PCP ticket would have left nothing.
   *
   * So: while the budget is intact a refusal is returned and the agent asks —
   * that is the library working. Once the floor is reached, a refusal returns
   * `null` instead and the caller files its own ticket. Medical Records is the
   * preference; never losing the request is the rule.
   *
   * A LIBRARY REFUSAL SPENDS A STRIKE, and without that the floor is
   * unreachable — Codex P1, #296.
   *
   * `ticketBlocksUsed` was only ever advanced by PCP's OWN gates: the intake
   * readiness check and the delivery ask. A call whose intake is complete and
   * whose destination is already captured spends neither, so a refusal from
   * the library's own `required` list came back with the budget still at zero
   * — `callback_number` is on that list, enforced before the handler, and it
   * refuses under ten digits or over eleven while `record_pcp_intake` accepts
   * the same answer. Every retry then returned the identical refusal,
   * `floorReached` could never become true, and the fallback below never ran:
   * the request filed NOWHERE, where before this route existed it left a PCP
   * ticket. That is the exact number this change promised not to move.
   */
  budget: {
    /**
     * WHICH CALLER THIS IS, STATED RATHER THAN SNIFFED — operator ruling,
     * 2026-09-14, when professional records requests were let through.
     *
     * The two routes read WHO IS ASKING from different evidence and must not
     * borrow each other's. `patient` reads only the prose of
     * `statedRelationship`, exactly as it did before this parameter existed.
     * `professional` may read `callerFacilityType`, an enum a PROFESSIONAL
     * intake fills from a closed list and a patient has no business carrying.
     *
     * One shared rule would run the dangerous direction: a caller the model
     * classified `patient_caller` who somehow also carried a facility type
     * would read as a provider and come OFF the statutory clock. A patient's
     * own deadline can only be switched off by a mistake nobody sees, so the
     * routes are separated at the call site rather than inferred here.
     */
    route: 'patient' | 'professional';
    floorReached: boolean;
    spendBlock: () => number;
  },
): Promise<Record<string, unknown> | null> {
  const { classifyRecords, classifyRecordsRequest, classifyRequester, requesterTypeForFacility, mentionsRecordsIntent } =
    await import('../tools/medicalRecordsTaxonomy');
  /**
   * R-008 (ticketing-app #478 master routing table): "records go to Medical
   * Records whoever calls." Support Desk audit, 2026-12-08.
   *
   * When the agent has ALREADY classified the call as a records request — the
   * records tool sets this purpose on entry, and the intake can set it too —
   * this function used to re-decide it and decline, leaving the request in
   * PCP Support. Replayed over 2026-11-08..12-08: 130 PCP-line records
   * requests sat in dept 18 against 142 in dept 16. Of the 126 the replay
   * reproduces, 100 declined because the professional requester type could
   * not be named, and 26 because the narrative held no cue word
   * ("ophthalmology notes", "medical notes").
   *
   * So for a call classified as records, neither check may decline any more.
   * Every OTHER purpose keeps both checks exactly as before: a referral
   * question that names a primary care office must not become a records case
   * (Codex P1, #297).
   */
  const classifiedAsRecords = state.callPurpose === 'patient_medical_records_request';
  /**
   * INTENT FIRST, CLASSIFICATION SECOND — Codex P1, #297.
   *
   * `classifyRecords` picks WHICH records reason applies and carries bare
   * organisation words to do it ("primary care", "referring provider",
   * "legal"). It cannot be asked WHETHER this is a records request: on the
   * professional route that reads an `outside_referral_status` call as one.
   *
   * The patient route is left keyed on the classifier alone, exactly as v15
   * shipped it. That path is reached only from the `patient_caller` branch,
   * where the caller is the subject of their own request, and changing its
   * population is a separate before-and-after measurement rather than
   * something to slip into this one.
   */
  if (budget.route === 'professional' && !classifiedAsRecords && !mentionsRecordsIntent(narrative)) return null;
  // A records-classified call with no cue word files under Medical Records'
  // own catch-all reason (dept 16), not back to PCP Support.
  const recordsHit = classifiedAsRecords ? classifyRecordsRequest(narrative).classification : classifyRecords(narrative);
  if (!recordsHit) return null;

  const fileRecords = getTool('file_records_ticket');
  if (!fileRecords) return refusePcp('records_tool_unavailable', { retryable: true }) as never;

  /**
   * A PROFESSIONAL RELATIONSHIP IS NOT A PERSONAL ONE — Codex P1, #296.
   *
   * `statedRelationship`'s own question is *"What is your PROFESSIONAL
   * relationship to this patient?"*, so the modal caller on this line — a
   * medical assistant or coordinator at a doctor's office, 49% of it — answers
   * "primary care provider" or "referring provider". Mapping every non-empty
   * answer to `personal_representative` filed all of them as the patient's
   * personal representative on the `roa_patient` pathway with the statutory
   * clock running: the wrong requester on a CAP record, and a deadline
   * invented for records that are not going back to the patient.
   *
   * `resolveRequesterType` cannot correct it downstream. Its guard is
   * deliberately one-directional — never OFF the clock — so a stated on-clock
   * value beats an off-clock `provider` read from the prose. The stated value
   * has to be right at the source.
   *
   * Only the three OFF-clock professional types are taken from the classifier,
   * and only when the caller has not said they are the patient. Everything
   * else keeps the previous answer, so the daughter this ternary was written
   * for is still a personal representative and still on the clock. The guard
   * still stands behind it either way: a professional label can never pull a
   * request the narrative put on the clock off it.
   */
  const stated = String(state.statedRelationship ?? '').trim();
  const offClockType = (t: unknown) =>
    t === 'provider' || t === 'health_plan' || t === 'legal' || t === 'other';
  const professional = budget.route === 'professional'
    ? (() => {
        /**
         * A PHARMA REP IS THE ONE EXCLUSION from "any professional caller".
         *
         * They have no treatment relationship to the patient, so their asking
         * for a chart is not a request to route anywhere automatically — it is
         * something a person should look at. Returning null leaves it in PCP
         * Support, which is exactly where it goes today.
         */
        if (state.callerFacilityType === 'pharmaceutical_representative'
          || state.callPurpose === 'pharmaceutical_representative') return null;
        // The enum first. It is picked from a closed list, so unlike a cue
        // list matched against free speech there is nothing in it to drift.
        const fromFacility = requesterTypeForFacility(state.callerFacilityType);
        // A SPECIFIC facility wins outright; the generic bucket does not.
        // `other_healthcare_organization` is what a law firm picks, because the
        // enum has no attorney value — so letting it return here would file an
        // attorney on `third_party_other` and never reach the legal cues below
        // (Codex P2, #297). It still answers if the prose says nothing.
        if (fromFacility && fromFacility !== 'other') return fromFacility;
        // Then what they said about themselves, most specific first.
        for (const text of [stated, state.callerRole, state.callerOrganization]) {
          const t = text ? classifyRequester(String(text)) : null;
          if (offClockType(t)) return t;
        }
        if (fromFacility || !classifiedAsRecords) return fromFacility;
        /**
         * R-008: A RECORDS REQUEST WHOSE REQUESTER WE CANNOT NAME STILL FILES,
         * OFF THE CLOCK. This used to return null and leave it in PCP Support
         * — 100 calls in 30 days, e.g. PCP-95198 ("Community Health Center")
         * and PCP-95222 ("My Place Health").
         *
         * The reason it declined still holds and is still honoured: a
         * professional-route caller is never defaulted to `patient`, so no
         * stranger's request opens a patient's statutory clock. Only OFF-clock
         * types are produced here. The narrative is read next ("mutual
         * patient", "our patient" are provider cues), then a care
         * organisation's name, and only then the generic `other`
         * (third_party_other) — the label a clerk re-labels, never a deadline.
         * `resolveRequesterType` still puts it back ON the clock if the prose
         * says the caller is the patient or their representative.
         */
        const fromNarrative = classifyRequester(narrative);
        if (offClockType(fromNarrative)) return fromNarrative;
        if (CARE_ORGANISATION.test(`${state.callerOrganization ?? ''} ${state.callerRole ?? ''}`)) return 'provider';
        return 'other';
      })()
    : state.callerIsThePatient === true
      ? null
      : (() => {
          const fromRelationship = stated ? classifyRequester(stated) : null;
          return fromRelationship === 'provider'
            || fromRelationship === 'health_plan'
            || fromRelationship === 'legal'
            ? fromRelationship
            : null;
        })();

  /**
   * THE PROFESSIONAL ROUTE FILES ONLY WHEN IT KNOWS WHO IS ASKING.
   *
   * The patient route has a sound default — a caller on the patient branch who
   * named no relationship IS the patient, and `patient` is the on-clock answer
   * that protects them. The professional route has no such default: falling
   * back to it there would put a stranger's request on the patient's own
   * right-of-access clock and name them as the requester on a CAP record.
   *
   * So an unidentifiable professional caller is not routed at all, and their
   * request files to PCP Support exactly as it does today. Declining to route
   * costs the department-16 improvement on that call; guessing costs a
   * statutory deadline on somebody else's.
   */
  if (budget.route === 'professional' && !professional) return null;

  const requesterType = professional ?? (stated ? 'personal_representative' : 'patient');
  /** Who the CAP record names as the requester when it is not the patient. */
  const professionalDescriptor = [state.callerRole, state.callerOrganization]
    .map((v) => String(v ?? '').trim()).filter(Boolean).join(', ');

  const nameBits = String(state.callerName ?? '').trim().split(/\s+/).filter(Boolean);
  const recordsResult = (await fileRecords.handler({
    first_name: state.patientFirstName || nameBits[0] || 'Unknown',
    last_name: state.patientLastName || nameBits.slice(1).join(' ') || 'Caller',
    date_of_birth: state.patientDob ?? '',
    callback_number: String(state.callbackNumber ?? metadata.callerPhone ?? ''),
    request_description: `Patient called the PCP Support line.\n\n${narrative}`,
    request_reason_id: String(recordsHit.requestReasonId),
    /**
     * STATED, NOT DESCRIBED — and this is the line the whole extraction is for.
     *
     * It read `requester: 'the patient themselves'`, hardcoded, so a daughter
     * ringing about her mother filed as the patient: `requestor_type` wrong,
     * `requestor_name` hers reported as the patient's. The fix was attempted
     * once with a ternary and withdrawn, because the fallback wording
     * "…calling on the patient's behalf" matches SPEAKING_FOR_ANOTHER in the
     * taxonomy, resolving to `other` and taking a family member OFF the
     * statutory clock. Trading a naming error for a clock error under an OCR
     * Corrective Action Plan was not a trade to make on prose.
     *
     * `requester_type` removes the round trip: the director already HOLDS this
     * as `callerIsThePatient` and `statedRelationship`, so it is asserted
     * rather than re-derived from a sentence. And it is now safe to assert,
     * because the operator settled the clock on 2026-09-13 — *"personal rep
     * stands in for the patient"* — so both values this line can produce are
     * ON the clock. Getting the label right can no longer move the deadline;
     * it only fixes who the record says was asking. `resolveRequesterType`
     * refuses to let any stated value drop a request off the clock regardless.
     */
    requester_type: requesterType,
    requester: budget.route === 'professional'
      ? `${state.callerName ?? 'the caller'} — ${professionalDescriptor || stated || 'professional caller'}`
      : stated
        ? professional
          ? `${state.callerName ?? 'the caller'} — ${stated}`
          : `${state.callerName ?? 'the caller'} — ${stated} of the patient`
        : `the patient themselves${state.callerName ? ` (${state.callerName})` : ''}`,
    /**
     * PASS THE DELIVERY PCP ALREADY HOLDS — without this the route refuses.
     *
     * `file_records_ticket` hard-gates `deliver_to` and `date_range` when the
     * request is on the clock (operator, 2026-08-13: *"can we hard gate the
     * records to require the appropriate fields"*), because an `mr_cases` row
     * with no destination starts a statutory clock nobody can work.
     *
     * PCP collects the destination already, through its own records-delivery
     * intake, and the first version of this extraction did not forward it. The
     * suite caught it: every on-clock request came back as a refusal instead
     * of a filing. That is precisely the failure `docs/BACKEND_HANDOFF.md`
     * exists to stop — a routing change costing filings — and it would have
     * hit every patient records call on the lane.
     *
     * `date_range` is deliberately NOT invented here. PCP has never asked for
     * one, and filling it with "all records" would put words in a caller's
     * mouth on a compliance record. So the request files WITHOUT it and the
     * gap is written on the ticket — `on_clock_ask_exhausted` below.
     */
    ...(state.recordsDeliveryDestination
      ? { deliver_to: `${state.recordsDeliveryMethod ?? 'as arranged'} to ${state.recordsDeliveryDestination}` }
      : state.recordsDeliveryMethod && state.recordsDeliveryMethod !== 'unspecified'
        ? { deliver_to: String(state.recordsDeliveryMethod) }
        : {}),
    /**
     * AND THE METHOD ITSELF, AS A FIELD — v188. PCP asked it on 103 of 108
     * records calls (2026-10-25..11-07) and the answer reached the ticket only
     * inside the "Send to:" prose; `mr_cases.delivery_method_requested` was
     * empty on every PCP case until a staffer filled it. Forwarded so the
     * records tool puts it on the case. "unspecified" is passed too: it is an
     * answer, and it tells the tool not to ask a question this lane already did.
     */
    ...(state.recordsDeliveryMethod ? { delivery_method: state.recordsDeliveryMethod } : {}),
    /**
     * PCP CANNOT ASK, SO IT SAYS SO. Operator ruling, 2026-09-13, choosing this
     * over adding a date-range question to this lane.
     *
     * The library hard-gates `deliver_to` and `date_range` on an on-clock
     * request. PCP forwards the destination it already collects and has never
     * collected a range — so without this flag every patient records call comes
     * back a refusal and the request stays in department 18, which is the
     * defect this whole change exists to fix.
     *
     * The flag does not skip a question we could ask; it declares that this
     * lane has none left. The records lane, which does ask, never sets it and
     * its gate is untouched.
     */
    on_clock_ask_exhausted: true,
    // Not a schema field (R-008, v296): a call the agent already classified as
    // a records request files to Medical Records, not wherever the records
    // line's own keyword reading would send it.
    ...(classifiedAsRecords ? { pcp_classified_records: true } : {}),
    // Not a schema field: an outside office's callback reaches the office, not
    // the patient, so the records tool must not file it as `patientPhone` (the
    // app texts the patient there). It rides on the staff note instead.
    ...(budget.route === 'professional'
      ? {
          callback_reaches_office: true,
          callback_source:
            state.callbackFromCallerIdOnly === true || !String(state.callbackNumber ?? '').trim()
              ? 'caller_id'
              : 'given',
        }
      : {}),
    // Not a schema field: the records tool keys its POST on the call, and a
    // second patient on this call needs their own key. Codex P1, #351.
    ...(pcpDirector.patientKeySuffix(callId) ? { patient_scope: pcpDirector.patientKeySuffix(callId) } : {}),
    ...(metadata.callSid ? { call_sid: metadata.callSid } : {}),
    ...(metadata.callerPhone ? { caller_phone: metadata.callerPhone } : {}),
  })) as Record<string, any>;

  // A refusal here is a question for the caller, not a fault. Hand it back
  // verbatim so the model speaks the tool's own askAs — unless the caller's
  // own floor is spent, in which case the request must land somewhere.
  if (recordsResult?.success === false) {
    // An ask costs a strike wherever it comes from, and this one is the
    // library's. Read the floor AFTER spending, or the budget is exhausted one
    // invocation before anything notices — and on this lane the next
    // invocation is the one that never comes.
    const spent = budget.spendBlock();
    if (budget.floorReached || spent >= MAX_BLOCKS) {
      console.warn(
        `[PCP] Medical Records refused (${String(recordsResult.error ?? 'unknown')}) and the intake floor ` +
          'is spent — falling back to a PCP ticket rather than losing the request',
      );
      return null;
    }
    return recordsResult;
  }

  /**
   * `ticket_number`, NOT `ticketNumber` — and this was live.
   *
   * `file_records_ticket` returns snake_case (`ticket_number`, `requester_type`,
   * `cap_clock_applies`); the code extracted here read `recordsResult.ticketNumber`,
   * which is always undefined. So the one path that DID reach Medical Records
   * told the agent *"Filed as undefined with our medical records team. Read the
   * ticket number back"* — and the agent would have read it out.
   *
   * Not caught before because the path is nearly untravelled: 2 tickets ever,
   * both before the 2026-08-14 migration. Surfaced only when the extraction
   * put it under a test that asserts the number a caller is told. Filing a
   * ticket the caller cannot quote is most of the way to not filing one.
   */
  const filedNumber = recordsResult.ticket_number ?? recordsResult.ticketNumber;
  // Passed through so the PCP tool's own timeline counts a recovery: the
  // records tool is called as a plain handler here and is not recorded itself.
  const recovered = recordsResult.recovered_after_refusal === true ? { recovered_after_refusal: true } : {};

  /**
   * HELD, NOT NUMBERED — Codex P2 on #376.
   *
   * The records tool answers `success: true` with `filed_pending` and no
   * number when the outbox holds the request: on a plain outage, and since
   * v127 when a refused filing's recovery POST fails too. This branch read
   * every success as numbered and told the agent "Filed as undefined … Read
   * the ticket number back". The request is held and the worker will send it,
   * so it is still a filing; it just has no number to give.
   */
  if (!filedNumber) {
    pcpDirector.recordDisposition(callId, 'CREATE_TASK');
    pcpDirector.markTicketFiled(callId, 'create_ticket');
    console.info(
      `[PCP] records request held for Medical Records — no ticket number yet, the outbox will send it ` +
        `(${recordsHit.requestReason}, requester ${recordsResult.requester_type ?? requesterType})`,
    );
    return {
      success: true,
      filed_pending: true,
      routed_to: 'Medical Records',
      ...recovered,
      message: heldFilingMessage('our medical records team'),
    };
  }

  pcpDirector.recordDisposition(callId, 'CREATE_TASK');
  pcpDirector.markTicketFiled(callId, 'create_ticket', filedNumber);
  console.info(
    `[PCP] records request filed to Medical Records as ${filedNumber} ` +
      `(${recordsHit.requestReason}, requester ${recordsResult.requester_type ?? requesterType}, ` +
      `clock ${recordsResult.cap_clock_applies ? 'ON' : 'off'})`,
  );
  return {
    success: true,
    ticketNumber: filedNumber,
    routed_to: 'Medical Records',
    ...recovered,
    message: `Filed as ${filedNumber} with our medical records team. Read the ticket number back and say that team will follow up. Do not promise a date.`,
  };
}

/** Live PCP calls, so the teardown sweep can build a payload after the fact. */
const pcpCallMetadata = new Map<string, PcpAgentMetadata>();

/**
 * TEARDOWN HAS BEGUN — the earliest signal there is, and it has to be.
 *
 * Codex, round 2 on PR #273. `pcpCallMetadata` is not early enough on its own:
 * production teardown (`voiceAgentRoutes.ts`) adds the abort marker, then
 * `await cancelActiveOfficeLegs(callId)`, and only reaches
 * `sweepPcpUnfiledCall` much later behind a dynamic import. Across that whole
 * window the metadata is still present, so a handoff write that fails inside
 * it would read the call as live and dial a caller who has already gone.
 *
 * This is set SYNCHRONOUSLY at the top of that teardown, before any await, so
 * there is no window between the call ending and the dial being refused.
 *
 * Bounded rather than unbounded: the sweep clears its own id, and a size cap
 * catches any path that ends a call without one.
 */
const endedPcpCalls = new Set<string>();

/**
 * A proof call (from the operator line) runs no teardown filer, so the PCP
 * sweep's cleanup does not run either: release the call's state here instead
 * (src/runtime/proofCall.ts).
 */
export function releasePcpCallState(callId: string): void {
  pcpDirector.clear(callId);
  endedPcpCalls.delete(callId);
}

/** Record that this PCP call is over. Call it synchronously, first thing. */
export function markPcpCallEnded(callId: string): void {
  if (!callId) return;
  endedPcpCalls.add(callId);
  if (endedPcpCalls.size > 500) {
    // Oldest-first: Set preserves insertion order.
    for (const id of endedPcpCalls) {
      endedPcpCalls.delete(id);
      if (endedPcpCalls.size <= 250) break;
    }
  }
}

/** Is this call still up? False the moment teardown starts. */
/**
 * EXPORTED so the OLD CORE's sequential dial path can consult it too.
 *
 * `voiceAgentRoutes.ts` has its own disconnect marker, `abortedPcpHandoffs`,
 * and CLEARS it immediately before the dial loop — so a teardown that lands
 * while `addHumanAgent` is awaiting its Twilio client is erased by the very
 * code the marker exists to stop (Codex P1, PR #273). This registry is the one
 * the dial path does not own and cannot clear, which is exactly why it is the
 * one to ask.
 */
export function pcpCallIsLive(callId: string): boolean {
  return !endedPcpCalls.has(callId) && pcpCallMetadata.has(callId);
}

/**
 * A FILING STILL IN FLIGHT WHEN THE CALLER HANGS UP MUST NOT OUTLIVE THE
 * WITHDRAWAL (review P2, #353).
 *
 * Teardown does not wait for tool dispatches, so a create_pcp_task or
 * handoff_to_pcp POST — the handoff_not_eligible fallback among them — still
 * running at hang-up could commit after the app had answered the hang-up
 * withdrawal "nothing to do", and the empty ticket the ruling removes would
 * stand. Two halves:
 *
 *   1. the hang-up sweep waits for the call's in-flight filings, bounded by
 *      PCP_INFLIGHT_FILING_WAIT_MS, before it asks the app to withdraw;
 *   2. a filing that settles AFTER that withdrawal was sent asks again itself,
 *      with the same reason. The app decides from its own rows, so a second
 *      ask on a call whose ticket names a patient changes nothing.
 *
 * A transfer is not withdrawn here: the dial result decides, as before. The
 * old core passes no ending, so it neither waits nor withdraws.
 */
export const PCP_INFLIGHT_FILING_WAIT_MS = 4_500;

/** The tools whose dispatch POSTs a ticket for this call. */
const PCP_FILING_TOOLS = new Set(['create_pcp_task', 'handoff_to_pcp', 'handle_patient_medical_records_request']);

/** In-flight filings per call. An entry leaves when it settles, and the sweep drops the call's set. */
const inFlightPcpFilings = new Map<string, Set<Promise<unknown>>>();

/**
 * Calls whose hang-up withdrawal is pending ('awaiting') or has gone ('sent').
 * Needed AFTER teardown, by a filing that lands late, so the sweep cannot
 * clear it; capped like endedPcpCalls instead.
 */
const hangUpWithdrawals = new Map<string, 'awaiting' | 'sent'>();

function markHangUpWithdrawal(callId: string, state: 'awaiting' | 'sent'): void {
  hangUpWithdrawals.delete(callId);
  hangUpWithdrawals.set(callId, state);
  while (hangUpWithdrawals.size > 500) {
    const oldest = hangUpWithdrawals.keys().next().value;
    if (oldest === undefined) break;
    hangUpWithdrawals.delete(oldest);
  }
}

/** Wraps a filing tool's execute so the hang-up sweep can see it in flight. */
function trackPcpFiling(
  callId: string,
  toolName: string,
  run: (...args: any[]) => Promise<any>,
): (...args: any[]) => Promise<any> {
  if (!callId || !PCP_FILING_TOOLS.has(toolName)) return run;
  return async (...args: any[]) => {
    const pending = run(...args);
    let calls = inFlightPcpFilings.get(callId);
    if (!calls) {
      calls = new Set();
      inFlightPcpFilings.set(callId, calls);
    }
    calls.add(pending);
    try {
      return await pending;
    } finally {
      calls.delete(pending);
      if (calls.size === 0 && inFlightPcpFilings.get(callId) === calls) inFlightPcpFilings.delete(callId);
      if (hangUpWithdrawals.get(callId) === 'sent') {
        console.info(`[PCP] ${toolName} settled after ${callId}'s hang-up withdrawal — asking the app to withdraw again`);
        void submitPcpWithdrawalMarkingHeld(callId, 'caller_hung_up');
      }
    }
  };
}

/** Wait for these filings to settle, or for the bound. Never throws. */
async function settleWithin(pending: Promise<unknown>[], ms: number): Promise<void> {
  if (pending.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(pending),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/**
 * THE HANGUP FALLBACK — what makes "file later" safe to do at all.
 *
 * Blocking a ticket until we know who is calling, who it is about and how to
 * reach them (ticketRequirements.ts) is the operator's ruling, and on its own
 * it would simply move the lost-request failure later: a caller who drops
 * during the intake now leaves NOTHING, where before they left a thin ticket
 * filed at 27 seconds. This closes that.
 *
 * If the call ends with no durable disposition recorded, file what was
 * gathered, annotated so nobody mistakes a gap for something the caller said.
 *
 * THE GATE IS DELIBERATELY TIGHT, and the reason is on the record: azul's
 * equivalent sweep ran for every call on 2026-07-30 and put ~30 false "call
 * them back" tickets into the staff queue in two hours. A ghost call is not a
 * request. So this files only when the caller actually told us something —
 * a purpose AND some identity. `callbackNumber` is deliberately NOT enough on
 * its own: it is seeded from caller ID before anyone speaks, so it is present
 * on a silent call too.
 *
 * Never throws: the call is already over, and a failed sweep must not surface
 * anywhere near the caller.
 */
/**
 * How the call ended, and what was said on it, from the runtime's record. The
 * old core calls the sweep with no context and keeps its behaviour exactly.
 */
export type PcpTeardownContext = {
  outcome?: string;
  transcript?: string;
  /** The call's timed turns (v205): where the answer to the v204 ask is read. */
  turns?: ReadonlyArray<TeardownTurn>;
};

export async function sweepPcpUnfiledCall(callId: string, ctx: PcpTeardownContext = {}): Promise<void> {
  const metadata = pcpCallMetadata.get(callId);
  pcpCallMetadata.delete(callId);
  // Released here on every ending; a filing that settles later removes only
  // its own entry and finds the call's set gone.
  const inFlight = [...(inFlightPcpFilings.get(callId) ?? [])];
  inFlightPcpFilings.delete(callId);
  try {
    const state = pcpDirector.get(callId);
    /**
     * THE CALLER LEFT, SO NOTHING IS FILED FOR THEM — AND WHAT WAS FILED WITH
     * NO PATIENT ON IT IS WITHDRAWN. Operator, 2026-10-19:
     *
     *   "we are still receiving tickets for callers that hang up or are
     *    transferred to the q with a ticket that has no identifying
     *    information, any caller that hangs up will not get their ticket
     *    submitted, plain and simple."
     *
     * Two halves, both measured over 2026-10-12..16 (PCP Support, agent
     * tickets, calls the caller hung up on or that went to the queue):
     *
     *   - THIS FLOOR filed 38 of them after the caller had gone, 4 of those
     *     on calls that were in the queue, under a headline saying the caller
     *     hung up. It files nothing on either ending now. A call WE ended — a
     *     silent agent, the duration ceiling — is not a caller leaving, and
     *     still reaches the filing below.
     *   - THE CALL'S OWN FILINGS: the intake files as soon as it has a purpose
     *     (ungated, operator 2026-09-16) and a refused transfer files on the
     *     spot, so a caller who asks for a person and hangs up leaves a ticket
     *     that says little more than that. On a hang-up the ticketing app is
     *     asked to withdraw them; it closes and archives only the ones that
     *     name no patient and nobody has touched, judged from its own rows. A
     *     request taken in full from a caller who then hung up on a follow-up
     *     question names its patient and stays.
     *
     * A transfer is NOT withdrawn here: at this moment the queue is still
     * ringing, and if it never answers the caller hears "I have your request
     * recorded". The dial result decides — see `onBlindDialSettled`.
     */
    if (ctx.outcome === 'caller_hangup' || ctx.outcome === 'transferred') {
      // EVERY hang-up asks, not only one this side believes filed. A filing
      // whose response timed out or dropped can still have committed on the
      // app, and the director never learns of it — so the empty ticket this
      // exists to remove would survive on exactly that call (Codex P2, #353).
      // The app decides from its own rows and answers a call with no ticket
      // with nothing to do, so asking costs one request per hang-up.
      if (ctx.outcome === 'caller_hangup') {
        // A filing still in flight is waited for, bounded, so its ticket
        // exists when the app is asked; one that outlasts the bound asks
        // again itself when it lands (see trackPcpFiling).
        markHangUpWithdrawal(callId, 'awaiting');
        await settleWithin(inFlight, PCP_INFLIGHT_FILING_WAIT_MS);
        /**
         * A CALLER TOLD THEIR REQUEST IS RECORDED KEEPS IT. Operator,
         * 2026-10-19: "yes, build the readback exemption for the hang-up
         * withdrawal." Four of the withdrawal's first six were callers who had
         * heard a ticket number or "I've taken this down" — see
         * toldItWasRecorded.ts. Read AFTER the wait, so a filing that landed
         * in it has its number on the list. Decided for the call, because the
         * app withdraws for the call; a filing that lands later still asks
         * again, since nobody can have told a caller who had already gone.
         */
        const filedNumbers = (state.ticketsFiled ?? [])
          .map((f) => f.ticketNumber)
          .filter((t): t is string => Boolean(t));
        if (toldTheCallerItWasRecorded(ctx.transcript ?? '', filedNumbers)) {
          // Left at 'awaiting': only 'sent' makes a late filing ask again.
          console.info(`[PCP] SWEEP: ${callId} hung up after being told the request is recorded — its ticket stands`);
          return;
        }
        markHangUpWithdrawal(callId, 'sent');
        await submitPcpWithdrawalMarkingHeld(callId, 'caller_hung_up');
      }
      console.info(`[PCP] SWEEP: ${callId} ended ${ctx.outcome} — nothing filed after the caller left, by ruling`);
      return;
    }
    if (state.dispositionRecorded) return; // something durable already exists
    /**
     * A CONNECTED TRANSFER IS NOT AN UNFILED CALL.
     *
     * `dispositionRecorded` alone is not enough. handoff_to_pcp files its
     * durable ticket BEFORE it dials and updates the same ticket after, so a
     * call that connected can reach teardown while that second write is still
     * in flight — and this would file "CALLER HUNG UP BEFORE THE REQUEST WAS
     * COMPLETE" for someone sitting on the line with a staffer.
     *
     * That is the same error azul's sweep made in the other direction on
     * 2026-07-28: 9 of 12 spurious tickets were callbacks for patients who had
     * already been helped. Caught in review here rather than in the queue.
     */
    if (state.handoffStatus === 'CONNECTED') {
      console.info(`[PCP] SWEEP: ${callId} connected to a person — nothing to file`);
      return;
    }
    /**
     * NOR IS A CALLER WHO CHOSE THE QUEUE, and this one needs its own exit.
     *
     * Operator ruling, 2026-09-13: no ticket for anyone who chooses to be
     * transferred, and if they drop off their record is lost — their choice.
     * Neither exit above reaches them. There is no disposition, because not
     * filing IS the ruling; and `handoffStatus` is `DIALING`, not `CONNECTED`,
     * because on a blind transfer nothing ever observes a human answering.
     *
     * So without this the safety net would break the promise the rule makes,
     * a second or two after the rule kept it — and it would break it with the
     * worst possible wording, telling a staffer the caller hung up before
     * finishing when in fact they are in the queue where they asked to be.
     *
     * `handoff_to_pcp` withdraws the flag if the dial fails, so a caller whose
     * transfer never happened still falls through to the filing below.
     */
    if (state.callerChoseTheQueue) {
      console.info(`[PCP] SWEEP: ${callId} chose the live queue over a ticket — nothing to file, by design`);
      return;
    }

    const toldUsSomething = Boolean(
      state.callPurpose &&
        (state.callerName || state.patientFirstName || state.patientLastName || state.statedRelationship),
    );
    /**
     * AN ASK FOR A PERSON, AND NOTHING ELSE, IS NOT FILED (v204).
     *
     * Operator, 2026-11-11: "tickets that are incomplete should not be filed."
     * From 2026-09-15 (v18) to v204 this floor admitted a caller whose only
     * request was for a person ("CALLER ASKED TO SPEAK TO A PERSON AND WAS NOT
     * CONNECTED … They gave no further detail"), because on 2026-09-14 17 such
     * callers had been told their request was taken down and had no ticket.
     * Both halves of that are gone: the refused transfer no longer says it took
     * anything down when nothing was stated (`handoff_not_eligible_no_request`),
     * and the ruling now says a ticket that says only "they wanted a person"
     * is not filed. A staffer cannot work it; they ring the caller to find out
     * what it was about.
     *
     * And when the agent asked the caller what they need (the v204 ask) and
     * nothing was filed after it, they did not say: nothing files here either,
     * whatever identity was recorded.
     */
    /**
     * UNLESS THEY ANSWERED IT AND THE CALL ENDED BEFORE IT WAS FILED (v205).
     * Wayne, 2026-11-11: a caller who answers the ask and then hears nothing
     * (the agent stalls, the watchdog or the silence ladder ends the call)
     * lost the request, because this exit read the ask and not the answer.
     * The answer is read from the call's timed turns, in the window the ask
     * opened (`answerToTheAsk.ts`), and only on an ending WE caused: a caller
     * who hung up or went to the queue never reaches this line (above). An
     * answer that only asks for a person again, or only gives who they are,
     * is still not a request, and nothing files.
     */
    let answerToTheAsk: string[] = [];
    if (state.requestNotStatedAskedAt !== undefined) {
      answerToTheAsk = answerToTheNoRequestAsk(ctx.turns, state.requestNotStatedAskedAt, [
        state.callerName,
        state.callerOrganization,
        state.callerRole,
        state.patientFirstName,
        state.patientLastName,
      ]);
      if (answerToTheAsk.length === 0) {
        console.info(`[PCP] SWEEP: ${callId} — the caller asked only for a person and said nothing more when asked; no ticket, by the operator's rule`);
        return;
      }
      console.warn(`[PCP] SWEEP: ${callId} — the caller answered the ask and the call ended (${ctx.outcome ?? 'unknown'}) before it was filed; filing their answer for a person to route`);
    }
    /**
     * A CALL NOBODY CLASSIFIED IS STILL A CALL SOMEBODY MADE.
     *
     * Operator, 2026-09-15, answering all three of his own questions in one
     * go: *"are we capturing the transcripts for these calls? … if we're
     * capturing the transcripts then why are we not reading the transcripts
     * for the call purpose … actually now that I think about it, why don't we
     * just leave it in the PCP queue and let the PCP agents route it manually
     * to where it needs to go — rather safe than sorry rather than dump it
     * into medical records and create a case unnecessarily."*
     *
     * READ THE TRANSCRIPT, DO NOT CLASSIFY FROM IT. That third sentence
     * supersedes the second and it is the whole design: the transcript goes
     * ON the ticket so a human can route it, and the SLUG is
     * `unclassified_call`, which lands in PCP Support (department 18) where a
     * person already looks. Machine-guessing a department here would be the
     * `'surgery center'` mistake of 2026-09-08 with worse consequences — an
     * `mr_cases` row opened on a guess starts a statutory clock on a request
     * nobody has read.
     *
     * MEASURED 2026-09-15, PCP's first 2h23m on the current build: 32 real
     * conversations that did not transfer, 18 with no ticket of ANY
     * provenance. Every existing exit above turns them away, and the gate
     * below is why: `toldUsSomething` demands a purpose AND an identity
     * field, and the model never recorded a purpose at all.
     *
     * THE ADMISSION IS `saidMoreThanTheirOwnIdentity`, NOT A NEW PREDICATE.
     * `requestSweep.ts` is the queue lanes' teardown filer and CLAUDE.md
     * lists it under "do NOT rebuild these"; that function is deliberately
     * the narrowest possible version — it suppresses a call only when every
     * caller line is exhausted by their own name and a spoken date — and its
     * own docstring already says it "does NOT try to decide what a request
     * is … meaning is the model's job and not a regex's". That is the
     * operator's conclusion, already written down, so it is reused rather
     * than reasoned about again.
     *
     * THE NARROWNESS IS STILL THE POINT. A caller who said nothing beyond
     * "yes" and their date of birth files nothing, exactly as before — which
     * is what keeps this from recreating azul's 2026-07-28 sweep, where 9 of
     * 12 spurious tickets were callbacks for patients already helped.
     */
    const transcript = metadata?.getTranscript?.() ?? '';
    /**
     * EVERY NAME WE HOLD, WHICH ON THIS ARM IS USUALLY NONE — and that is a
     * real weakening of the guard, stated rather than hidden.
     *
     * `saidMoreThanTheirOwnIdentity` subtracts the caller's own name from
     * their lines, so a call that was only an identity interview files
     * nothing. It can only subtract a name we CAPTURED, and a call the model
     * never classified is usually one where it never recorded a name either
     * — so "This is <name>." and a hang-up WILL file on this arm, where on
     * the others it would not.
     *
     * ACCEPTED, and the direction is deliberate. That predicate's own
     * docstring already chose it: *"the failure mode it accepts is filing the
     * occasional identity-only ticket, which is the right direction to err on
     * a path whose whole purpose is not losing requests."* A department-18
     * ticket a staffer discards costs ten seconds; a lost request costs a
     * caller. And the alternative is a name DETECTOR, which is standing
     * instruction 3 in as many words — *"why are you trying to determine what
     * a first name is? You'll never ever get it to work like that."*
     *
     * `callerName` is passed beside the patient's because on the PCP line the
     * two are often the same person and the model may have recorded one
     * without the other.
     */
    const spokeBeyondTheirOwnIdentity = saidMoreThanTheirOwnIdentity(transcript, {
      firstName: state.patientFirstName ?? state.callerName,
      lastName: state.patientLastName,
    });
    const unclassified = !state.callPurpose && spokeBeyondTheirOwnIdentity;
    const answeredTheAsk = answerToTheAsk.length > 0;
    if (!toldUsSomething && !unclassified && !answeredTheAsk) {
      console.info(`[PCP] SWEEP: ${callId} ended with nothing to file (no purpose or no identity) — no ticket`);
      return;
    }
    if (!metadata) {
      console.warn(`[PCP] SWEEP: ${callId} has intake but no metadata — cannot build a payload`);
      return;
    }

    const { missing } = ticketState(callId);
    const readiness = ticketReadiness(state, MAX_BLOCKS);
    const gaps = annotationFor([...readiness.blocking, ...readiness.annotate]);
    /**
     * Two different calls reach this point and a staffer must be able to tell
     * them apart from the ticket alone: one drifted off mid-intake, the other
     * was never classified. (A third, the caller who asked only for a person,
     * no longer files at all — v204, above.)
     */
    const headline = answeredTheAsk
      ? 'THE CALLER SAID WHAT THEY NEED, BUT THE CALL ENDED BEFORE IT WAS FILED. They first asked for a person; asked what it was about, they said what is below. Nothing here has been routed to a department — please read it and send it where it belongs.'
      : unclassified
      ? 'THIS CALL WAS NOT CLASSIFIED AND NEEDS ROUTING BY HAND. The caller spoke but the agent never established what the call was about, so nothing here has been routed to a department — please read what they said below and send it where it belongs.'
      : 'CALLER HUNG UP BEFORE THE REQUEST WAS COMPLETE. Filed from what was gathered on the call so it is not lost.';
    /**
     * THE CALLER'S OWN WORDS ARE THE ROUTING INSTRUCTION on this arm, so they
     * go in the narrative rather than only in the `transcript` field: the
     * headline says a person has to route this, and a person cannot route it
     * from a line that says we do not know what they wanted. Agent lines are
     * stripped — a staffer needs what the CALLER said, not our questions back
     * at them.
     */
    /**
     * NOT TRIMMED HERE. `annotateGaps` clamps the finished narrative to
     * `NARRATIVE_MAX_CHARS` on its way into the payload — the first attempt at
     * this budgeted the excerpt at THIS call site and still filed nothing,
     * because the annotation is appended afterwards and the call site cannot
     * see the string that is actually validated.
     */
    const theirWords = answeredTheAsk
      ? `What the caller said when asked what they need:\n${answerToTheAsk.map((l) => `  - ${l}`).join('\n')}`
      : unclassified
      ? `What the caller said:\n${callerLines(transcript).map((l) => `  - ${l}`).join('\n')}`
      : '';
    /** An answer we read is routed by a person, as an unclassified call is. */
    const routeByHand = unclassified || answeredTheAsk;
    const narrative = [
      headline,
      theirWords,
      gaps,
      'Please call back to complete this request.',
    ]
      .filter(Boolean)
      .join('\n\n');

    console.warn(
      `[PCP] SWEEP: ${callId} ended with no disposition — filing what we have` +
        (routeByHand ? ' as unclassified_call, for a person to route' : ''),
    );
    /**
     * `unclassified_call` is the ticketing app's slug for exactly this, added
     * in its #270. It resolves to `General / Other` -> `Other - See
     * Description` in department 18 — the same pair `patient_caller` already
     * proves live — and is CREATE_TASK only, because a call we could not
     * classify is certainly not one we can establish asked for a person.
     */
    const sweptState = routeByHand
      ? { ...state, callPurpose: 'unclassified_call' as const }
      : state;
    const response = await submitPcpTicketDurable(
      buildPayload(metadata, sweptState, 'CREATE_TASK', narrative, 'high', undefined, routeByHand ? 'call_not_classified' : 'caller_hung_up_before_completion', missing),
    );
    if (response.success) {
      pcpDirector.recordDisposition(callId, 'CREATE_TASK');
      console.info(
        response.filed_pending
          ? `[PCP] SWEEP: the filing for the incomplete call is held in the outbox (${callId})`
          : `[PCP] SWEEP: filed ${response.ticketNumber} for the incomplete call`,
      );
    } else {
      console.error(`[PCP] SWEEP: could not file for ${callId}: ${response.error ?? 'unknown'}`);
    }
  } catch (e) {
    console.error('[PCP] SWEEP failed (call already ended):', e);
  } finally {
    pcpDirector.clear(callId);
    endedPcpCalls.delete(callId);
  }
}
