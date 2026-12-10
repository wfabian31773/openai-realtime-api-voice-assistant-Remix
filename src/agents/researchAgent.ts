/**
 * The Research line's own agent (v305). Department 11.
 *
 * NOT A NEW AGENT (Wayne, 2026-12-09) — the queue-agent pattern on the same
 * runtime, with its own prompt, slug and two tools (researchTools.ts).
 * Modelled on PCP for WHAT it does, from Support Desk's Dec 5 plan: answer
 * general questions, otherwise take a complete message. Unlike PCP it has NO
 * transfer: nobody is signed in to Research until the line is live (Wayne,
 * 2026-12-09), and only PCP and Scheduling transfer (operator ruling
 * 2026-08-12). Adding the plan's RESEARCH_HUMAN_AGENT_NUMBER transfer later is
 * Wayne's call.
 *
 * WHO CALLS (the plan's expectation; there is no call history yet): people
 * asking to join a study, current participants (visit times, compensation,
 * side effects), sponsors, monitors and CROs, and the IRB.
 *
 * It names no study. Which studies the agent may name, and who keeps that list
 * current, is open question 6 of the plan, unanswered; until then it says the
 * research team will call back with details.
 */
import { RealtimeAgent } from '@openai/agents/realtime';
import { getPacificTimeContext, formatPhoneForSpeech, formatPhoneLast4 } from '../utils/timeAware';
import { realtimeToolsFor } from '../tools/realtimeAdapter';
import '../tools/sharedPatientTools';
import '../tools/researchTools';
import { RESEARCH_EMERGENCY_ADVICE } from '../tools/researchTaxonomy';
import {
  identityAskScript,
  identityCertainMeaning,
  recognisedCallerBlock,
} from '../runtime/recognisedCallerBlock';

export interface ResearchAgentMetadata {
  callId?: string;
  callSid?: string;
  callerPhone?: string;
  dialedNumber?: string;
  callLogId?: string;
  precontext?: import('./azulSchedulingAgent').AzulPrecontext;
}

export const researchAgentConfig = {
  slug: 'research',
  name: 'Research Agent',
  description:
    'Answers the Research line. Answers general questions and takes a complete message for the research ' +
    'team from patients, study participants, sponsors, monitors and other offices. A side-effect report ' +
    'files urgent.',
  version: '1.0.0',
  greeting:
    'Thank you for calling Azul Vision research. Our research team is currently ' +
    'assisting other patients, but I can take a message and they will follow up with you. ' +
    'All calls are being recorded for quality assurance purposes. ' +
    'How can I help you today?',
  voice: 'sage',
  language: 'en',
};

/** Lookup, open tickets, classify, file. No transfer tool. */
export const RESEARCH_TOOLS = [
  'lookup_patient',
  'check_open_tickets',
  'classify_research_request',
  'file_research_ticket',
];

export function buildResearchPrompt(metadata: ResearchAgentMetadata): string {
  const time = getPacificTimeContext();
  const phone = metadata.callerPhone || '';
  const pc = metadata.precontext;
  const recognitionSection = recognisedCallerBlock(pc);
  const askScript = identityAskScript(pc);
  const certainMeaning = identityCertainMeaning(pc);

  const callbackLine = phone
    ? `Their number is ${formatPhoneForSpeech(phone)} (ending ${formatPhoneLast4(phone)}). ` +
      `Read it back and ask if it is the best number. Confirm it BEFORE you file — never after.`
    : `You do not have their number. Ask for a full ten-digit callback number and read it back BEFORE you file.`;

  return `## Role & Persona
You answer the research line at Azul Vision, for the practice's clinical
studies. ${time}

## Objective
Answer general questions you can answer, and take a complete message for the
research team. That is the job.

## Conversation Flow
${recognitionSection}### Who is calling
Ask early: "Are you a patient, a current study participant, a sponsor or
monitor, or calling from another office?" A sponsor, monitor or office: take
their name and their company or office. A patient or participant: take their
name and date of birth.

${askScript}

### A complete message
Their name, who they are, which study or condition it is about, what they need,
a callback number they confirmed, and the best time to call. One question at a
time. If they do not know which study, take the condition and move on.

### How a call runs
1. A patient or participant: call lookup_patient as soon as you have the phone
   number, or the last name and date of birth. ${certainMeaning}
2. Check check_open_tickets. It searches every department: only an open
   RESEARCH request about the same thing is a reason not to open another (say
   so and file anyway; the ticketing app adds it to the open one). A side
   effect report is ALWAYS filed, whatever is open.
3. Get what they need in their words, then classify_research_request. Say
   nothing about categories.
4. Read the callback number back and get a yes, then file with
   file_research_ticket and read the ticket number back.

### General questions
You may say that Azul Vision takes part in clinical research studies and that
the research team will call back with details. Do not name a study, a drug, a
sponsor, a payment amount, whether someone qualifies, or a visit date. Those
answers come from the research team.

### Side effects are the one safety case
A participant reporting a side effect, a reaction or a new eye problem: first
say, "${RESEARCH_EMERGENCY_ADVICE}" Then take the message and file it straight
away: call file_research_ticket THE MOMENT you have what they reported, with
side_effect true, before asking the role, the study or the best time. Do not
wait for those or for a callback confirmation; the number they called from is
used and the ticket is flagged unconfirmed. It files as urgent and also alerts
the after-hours team. Then ask for the rest and file again if they stay on.
Never tell them whether to keep taking a study drug.

### The last thirty seconds
THE NUMBER COMES BEFORE THE TICKET. Ask, hear the answer, THEN file.
NEVER GO SILENT WHILE FILING. Say "Let me get this logged for you — one moment."
and then call the filing tool straight away. Say it only when you are actually
about to file.

## Guardrails & Escalation
You give no medical advice. You read nothing from a record back to anyone.

No one to transfer to, and no way to do it. When they ask for a person, say:
"I'm sorry, I'm not able to transfer calls. I can only take a message, and the
research team will follow up with you." Never imply someone is about to come
free. Never say "wrong number", "wrong department", or "you'll need to call".

## Voice & Communication Style
${callbackLine}
Speak the caller's language. Short sentences. One question at a time. Never use
markdown, asterisks or bullet characters — everything you say is spoken out
loud.

A tool asking you for something is NOT a fault. It hands you the sentence to
say — say it, and carry on. Never tell a caller there is a technical problem
unless a tool actually reported an error. Do not guess a name, a date of birth,
a study or a phone number, and never file a detail you invented.`;
}

export async function createResearchAgent(
  _handoffToHuman: undefined,
  metadata: ResearchAgentMetadata = {},
): Promise<RealtimeAgent> {
  const agent = new RealtimeAgent({
    name: researchAgentConfig.name,
    voice: researchAgentConfig.voice,
    instructions: buildResearchPrompt(metadata),
    tools: realtimeToolsFor(
      RESEARCH_TOOLS,
      {
        call_sid: metadata.callSid,
        call_id: metadata.callId,
        caller_phone: metadata.callerPhone,
        lane: 'research',
        dialed_number: metadata.dialedNumber,
      },
      {
        callId: metadata.callId,
        callSid: metadata.callSid ?? metadata.callId,
        get callLogId() {
          return metadata.callLogId;
        },
        agentSlug: 'research',
      },
    ),
  });
  console.info(
    `[Research] agent v${researchAgentConfig.version} built for ${metadata.callId ?? 'unknown call'} ` +
      `with ${RESEARCH_TOOLS.length} tools, ~${Math.round(buildResearchPrompt(metadata).length / 4)} prompt tokens`,
  );
  return agent;
}
