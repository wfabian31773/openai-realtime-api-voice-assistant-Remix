/**
 * WHAT `record_pcp_intake` HANDS THE MODEL WHEN THE INTAKE HAS NOTHING LEFT
 * TO ASK.
 *
 * The tool returned the director's decision as it stood. Two things in that
 * reply sent the model the wrong way, and both are measured:
 *
 * 1. `intakeMissing` WENT TO THE MODEL. v155 (#409, live 2026-10-30) added it
 *    to the decision so the ticket's "[Intake incomplete ...]" note reads the
 *    director's own list, and the tool returned the whole decision, so the
 *    model got it too. On a professional call that list still names the
 *    caller's title and email, which `ENRICHMENT_AFTER_FILING` holds back
 *    until a request is filed (v37). The model read "missing: callerRole,
 *    callerEmail" and asked both, before anything was filed.
 *
 * 2. NOTHING SAID WHAT TO DO NEXT. When `nextQuestion` is empty and no
 *    disposition is recorded, the reply was a disposition slug and four
 *    booleans. On an AUTOMATE purpose (the agent is meant to answer from an
 *    approved lookup) a caller who wanted something no lookup answers left
 *    the model with no step at all. Since v136 (live 2026-10-29) the model
 *    cannot pick `unclassified_call`, and it labels those calls
 *    `service_inquiry`, an AUTOMATE purpose, so this dead end went from rare
 *    to daily.
 *
 * Measured, PCP calls of 30 s or more that reached the end of the intake
 * (`nextField` null), never called create_pcp_task, the records tool,
 * handoff_to_pcp or record_automated_resolution, were not transferred and
 * left no ticket:
 *
 *   2026-10-20..28 (7 days, before v136)   20 calls, 1 asked title or email
 *   2026-10-29 (v136, before v155)          8 calls, 0 asked
 *   2026-10-30, 11-02, 11-03 (both live)   32 calls, 25 asked title or email
 *
 * So the fix is two lines of behaviour:
 *   - the ticket-only list stays on this side (`ticketState()` reads it from
 *     `next()` directly and is unchanged), and
 *   - when the intake is done and nothing is on record, the reply names the
 *     next step: connect a caller who asked for a person, answer from the
 *     purpose's approved lookup, or file. All three are paths the prompt and
 *     the policy table already allow; nothing here grants a transfer or a
 *     disposition the director does not already permit.
 *
 * Model-facing only. `guidance` is the channel the prompt tells the model to
 * follow and never read out.
 */
import { getPcpCallPurpose } from './policy';
import { ABOUT_A_PATIENT_STEP, ABOUT_A_PATIENT_STEP_NO_TRANSFER, NO_TRANSFER_ASK_LINE } from './refusals';
import type { PcpConversationState, PcpDirectorDecision } from './director';
import { aboutAPatientUnread } from './whoIsTheRequestAbout';

/** A short code for the timeline: which next step the reply named. No caller data. */
export type PcpIntakeNextStep = 'connect_answer_or_file' | 'file';

/**
 * v346 — AN OFFICE THAT NAMED ONLY A TOPIC IS ASKED WHAT IT NEEDS, ONCE.
 *
 * The patient branch below has said "If you do not yet know what they need,
 * ask that first" since #427. The professional branch never did: the intake
 * asks "What are you calling about today?", the caller answers with a topic
 * ("pre-op", "surgery", "a status", "billing", "a biopsy"), the model records
 * a purpose, the director asks the patient and then says "nothing more to
 * ask", and the model files the topic. The department reading the ticket
 * cannot tell what to do.
 *
 * MEASURED, Fleet Daybook of Fri 2026-12-18: 8 PCP-line professional tickets
 * whose request was never asked or probed reached this exact reply (the
 * "nothing more to ask" professional branch) and then filed: PCP-99931,
 * PCP-100087, PCP-100091, PCP-100135, PCP-100160, PCP-99856, PCP-99862,
 * PCP-99898 (pinned in anOfficeIsAskedWhatItNeeds.test.ts). The 9th in that
 * bucket, VA-99827, was a patient, whose branch already asks.
 *
 * What the request is stays the model's call (extraction is the LLM's job);
 * this only names the question at the one place the model decides to file.
 * Nothing is refused or gated: a model that files anyway files as on main.
 */
export const WHAT_THEY_NEED_STEP =
  'If all they have said is a topic (for example "pre-op", "surgery", "a status", "billing" or "a biopsy") and not what they need us to do, ' +
  'ask once what they need, for example "And what do you need from us on that?", and put their answer in the narrative. Never ask it twice.';

/** The filing line the prompt already scripts for create_pcp_task. */
export const FILING_LINE = 'Let me get this logged for you — one moment.';

/** The prompt's own line for a caller who cannot be put through. */
export const NO_TRANSFER_LINE =
  "I'm not able to put you through from this line, but I'll take this down and the right team will call you back.";

