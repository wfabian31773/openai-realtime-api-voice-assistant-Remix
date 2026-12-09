/**
 * AN URGENT SYMPTOM ON A LINE THAT CANNOT TRANSFER (ai-bridge #124, VA-94247).
 *
 * Two days after an injection a caller said their eyes were too irritated to
 * open; the surgery line filed a routine ticket that sat about two hours.
 * Surgery, optical, tech, records and the PCP patient path have no transfer
 * tool, so the only lever is where the ticket goes: an urgent hit files to
 * After Hours as URGENT_NON_TRANSFER_FILING (Wayne 2026-12-06), and adds no
 * spoken text of its own.
 *
 * NO VOCABULARY HERE. What is urgent is the signed-off list
 * (src/config/urgentSymptomList.ts); what is a vision decrease, and what
 * subject makes "cannot see" a glasses question, is the after-hours gate's.
 *
 * Read on the CALLER's own words: both pipelines feed symptomCorroboration's
 * ledger on every caller turn of every lane (voiceAgentRoutes
 * recordCallerSpeech, mediaStreamBridge noteCallerTranscript). Only when it
 * holds nothing for the call (a test, a sentinel sid) are the texts the tool
 * was handed read instead.
 */

import {
  URGENT_CATEGORIES,
  URGENT_CATEGORY_REGEXES,
  URGENT_NON_TRANSFER_FILING,
  VISION_WORSENING,
  matchUrgentCategories,
  visionTiming,
  type UrgentCategoryId,
} from '../config/urgentSymptomList';
import {
  ACUTE_VISION_CHANGE,
  BLOOD,
  MEDICATION_CONTEXT,
  PAIN,
  SEVERITY,
  NON_SCHEDULING_SUBJECTS,
  VISION_DECREASE_EVENTS,
  mentionsProcedure,
} from './afterHoursEscalationGate';
import { callerUtterances } from './symptomCorroboration';
import { affirmedMatch, withoutDeniedSymptoms } from './symptomDenial';
import { gateRefusalsSoFar, noteGateRefusal } from '../tools/gateAttempts';
import { missing, type MissingFields } from '../tools/registry';

export type UrgentSymptomStatus = 'urgent' | 'clarify' | 'none';

/** Which one question a 'clarify' asks: sudden or gradual, how bad, or what came with the blood. */
export type UrgentAsk = 'onset' | 'severity' | 'blood';

export interface UrgentSymptomAssessment {
  status: UrgentSymptomStatus;
  categories: UrgentCategoryId[];
  /** Set on 'clarify' only. */
  ask?: UrgentAsk;
}

const norm = (s: string) => ` ${s.replace(/[’‘]/g, "'").toLowerCase().replace(/\s+/g, ' ')} `;

/**
 * The gate's v287 rule, applied to the list's "burn*": a symptom tied to a
 * medication is a side-effect question. "The new drops are burning" (VA-84492,
 * corpus: correctly medium) is not a chemical burn; a splash, a chemical, an
 * injury or a foreign body beside it still counts. When a phrase counts is
 * logic outside the list (its header); the list itself is unchanged.
 */
const SIDE_EFFECT_PHRASE = 'burn*';
function sideEffectBurn(categoryId: UrgentCategoryId, text: string): boolean {
  if (categoryId !== 'chemical_splash_or_eye_injury' || !MEDICATION_CONTEXT.test(text)) return false;
  const at = URGENT_CATEGORIES.findIndex((c) => c.id === categoryId);
  const affirmed = withoutDeniedSymptoms(text);
  const burn = URGENT_CATEGORY_REGEXES[at].regexes[URGENT_CATEGORIES[at].phrases.indexOf(SIDE_EFFECT_PHRASE)];
  // Review E #6: the burning must be tied to the medication in the same
  // clause ("burning when I put in the drops"). "I burned my eye on a curling
  // iron, can you prescribe drops" is an injury beside a separate ask.
  const attributed = affirmed.split(/[.;!?,]/).some((c) => burn.test(` ${c} `) && MEDICATION_CONTEXT.test(c));
  return attributed && !URGENT_CATEGORY_REGEXES[at].regexes.some(
    (re, i) => URGENT_CATEGORIES[at].phrases[i] !== SIDE_EFFECT_PHRASE && re.test(affirmed),
  );
}

