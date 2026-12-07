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
  MEDICATION_CONTEXT,
  NON_SCHEDULING_SUBJECTS,
  VISION_DECREASE_EVENTS,
  mentionsProcedure,
} from './afterHoursEscalationGate';
import { callerUtterances } from './symptomCorroboration';
import { withoutDeniedSymptoms } from './symptomDenial';
import { gateRefusalsSoFar, noteGateRefusal } from '../tools/gateAttempts';
import { missing, type MissingFields } from '../tools/registry';

export type UrgentSymptomStatus = 'urgent' | 'clarify' | 'none';

export interface UrgentSymptomAssessment {
  status: UrgentSymptomStatus;
  categories: UrgentCategoryId[];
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
  const decrease =
    ACUTE_VISION_CHANGE.test(affirmed) ||
    VISION_DECREASE_EVENTS.some((re) => re.test(affirmed)) ||
    VISION_WORSENING.test(affirmed);
  if (!decrease || NON_SCHEDULING_SUBJECTS.some((s) => text.includes(s))) return { status: 'none', categories: [] };
  if (timing === 'sudden') return { status: 'urgent', categories: ['sudden_vision_loss_or_drop'] };
  return timing === 'unclear' ? { status: 'clarify', categories: [] } : { status: 'none', categories: [] };
}

/** The triple and priority an urgent hit files with. One constant, one place to change. */
export function urgentFiling(): typeof URGENT_NON_TRANSFER_FILING {
  return URGENT_NON_TRANSFER_FILING;
}

/** What the filing tools report as the reason on an urgent filing. Not spoken: no 911 or on-call words. */
export const URGENT_FILING_REASON = 'Urgent symptom (After Hours)';

export const ONSET_QUESTION = 'Did that come on suddenly, or gradually over time?';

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
}): { status: 'urgent' | 'routine'; categories: UrgentCategoryId[] } | { status: 'clarify' } {
  const a = assessUrgentSymptom(input);
  if (a.status === 'urgent') return { status: 'urgent', categories: a.categories };
  if (
    a.status === 'clarify' &&
    gateRefusalsSoFar(input.callSid, ONSET_TOOL, ONSET_FIELD) === 0 &&
    noteGateRefusal(input.callSid, ONSET_TOOL, ONSET_FIELD) === 1
  ) {
    return { status: 'clarify' };
  }
  return { status: 'routine', categories: [] };
}

/** The clarify result, in the registry's refusal shape. */
export function onsetClarifyResult(tool: string): MissingFields {
  return missing(
    ['symptom_onset'],
    ONSET_QUESTION,
    `Nothing was filed yet. Ask the caller exactly this one question, then call ${tool} again with the same ` +
      'arguments, adding their answer to the request description. Ask it once only.',
  );
}