const LOOKUP_FOR_SOURCE: Record<string, string> = {
  knowledge_base: 'get_public_practice_information',
  scheduling: 'lookup_patient_appointments',
};

/**
 * The next step when the intake has nothing more to ask, or undefined when it
 * still has a question, a request is already on record, or the director has
 * already granted a transfer (the prompt's own transfer rules take that).
 */
export function nextStepWhenIntakeIsDone(
  decision: PcpDirectorDecision,
  state: PcpConversationState,
): { nextStep: PcpIntakeNextStep; guidance: string } | undefined {
  if (decision.nextQuestion) return undefined;
  if (state.dispositionRecorded) return undefined;
  if (!state.callPurpose) return undefined;
  if (decision.handoffEligible) return undefined;

  const isPatient = state.callPurpose === 'patient_caller' || Boolean(state.callerIsThePatient);
  if (isPatient) {
    return {
      nextStep: 'file',
      // The prompt asks a patient for what they need before filing, and its
      // callback rules (a number seeded from caller ID is not asked for unless
      // the caller offers another) stand as written; this names the step only.
      guidance:
        'The intake has nothing more to ask. If you do not yet know what they need, ask that first. ' +
        `Then say "${FILING_LINE}" and call create_pcp_task.`,
    };
  }

  const purpose = getPcpCallPurpose(state.callPurpose);
  const lookup = purpose.authoritativeSource ? LOOKUP_FOR_SOURCE[purpose.authoritativeSource] : undefined;
  const mayAnswer = Boolean(
    lookup && purpose.allowedDispositions.includes('AUTOMATE') && decision.authoritativeToolAllowed,
  );

  /**
   * Only when the director would grant an ask. During the lunch closure, or
   * after a failed transfer, `handoff_to_pcp` cannot dial and files its own
   * fallback ticket straight to PCP Support, skipping `create_pcp_task`'s
   * routing (a scheduling request would miss the HVA Hub). Codex P2 on #427.
   */
  const personStep = decision.transferOnAsk === true
    ? 'If the caller asked to speak to a person, call handoff_to_pcp now, with their words in the narrative.'
    : // v215: the promise only once there is something to file. A caller
      // who asked only for a person has stated no request, and v204 files
      // nothing for them, so "I'll take this down" would be false.
      'No one can be put through right now, so do not call handoff_to_pcp. ' +
      `If the caller asked to speak to a person and has said what they need, say "${NO_TRANSFER_LINE}" and call create_pcp_task with callerStatedARequest: true. ` +
      `If they have asked only for a person, say "${NO_TRANSFER_ASK_LINE}" and wait for their answer: nothing is filed until they say what they need, so do not say it was taken down.`;

  const steps = [
    personStep,
    // v346: a topic is not a request (see WHAT_THEY_NEED_STEP).
    WHAT_THEY_NEED_STEP,
    mayAnswer
      ? `If what they want is something ${lookup} answers, call it (follow its description), tell them the answer, then call record_automated_resolution.`
      : undefined,
    `Otherwise say "${FILING_LINE}" and call create_pcp_task.`,
  ].filter(Boolean);

  const unread = aboutAPatientUnread(state);
  // A caller who asked for a person, with a transfer open, skips the read (review of #575).
  const aboutAPatientStep = decision.transferOnAsk === true ? ABOUT_A_PATIENT_STEP : ABOUT_A_PATIENT_STEP_NO_TRANSFER;
  return {
    nextStep: 'connect_answer_or_file',
    guidance:
      // v310: an office's request is read for "about one patient?" before it
      // files (whoIsTheRequestAbout.ts); a true read hands back the patient's
      // name, so "nothing more to ask" is not said while the read is missing.
      (unread
        ? 'The intake needs one more thing from you before this request is handled. '
        : 'The intake has nothing more to ask before this request is handled. ') +
      'Do not ask for their title, role or email address now: create_pcp_task hands you those questions after the request is filed. ' +
      (unread
        ? `${aboutAPatientStep} When no question is waiting for an answer, do one of these. ${steps.join(' ')}`
        : `Do one of these on this turn. ${steps.join(' ')}`),
  };
}

/**
 * The reply `record_pcp_intake` returns: the decision without the ticket-only
 * `intakeMissing` list, plus the next step when the intake is done.
 */
export function intakeReplyForTheModel(
  decision: PcpDirectorDecision,
  state: PcpConversationState,
): Omit<PcpDirectorDecision, 'intakeMissing'> & { nextStep?: PcpIntakeNextStep; guidance?: string } {
  const { intakeMissing: _forTheTicketOnly, ...reply } = decision;
  const next = nextStepWhenIntakeIsDone(decision, state);
  return next ? { ...reply, ...next } : reply;
}