/**
 * PAIN AND BLOOD THE LIST DOES NOT NAME WORD FOR WORD (Dec 8 2026 run,
 * VA-94954 and VA-94826). The list carries "severe eye pain" and "worsening
 * pain after surgery"; callers say "my eye hurts" and "a terrible reaction
 * from a surgery". The after-hours gate rings pain after a procedure and
 * asks one question for plain pain and for blood (its symptom_not_severe and
 * blood_only funnels); the lines that cannot transfer filed both routine.
 * Same vocabulary as the gate (PAIN, BLOOD, SEVERITY), read on the caller's
 * own words, and only about an EYE: "my new glasses hurt my nose" is not.
 */
const EYE_WORD = /(?<![a-z])(?:eye|eyes|eyelid|eyelids|eyeball|ojo|ojos|p[aá]rpados?)(?![a-z])/;
/** Severity the caller already played down: nothing to ask. */
const MILD = /(?<![a-z])(?:mild|mildly|a little|a bit|slight|slightly|minor|moderate|not (?:that |too |very |really )?(?:bad|severe)|leve|poco)(?![a-z])/;
/** A bare answer to "mild, moderate or severe?": the severity word and filler only. */
const SEVERITY_ANSWER =
  /^\s*(?:(?:yes|yeah|it'?s|it is|is|es|s[ií]|very|really|pretty|so|super|muy|extremely|um|uh|i'?d say|i would say|i guess)\s+)*(?:severe|severo|severa|terrible|unbearable|excruciating|intense|extreme|insoportable|fuerte)(?:\s+(?:pain|dolor))?\s*$/;
/** Severity words callers use that the gate's SEVERITY does not carry. */
const CALLER_SEVERE = /(?<![a-z])(?:horrible|horribly|awful|tremendous|tremendously)(?![a-z])/;
/** Blood that is a lab test or a blood-derived drop, not blood at the eye. */
const BLOOD_NOT_AT_EYE = /(?<![a-z])(?:blood tests?|blood work|serum|laborator\w*|an[aá]lisis|(?:pa'|para) la sangre)(?![a-z])/;
const sentences = (text: string) => text.split(/[.;!?]/).map((c) => ` ${c.trim()} `);

/** Pain in a sentence that names an eye, or right after one that does. */
function eyePainSentences(affirmed: string): string[] {
  const all = sentences(affirmed);
  return all.filter((c, i) => PAIN.test(c) && (EYE_WORD.test(c) || (i > 0 && EYE_WORD.test(all[i - 1]))));
}

function eyeBlood(affirmed: string): boolean {
  const all = sentences(affirmed);
  return all.some(
    (c, i) => BLOOD.test(c) && !BLOOD_NOT_AT_EYE.test(c) && (EYE_WORD.test(c) || (i > 0 && EYE_WORD.test(all[i - 1]))),
  );
}

/**
 * 'urgent': a listed category, or a vision decrease told as sudden.
 * 'clarify': a vision decrease with no sudden and no gradual marker, nothing
 * else listed. 'none': everything else — redness alone, over-time worsening,
 * denials, plain blur (operator 2026-12-01), "cannot see" about glasses or an
 * order (the 08-11 07:47 case), emergency words about scheduling.
 */
export function assessUrgentSymptom(input: {
  callSid?: string;
  callId?: string;
  texts: readonly string[];
}): UrgentSymptomAssessment {
  // The SIP core keys the ledger by the OpenAI call id (voiceAgentRoutes
  // recordCallerSpeech), the runtime by the Twilio SID; the tools hold the SID.
  const bySid = callerUtterances(input.callSid);
  const heard = bySid.length > 0 ? bySid : callerUtterances(input.callId);
  // Utterances joined as sentences so visionTiming's clause reading holds.
  const text = norm((heard.length > 0 ? heard : input.texts).filter(Boolean).join('. '));
  const timing = visionTiming(text);
  const listed = matchUrgentCategories(text, { procedureContext: mentionsProcedure(text) }).filter(
    (m) => !(timing === 'gradual' && m.categoryId === 'sudden_vision_loss_or_drop') && !sideEffectBurn(m.categoryId, text),
  );
  if (listed.length > 0) return { status: 'urgent', categories: listed.map((m) => m.categoryId) };
  const affirmed = withoutDeniedSymptoms(text);

  // Eye pain: after a procedure it is the list's worsening-after-surgery item
  // (the gate rings postOp + pain); with the caller's own severity word, in
  // the sentence or as the answer to the severity question, it is severe eye
  // pain. Plain, it is the gate's one question.
  const painSentences = eyePainSentences(affirmed);
  const painPlayedDown = painSentences.some((c) => MILD.test(c)) || sentences(affirmed).some((c) => MILD.test(c) && !PAIN.test(c) && c.trim().split(/\s+/).length <= 4);
  // Pain the caller played down ("still a little pain, nine weeks after") is
  // not the list's worsening pain (replay spot-check, Dec 8).
  if (painSentences.length > 0 && !painPlayedDown && mentionsProcedure(text)) {
    return { status: 'urgent', categories: ['worsening_after_surgery_or_injection'] };
  }
  const severeSaid =
    painSentences.some((c) => (affirmedMatch(SEVERITY, c) || affirmedMatch(CALLER_SEVERE, c)) && !MILD.test(c)) ||
    sentences(affirmed).some((c) => SEVERITY_ANSWER.test(c.trim()));
  if (painSentences.length > 0 && severeSaid) return { status: 'urgent', categories: ['severe_eye_pain'] };

  const decrease =
    ACUTE_VISION_CHANGE.test(affirmed) ||
    VISION_DECREASE_EVENTS.some((re) => re.test(affirmed)) ||
    VISION_WORSENING.test(affirmed);
  const visionCounts = decrease && !NON_SCHEDULING_SUBJECTS.some((s) => text.includes(s));
  if (visionCounts && timing === 'sudden') return { status: 'urgent', categories: ['sudden_vision_loss_or_drop'] };
  if (visionCounts && timing === 'unclear') return { status: 'clarify', categories: [], ask: 'onset' };
  if (eyeBlood(affirmed)) return { status: 'clarify', categories: [], ask: 'blood' };
  // Pain that is the subject of a prescription ("drops for eye pain are not at
  // the pharmacy", VA-86731: correctly medium) is the medication question, as
  // in the gate's medication rule; only the caller's own severity word above
  // makes it urgent.
  const painIsAboutAMedication = painSentences.every((c) => MEDICATION_CONTEXT.test(c));
  if (painSentences.length > 0 && !painPlayedDown && !painIsAboutAMedication) {
    return { status: 'clarify', categories: [], ask: 'severity' };
  }
  return { status: 'none', categories: [] };
}

/** The triple and priority an urgent hit files with. One constant, one place to change. */
export function urgentFiling(): typeof URGENT_NON_TRANSFER_FILING {
  return URGENT_NON_TRANSFER_FILING;
}

/** What the filing tools report as the reason on an urgent filing. Not spoken: no 911 or on-call words. */
export const URGENT_FILING_REASON = 'Urgent symptom (After Hours)';

export const ONSET_QUESTION = 'Did that come on suddenly, or gradually over time?';
/** The gate's symptom_not_severe question, for eye pain with no severity word. */
export const SEVERITY_QUESTION = 'Would you call the pain mild, moderate or severe?';
/** The gate's blood_only question, for blood in or on the eye with nothing listed. */
export const BLOOD_QUESTION =
  'Was there an injury to the eye, or do you have severe pain or a sudden change in your vision?';

const QUESTION: Record<UrgentAsk, string> = { onset: ONSET_QUESTION, severity: SEVERITY_QUESTION, blood: BLOOD_QUESTION };
const MISSING_FIELD: Record<UrgentAsk, string> = { onset: 'symptom_onset', severity: 'symptom_severity', blood: 'symptom_details' };

/** One ask per call, shared by every filing tool, so a caller is never asked twice. */
const ONSET_TOOL = 'urgent_symptom';
const ONSET_FIELD = 'onset';

/**
 * The decision a filing tool acts on. 'clarify' is returned ONCE per call (a
 * real CallSid only: a sentinel cannot count its asks, so it files rather
 * than loop); after that the call files, urgent if the answer said sudden.
 */
export function urgentSymptomOnLine(input: {
  callSid?: string;
  callId?: string;
  texts: readonly string[];
}):
  | { status: 'urgent' | 'routine'; categories: UrgentCategoryId[] }
  | { status: 'clarify'; ask: UrgentAsk; question: string } {
  const a = assessUrgentSymptom(input);
  if (a.status === 'urgent') return { status: 'urgent', categories: a.categories };
  if (
    a.status === 'clarify' &&
    gateRefusalsSoFar(input.callSid, ONSET_TOOL, ONSET_FIELD) === 0 &&
    noteGateRefusal(input.callSid, ONSET_TOOL, ONSET_FIELD) === 1
  ) {
    const ask = a.ask ?? 'onset';
    return { status: 'clarify', ask, question: QUESTION[ask] };
  }
  return { status: 'routine', categories: [] };
}

/** The clarify result, in the registry's refusal shape. */
export function onsetClarifyResult(tool: string, ask: UrgentAsk = 'onset'): MissingFields {
  return missing(
    [MISSING_FIELD[ask]],
    QUESTION[ask],
    `Nothing was filed yet. Ask the caller exactly this one question, then call ${tool} again with the same ` +
      'arguments, adding their answer to the request description. Ask it once only.',
  );
}
