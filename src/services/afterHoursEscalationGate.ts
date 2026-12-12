/**
 * WHEN THE AFTER-HOURS LINE MAY WAKE A HUMAN.
 *
 * Operator, 2026-08-15, on the after-hours agent:
 *
 *   "It's an after-hours triage agent with the ability to file tickets. The
 *    only times it's supposed to fire is if it's calling from a provider's
 *    office, if it's calling from a hospital, or if it's a truly urgent
 *    situation with a patient. Not 'I need an urgent appointment tomorrow
 *    because I need an eye checkup.' No. You know what urgent is. I've been
 *    getting all kinds of different messages — 'I couldn't hear the patient'
 *    and all different kinds of weird stuff lately. That has to stop."
 *
 * He is describing the data exactly. Of 33 escalations over 14 days, 18 were
 * outside those three cases, and 11 of those 18 connected a live human:
 *
 *   "unable to understand caller's language or request"
 *   "repeated difficulty capturing medication details"
 *   "unable to confirm date of birth after multiple attempts"
 *   "caller declined to provide date of birth, unable to create ticket"
 *   "patient mentioned needing to provide an authorization and fax number
 *    for an upcoming appointment. Immediate assistance required"
 *   "patient reports they cannot see and urgently needs to know when their
 *    glasses will be ready"
 *   "fire alarm on site reported by caller"
 *
 * One call fired three of them; another fired two. Every one rang the on-call
 * provider out of hours.
 *
 * The cause was sanctioned, not accidental: `escalate_to_human` offered
 * `patient_unresponsive` — "cannot communicate after 3 attempts" — as a
 * transfer reason. But the whole point of this agent is that it can file a
 * ticket with whatever it managed to collect. Not understanding a caller is
 * the ordinary case for taking a message, not grounds for waking a doctor.
 *
 * WHY A DETERMINISTIC GATE AND NOT MORE PROMPT TEXT. The prompt already said
 * "RARE - TRUE EMERGENCIES ONLY" and the tool description already said "NEVER
 * ESCALATE FOR ... patient frustration". Prose did not hold. This runs on the
 * server, on the arguments the model actually sent, and a refusal returns a
 * directive telling it to file the ticket instead.
 *
 * ALLOW BY DEFAULT — the single most important property here. A refusal must
 * be POSITIVELY matched against the lists below. Anything this module cannot
 * classify is allowed through, because an unnecessary transfer costs somebody
 * a phone call and a wrongly refused one could cost somebody their sight.
 */

import { mentionsMedication, mentionsPastSurgery, mentionsPostOpMedication } from './afterHoursRouting';
import { affirmedMatch, withoutDeniedSymptoms } from './symptomDenial';
import {
  matchUrgentCategories,
  visionTiming,
  URGENT_PHRASE_REGEXES,
  type UrgentMatch,
} from '../config/urgentSymptomList';

export { withoutDeniedSymptoms };

export type AfterHoursCallerType =
  | 'patient_urgent_medical'
  | 'healthcare_provider';

export interface EscalationRequest {
  callerType?: string;
  reason?: string;
  symptomsSummary?: string;
  providerInfo?: string;
  /**
   * What the CALLER actually said, from services/symptomCorroboration. Optional
   * so the gate stays a pure function for tests and for any path that has no
   * live transcript — absent means "cannot check", never "fabricated".
   */
  corroboration?: import('./symptomCorroboration').CorroborationResult;
  /**
   * True on the escalation that follows a funnel refusal (floaters, blood, a
   * post-op minor symptom, a symptom nobody called severe) once the caller has
   * spoken again. The agent was told to ask ONE question and escalate once
   * more with the answer, so on that second pass the model's relay of the
   * answer is trusted: a "yes" is not the caller's own word for anything, and
   * without this the second pass could never succeed on a yes/no question.
   * Set by the agent from server-side state, never by the model.
   */
  callerWasAsked?: boolean;
  /**
   * v313 (Wayne, 2026-12-10): which refusal's question the caller answered on
   * this pass. After the open "what is happening with your eye?" question of
   * `symptoms_not_stated_by_caller`, the relay is trusted for WHAT the caller
   * described, never for how bad it is: "Sí, mucho" to a pain question is not
   * severity (VA-95557), so it gets the severity question, not the on-call.
   */
  askedFor?: string;
}

export type EscalationVerdict =
  | { allowed: true; basis: 'provider_or_facility' | 'acute_clinical' | 'unclassified_default_open' }
  | {
      allowed: false;
      code:
        | 'communication_failure'
        | 'administrative_request'
        | 'symptoms_not_stated_by_caller'
        | 'post_op_medication'
        | 'provider_not_stated_by_caller'
        | 'records_request'
        | 'post_op_minor_symptom'
        | 'blood_only'
        | 'floaters_only'
        | 'symptom_not_severe'
        | 'triage_first'
        | 'triage_no_emergency';
      directive: string;
    };

/**
 * A caller who IS the healthcare system. The operator's first two cases —
 * "calling from a provider's office" and "calling from a hospital" — and the
 * reason this list is checked first: a nurse ringing at 2am about a post-op
 * patient gets through whatever else her sentence happens to contain.
 */
const PROVIDER_TERMS = [
  'emergency room', 'emergency department', 'hospital', 'urgent care',
  'healthcare provider', 'provider\'s office', 'physician', 'surgeon',
  'nurse', 'doctor calling', 'clinic calling',
  'medical group', 'skilled nursing', 'facility',
];

/**
 * PROVIDER IDENTITY IS A WORD, NEVER A SUBSTRING (Wayne, 2026-12-06). The
 * terms above used to be read with `includes`, so 'md ' fired on a patient's
 * "wet AMD", 'rn ' on "burn", "torn" and "return", and ' er ' on any "er"
 * filler: every one rang as a provider calling. The words above now match
 * whole. ER, MD, OD and RN are also letters inside a patient's words (AMD,
 * ARMD), so they count only where the caller is introducing themselves: "I'm
 * an MD", "an RN from …", "calling from the ER", "ER physician". "Dr." stays a
 * whole word: a doctor named only in the agent's sentence is the unstated
 * provider that refusal 3 asks about (v284 regression 5).
 */
const PROVIDER_WORD = new RegExp(String.raw`\b(?:${PROVIDER_TERMS.join('|')})(?:s|ists?)?\b`);
const SHORT_ROLE = String.raw`(?<![\w.])(?:m\.?d|o\.?d|r\.?n)\.?(?![\w.])`;
const DR = String.raw`(?:dr\.?|doctor)`;
// "her doctor is calling back" names nobody: a name word is not a function word.
const NAME = String.raw`(?!(?:to|is|was|will|would|be|has|had|said|says|told|and|or|not|who|that|wants|asked|me|us|back)\b)[\p{L}'-]+`;
const ER = String.raw`(?<![\w.])e\.?r\.?(?![\w.])`;
const PROVIDER_SELF_IDENTIFIED = [
  // "I'm an MD", "this is an RN from …", "M.D. calling"
  new RegExp(String.raw`\b(?:this is|i'?m|i am|caller is|(?:she|he) is|they are) (?:a |an |the )?${SHORT_ROLE}`),
  new RegExp(String.raw`${SHORT_ROLE} (?:calling|here|on the (?:phone|line)|from|with)\b`),
  /(?<![\w.])dr\./,
  // "this is Doctor Smith", "Doctor Lee's office calling"
  new RegExp(String.raw`\b(?:this is|i'?m|i am|my name is|caller is) ${DR} \p{L}`, 'u'),
  new RegExp(String.raw`(?<![\w.])${DR}(?: ${NAME}){1,2}? (?:calling|here|on the (?:phone|line))\b`, 'u'),
  // "calling from the ER", "I'm with St. Example's ER", "ER physician"
  new RegExp(String.raw`\b(?:from|with|this is) (?:the |an? )?(?:[\p{L}'.-]+ ){0,3}?${ER}`, 'u'),
  new RegExp(String.raw`${ER} (?:doctor|physician|nurse|provider|staff|team|calling)\b`),
];
const providerIdentified = (text: string) =>
  PROVIDER_WORD.test(text) || PROVIDER_SELF_IDENTIFIED.some((re) => re.test(text));

/**
 * THE ACUTE VOCABULARY LIVES IN src/config/urgentSymptomList.ts (Wayne,
 * 2026-12-06: one list, signed off by the practice's doctor). The old
 * HARD_ACUTE_TERMS, HARD_ACUTE_PATTERNS, CALLER_SEVERE_TERMS,
 * SEVERE_PAIN_PATTERN and the floater and retina parts of the old
 * URGENT_EVENT_PATTERNS moved there verbatim or wider (the rest was dropped
 * in v294). A listed phrase rings
 * whatever routine subject sits beside it, as the hard acute terms always
 * did; severe pain still needs the caller's own word for severity, and
 * afterProcedure phrases need an operation. Redness alone is on no list.
 *
 * Operator ruling, 2026-11-30 (options a to f), still logic here: floaters,
 * blood, a post-op symptom, pain and "urgente" ring only in the combinations
 * named in judgeEscalation.
 */

/**
 * A listed standalone category in this text, denial-aware. A vision category
 * match does not count when the change is told as gradual (Wayne 2026-12-06:
 * "over time" with an appointment ask is a routine appointment). Severe pain
 * is returned apart, because on the model's words it needs the caller's
 * severity (see `severe` in judgeEscalation).
 */
function listedAcute(text: string, gradual: boolean): { acute: UrgentMatch[]; severePain: boolean } {
  const all = matchUrgentCategories(text);
  return {
    acute: all.filter(
      (m) => m.categoryId !== 'severe_eye_pain' && !(gradual && m.categoryId === 'sudden_vision_loss_or_drop'),
    ),
    severePain: all.some((m) => m.categoryId === 'severe_eye_pain'),
  };
}

/**
 * v284 patient-safety pass (operator, 2026-12-01: "a new floater with a
 * possible tear, or a decrease in vision, must ring"). Decreased vision in
 * plain words the replay of 2026-10-01..12-01 found refused: "I cannot see
 * well", "no veo bien", "cloudiness of the vision", "decreased vision"
 * (VA-85382, VA-76163). It stays here because a vision decrease with no
 * "sudden" is the UNCLEAR timing the agent must ask about; told as gradual it
 * does not ring. The floater and retinal-tear shapes (VA-91485) moved to the
 * urgent list. Read on the affirmed text.
 *
 * v294 (Wayne, 2026-12-06 9:25 PM PT): the gate rings only on the list
 * providers signed off in src/config/urgentSymptomList.ts. The three earlier
 * per-ticket rulings that lived beside this (URGENT_EVENT_PATTERNS: eye pain
 * with light intolerance, VA-77461; a white spot on the eye and a new symptom
 * on a corneal transplant, VA-74590) are dropped. A call that also names a
 * listed symptom (severe eye pain, sudden vision loss) still rings via the list.
 */
export const VISION_DECREASE_EVENTS: RegExp[] = [
  /\b(?:can't|cannot|can not|couldn't|could not)\s+see\s+(?:well|good|clearly|right|anything|very well|out of)\b/,
  /\bno\s+(?:puedo\s+ver|veo)(?:\s+bien|\s+nada)?\b/,
  /\b(?:decreased|reduced|diminished|poor|worse|worsening|cloudy|cloudiness\s+of(?:\s+the|\s+my)?|loss\s+of(?:\s+the|\s+my)?)\s+(?:\w+\s+){0,1}?(?:vision|sight)\b/,
  /\b(?:vision|sight)\s+(?:is\s+|got\s+)?(?:not\s+good|bad|worse|much\s+worse|going|dim|dimmer)\b/,
];

/**
 * v287 (operator, 2026-12-01 5:42 PM PT: "Blurry vision is not an urgent
 * call"). VA-92221 rang the on-call provider because the caller said "blurry"
 * once, beside a red eye and lightheadedness when taking a medication, and
 * VISION_CHANGE rang outright on any vision word. Now only an ACUTE change
 * rings outright: a loss, a decrease or worsening, cannot see, blindness, a
 * double vision (the urgent list's "sudden vision loss / sudden decrease /
 * curtain / sudden double vision"; a dark spot, a curtain, flashes and the
 * like are on src/config/urgentSymptomList.ts). Plain blurry, foggy, hazy, "a vision change" or
 * "trouble seeing" rings only with severity or suddenness, after surgery, or
 * beside another ringing combination; otherwise it is the severity funnel.
 */
export const ACUTE_VISION_CHANGE =
  /\b(?:vision|sight)\s+(?:loss|is\s+gone|has\s+gone|gone|decrease|decreased|is\s+(?:much\s+)?worse|(?:much\s+)?worse|has\s+(?:worsened|decreased))\b|\b(?:loss|decrease|worsening)\s+(?:(?:of|in)\s+)?(?:\w+\s+){0,2}(?:vision|sight)\b|\b(?:lost|losing)\s+(?:(?:the|my|his|her|their|all|some)\s+)?(?:\w+\s+){0,1}(?:vision|sight)\b|\bblind|(?:cannot|can't|can not|couldn't|could not|unable to)\s+see\b|double vision|vision doble|visi[oó]n doble|\bno\s+(?:puedo\s+ver|veo)\b/;

/**
 * New distortion with wet macular degeneration (wavy or bent lines) is the
 * classic sign of active bleeding and stays a ring; plain blur does not
 * (v287 replay, the VA-61970 shape: only seeing eye, new wavy lines).
 */
const MACULAR_DISTORTION =
  /\b(?:macular\s+degeneration|amd|wet\s+macular)\b[\s\S]*\b(?:wavy|bent|crooked|distort\w*|warp\w*)\b|\b(?:wavy|bent|crooked|distort\w*|warp\w*)\b[\s\S]*\b(?:macular\s+degeneration|amd|wet\s+macular)\b/;

/** A medication context: blur tied to it is a side-effect question (v287). */
export const MEDICATION_CONTEXT =
  /\b(?:medication|medications|medicine|meds|drops?|eye\s?drops|prescription|prescribed|side\s+effects?|dose|dosage|ointment|pills?|tablets?|when\s+(?:i|she|he)\s+takes?|taking\s+(?:the|my|her|his)\s+\w+|medicamentos?|gotas|pastillas?)\b/;

export const VISION_CHANGE =
  /\b(?:vision|sight|visual)\s+(?:loss|change|changes|changed|problem|problems|decrease|decreased|disturbance|disturbances|is\s+(?:gone|worse|blurry|blurred|foggy|hazy|cloudy)|has\s+(?:gone|changed|worsened|decreased)|gone|worse|blurry)\b|\b(?:loss|change|changes|decrease|worsening)\s+(?:(?:of|in)\s+)?(?:\w+\s+){0,2}(?:vision|sight)\b|\b(?:foggy|hazy|cloudy)\s+(?:vision|sight)\b|blurr|\bblur\b|double vision|vision doble|visión doble|(?:cannot|can't|can not|couldn't|unable to) see|(?:trouble|difficulty)\s+seeing|\b(?:dark|black)\s+spot|\bblind|distort/;

/** An operation that has happened. Generous on purpose: detection only narrows what rings. */
const POST_OP =
  /(recent|after|following|post|since|had|have had|just had)[\s-]*(\w+\s+){0,3}(surgery|surgical|operation|procedure)|post[\s-]?op|(surgery|operation|procedure)\s+(\w+\s+){0,2}(today|yesterday|this (?:morning|week)|last (?:week|night)|\d+ days? ago|(?:two|three|four|five|six) days ago|a (?:few|couple) (?:of )?days ago)|\b(?:was|were|been) operated on\b|(?:despu[eé]s de|desde)\s+(?:la |su |mi |una )?(?:cirug[ií]a|operaci[oó]n)|postoperatori\w*/;

/**
 * v284 replay: an in-office eye procedure counts as an operation for the
 * post-op rule. Two replayed calls that read as urgent were refused because
 * POST_OP only knew "surgery": pain after an intravitreal injection and a
 * pressure spike the same day as a laser iridotomy.
 */
const POST_PROCEDURE =
  /\b(?:after|following|since|post|had|have had|just had|got)[\s-]+(?:(?:an?|my|the|her|his|their|this)\s+)?(?:\w+\s+){0,2}(?:injection|injections|shot|laser|lpi|iridotomy|yag|slt|capsulotomy|inyecci[oó]n|l[aá]ser)\b|\b(?:injection|laser|lpi|iridotomy|yag|slt|capsulotomy|inyecci[oó]n)\s+(?:\w+\s+){0,3}(?:today|yesterday|this (?:morning|afternoon|week)|last (?:week|night)|hoy|ayer)\b/;

/** Eye pressure, as a post-procedure complaint. Not "blood pressure". */
const EYE_PRESSURE = /\b(?<!blood\s)pressure\b|\bpresi[oó]n\b/;

/** Blood at the eye. "Blood pressure", "blood sugar" and the like are not. */
export const BLOOD =
  /\b(?:bleed|bleeding|bleeds|bloody|sangr\w*|hemorrhag\w*|haemorrhag\w*)\b|\bblood(?!\s+(?:pressure|sugar|thinner|thinners|test|work|glucose))\b/;

export const PAIN = /\b(?:pain|painful|hurt|hurts|hurting|ache|aches|aching|sore|dolor|duele|duelen)\b/;

/** Word-bounded, so "a discharged patient" is not discharge from an eye. */
const DISCHARGE = /\b(?:discharge|pus|oozing|ooze)\b|secreci[oó]n/;

const FLOATERS = /floater|moscas volantes/;

/**
 * A symptom that is not on the urgent list by itself. Narrow on purpose: the
 * broad SYMPTOM_PATTERN below also matches "see", "vision" and "light", which
 * appear in requests that describe no symptom at all.
 * v294: a spot on the eye ("white spot", "white dot", "white patch", "mancha") is here so that, with the
 * old white-spot ruling dropped, it gets the severity question instead of
 * falling through to default-open, and so is an eye that looks cloudy, hazy or
 * foggy (the dropped corneal-transplant ruling caught "looks cloudy"; cloudy
 * VISION is still read by VISION_DECREASE_EVENTS and VISION_CHANGE first). A dark spot over the vision is on the
 * urgent list and rings before this is read.
 */
const MINOR_SYMPTOM =
  /\b(?:pain|painful|hurt|hurts|hurting|ache|aches|aching|sore|red|redness|pink eye|swollen|swelling|discharge|pus|crust\w*|pressure|itch\w*|burning|sting\w*|watering|watery|tearing|dry|dryness|irritat\w*|gritty|light sensitiv\w*|sensitiv\w* to light|photophobia|nausea\w*|vomit\w*|fever|headache\w*|twitch\w*|stye|bump|lump|spots?|(?:white|whitish|gr[ae]y|yellow\w*|cloudy)\s+(?:patch\w*|dots?|areas?)|cloud\w*|hazy|haze|haziness|fog(?:gy|ged|ging)?|mancha\w*|dolor|duele|rojo|roja|hinchad\w*|comez[oó]n|picaz[oó]n|lagrim\w*|ardor|arde)\b/;

/** A severity word in the model's text. Counts only under the rule at `severe`. */
export const SEVERITY =
  /\b(?:severe|severely|sudden|suddenly|sharp|stabbing|worst|unbearable|excruciating|intense|extreme|extremely|terrible|acute|severo|severa|fuerte|de repente|insoportable)\b/;

/** What turns pain into the urgent list's "halos around lights with pain/nausea". */
const NAUSEA_OR_HALOS = /\b(?:nausea\w*|vomit\w*|halos?)\b/;

/**
 * What makes a provider's call clinical rather than routine business (c).
 * "exam" is deliberately absent: "schedule an eye exam" is the routine request.
 */
const PROVIDER_CLINICAL_MARKER =
  // v284: a hospital, an ER, an ED or an ICU calling is never a provider
  // OFFICE's routine business (the operator's case 2 is "calling from a
  // hospital"), so those words are clinical markers too.
  /\b(?:surg\w*|operat\w*|consult\w*|evaluat\w*|diagnos\w*|infect\w*|results?|labs?|laboratory|critical|stat|peer|urgent\w*|emergen\w*|admit\w*|inpatient|trauma|hospital\w*|er|ed|icu)\b|\bpatient\s+(?:is|has|had|with|presents|presenting|reports|reported|complain\w*)\b/;

/**
 * "I could not do my job" — never a reason to transfer on this line. The
 * agent's job when this happens is to file a ticket with whatever it has.
 */
const COMMUNICATION_FAILURE_TERMS = [
  'unable to understand', 'cannot understand', 'could not understand',
  'unable to capture', 'unable to gather', 'unable to collect',
  'unable to confirm', 'unable to complete', 'unable to finalize',
  'unable to obtain', 'unable to verify',
  'not communicating', 'incoherent', 'unclear', 'unresponsive',
  'multiple attempts', 'repeated attempts', 'repeated difficulty',
  'declined to provide', 'refused to provide', 'would not provide',
  'cannot hear', 'could not hear', 'couldn\'t hear', 'hard to hear',
  'language barrier', 'language is unclear', 'do not speak',
  'no response', 'silence', 'poor connection', 'bad connection',
];

/**
 * Routine practice business. The operator's own example: "I need an urgent
 * appointment tomorrow because I need an eye checkup" is not urgent, and
 * neither is a fax number for a prior authorization.
 */
const ADMINISTRATIVE_SUBJECTS = [
  'appointment', 'reschedul', 'cancel', 'confirm', 'booking',
  'refill', 'prescription', 'medication name', 'pharmacy',
  'glasses', 'contacts', 'lenses', 'frames', 'order', 'ready for pickup',
  'will be ready', 'when will', 'status of',
  'authorization', 'referral', 'fax', 'insurance', 'billing', 'copay',
  'invoice', 'balance', 'statement', 'records request', 'paperwork',
  'office hours', 'directions', 'parking', 'address',
];

/**
 * ai-bridge #124 (VA-94251: "possible sudden vision decrease, wants the
 * appointment moved" was refused as administrative). These subjects are about
 * WHEN the patient is seen, not what they see, so beside a vision change told
 * as sudden, or a listed phrase in the caller's words, they no longer veto the
 * ring. Every other subject (glasses, contacts, an order, pickup, pharmacy,
 * refill, billing) keeps vetoing: "I can't see well without my glasses, when
 * will they be ready" is the 08-11 07:47 call.
 */
const SCHEDULING_SUBJECTS = ['appointment', 'reschedul', 'cancel', 'confirm', 'booking'];
export const NON_SCHEDULING_SUBJECTS = ADMINISTRATIVE_SUBJECTS.filter((s) => !SCHEDULING_SUBJECTS.includes(s));

/**
 * The caller asking to be seen. With a vision change told as gradual this is a
 * routine appointment (Wayne 2026-12-06), "need an exam" included, which is
 * deliberately not an administrative subject above.
 */
const ROUTINE_VISIT_ASK =
  /\b(?:appointment|reschedul\w*|exam|eye exam|check\s?-?up|be seen|get seen|see (?:a|the|my) (?:doctor|eye doctor)|cita|consulta|examen)\b/;

/**
 * ANY symptom, for the post-op medication carve-out only. Deliberately wide —
 * a word here sends the call back to the acute check, i.e. toward ringing.
 */
const SYMPTOM_PATTERN =
  /\b(pain|painful|hurt|hurts|hurting|ache|aching|sore|red|redness|swollen|swelling|vision|blur|blurry|blurred|see|seeing|sight|light|flash|flashes|floater|floaters|curtain|shadow|discharge|pus|bleed|bleeding|blood|pressure|itch|itchy|burning|watering|nausea|vomit|fever|dolor|duele|rojo|roja|hinchad\w*|vision|borros\w*|sangr\w*|veo|ver)\b/;

const norm = (s?: string) => ` ${(s ?? '').replace(/[’‘]/g, "'").toLowerCase().replace(/\s+/g, ' ')} `;

// The denial helpers (withoutDeniedSymptoms, affirmedMatch) live in
// ./symptomDenial so the urgent list can share them without a cycle.

/**
 * A MEDICAL RECORDS REQUEST. Operator ruling, 2026-11-09: "records requests
 * never ring the on-call." Whoever is asking — a provider's office, a hospital,
 * a health plan, the patient — a request for records is a message for Medical
 * Records on the next business day, never a page.
 *
 * Read from the model's own sentence (reason, symptoms, provider info), the
 * same text every other check here reads, and only where an ASKING word
 * governs a document: "requesting the patient's records", "needs records
 * faxed", "a copy of her chart", "asking for the operative report". A
 * document merely mentioned does not count — "I have her chart from your
 * office", "the records show", "her medical record number" — because an ER
 * physician with an emergency mentions the chart they are holding. The window
 * between the two stops at punctuation and at a new clause (a pronoun or
 * "has"/"and"), so "needs the on-call, I have her chart" is not a request for
 * the chart. "Calling on a recorded line" (labs) has no asking word.
 */
const RECORDS_ASK =
  "(?:request(?:s|ed|ing)?|need(?:s|ed|ing)?|want(?:s|ed|ing)?|ask(?:s|ed|ing)? for|looking for|" +
  "obtain(?:s|ed|ing)?|get(?:ting)?|send(?:s|ing)?|fax(?:es|ed|ing)?|e-?mail(?:s|ed|ing)?|forward(?:s|ed|ing)?|" +
  "cop(?:y|ies) of|release(?: of)?)";
const RECORDS_WINDOW =
  "(?:(?!(?:and|but|i|we|she|he|they|has|have|had|is|was|with|who|because)\\b)[a-z0-9'-]+ ){0,4}";
const RECORDS_DOC =
  "(?:(?:medical|health|eye|patient'?s?|office|visit|clinic|chart|exam|progress|consult(?:ation)?|" +
  "operative|op|surgical|surgery|pathology|imaging|oct|lab|test) )*" +
  "(?:records?(?! number| no\\b| #)|charts?|notes|(?:operative|op|surgical|surgery|pathology|imaging|consult(?:ation)?|exam|visit|lab|oct) reports?)";
export const RECORDS_REQUEST = new RegExp(
  `\\b(?:${RECORDS_ASK} ${RECORDS_WINDOW}${RECORDS_DOC}\\b|records? requests?|requests? for (?:medical )?records|release of information|records release)`,
);
const hits = (haystack: string, needles: string[]) => needles.some((n) => haystack.includes(n));

/**
 * One of the acute terms or phrases above, in any text. Exported so the
 * corroboration ledger can ask it of the CALLER's own lines (`acuteStated`):
 * a caller who said "I went blind" or "a curtain came down" has described an
 * emergency whatever the model wrote.
 */
export function describesAcuteEvent(raw: string): boolean {
  const text = norm(raw.replace(/[’‘]/g, "'"));
  // #543 Codex round 3: "no vision loss" is not vision loss.
  const affirmed = withoutDeniedSymptoms(text);
  const gradual = visionTiming(text) === 'gradual';
  return (
    describesListedUrgentEvent(raw) ||
    (!gradual && VISION_DECREASE_EVENTS.some((re) => re.test(affirmed)))
  );
}

/**
 * A standalone phrase on the urgent list, severe pain included, in any text.
 * The corroboration ledger asks it of the CALLER's lines (`urgentListStated`):
 * the caller naming a listed emergency rings beside a scheduling word (#124).
 */
export function describesListedUrgentEvent(raw: string): boolean {
  const { acute, severePain } = listedAcute(raw, visionTiming(raw) === 'gradual');
  return acute.length > 0 || severePain;
}

/**
 * #543 Codex round 6: caller evidence for the whole post-op transfer rule, not
 * just its vision criterion. "I had cataract surgery yesterday and now my eye
 * hurts" is acute in the caller's own words even when the model's summary says
 * only "post-op redness"; the v283 gate rang it and v284 must too.
 */
export function describesPostOpNewSymptom(raw: string): boolean {
  const text = norm(raw);
  if (!(POST_OP.test(text) || POST_PROCEDURE.test(text))) return false;
  const affirmed = withoutDeniedSymptoms(text);
  return (
    VISION_CHANGE.test(affirmed) || PAIN.test(affirmed) || DISCHARGE.test(affirmed) || BLOOD.test(affirmed) ||
    matchUrgentCategories(text, { procedureContext: true }).some((m) => m.categoryId === 'worsening_after_surgery_or_injection')
  );
}

/** An operation or in-office procedure in this text: the urgent list's afterProcedure context. */
export function mentionsProcedure(raw: string): boolean {
  const text = norm(raw);
  return POST_OP.test(text) || POST_PROCEDURE.test(text);
}

/** Caller evidence for the post-op directive's change-in-vision criterion. */
export function describesPostOpVisionChange(raw: string): boolean {
  const text = norm(raw);
  // #543 Codex P2: "no vision changes, just redness" is not a vision change.
  return (POST_OP.test(text) || POST_PROCEDURE.test(text)) && VISION_CHANGE.test(withoutDeniedSymptoms(text));
}

/**
 * A total loss of sight in the CALLER's own words: nothing to triage, it
 * rings at once (Wayne, 2026-12-12; the Dec 11 Spanish caller: "un ojo que no
 * puede ver, ve todo negro"). Read on the caller's affirmed lines only.
 */
/**
 * A loss of sight in the CALLER's own words, beyond the bare words "vision",
 * "see" or "sight" (which are what VA-97207's caller said: "a lack of
 * vision"). The words the corroboration ledger has counted as sight loss since
 * #353: blind, black, dark, a curtain or shadow, gone, clouded over, double,
 * wavy, cannot see, lost my sight; in English and Spanish.
 */
export const CALLER_SIGHT_LOSS =
  /\bblind(?:ed|ness)?\b|\bcieg[oa]s?\b|\bcurtain|\bcortina|\bshadow|\bsombra|\bveil\b|\bnubl|\b(?:went|turned|go(?:es)?|going|all|todo|puso|qued[oó])\s+(?:all\s+)?(?:black|dark|negro|oscuro)\b|\b(?:double vision|seeing double|see double|visi[oó]n doble|veo doble)\b|\b(?:can'?t|cannot|can not|couldn'?t|could not|unable to|no longer)\s+see\b(?!\s+(?:well|good|clearly|right|very well|that well|as well|so well))|\bno\s+(?:veo|puedo ver|puede ver|pueden ver)\b(?!\s+bien)|\b(?:lost|losing|lose)\s+(?:(?:my|his|her|their|the|all|some)\s+)?(?:\w+\s+)?(?:vision|sight|eyesight)\b|\bperd\w*\s+(?:la\s+)?vista\b/;

/**
 * Words that mean sight loss only beside the eye or vision ("the technician
 * has gone home" is not; "it's gone, the whole eye" is). Codex P2 on #588:
 * read line by line, each needs an eye or vision word in the same line.
 */
const CONTEXT_LOSS_WORD = String.raw`(?:gone(?!\s+(?:blurry|blurred|fuzzy|hazy|foggy|cloudy|dim|bad|worse|downhill))|black|negr[oa]|dark\w*|oscur\w*|double|doble|cloud\w*|wav\w*|distort\w*|went white)`;
const CONTEXT_EYE_WORD = String.raw`(?:eyes?|vision|sight|eyesight|see|seeing|lines?|ojos?|vista|visi[oó]n|veo|ver)`;
/** #588 Codex round 3: the loss word and the eye word within four words of each other. */
const CALLER_SIGHT_LOSS_IN_CONTEXT = new RegExp(
  String.raw`\b${CONTEXT_LOSS_WORD}\b(?:\W+\w+){0,4}?\W+${CONTEXT_EYE_WORD}\b|\b${CONTEXT_EYE_WORD}\b(?:\W+\w+){0,4}?\W+${CONTEXT_LOSS_WORD}\b`,
);
const SPOTS_NOT_LOSS =
  /\b(?:black|dark|negr[oa]s?|oscur[oa]s?)\s+(?:spots?|dots?|specks?|floaters?|lines?|things?|shapes?|puntos?|manchas?|moscas?)\b|\b(?:spots?|dots?|specks?|floaters?|puntos?|manchas?|moscas?)\s+(?:\w+\s+){0,2}(?:black|dark|negr[oa]s?|oscur[oa]s?)\b/g;

/** #588 Codex round 4: "my phone went black" is not the caller's sight. */
const DEVICE_WORD = /\b(?:phone|screen|tv|television|computer|laptop|monitor|lights?|power|battery|car|celular|pantalla|tele|luz)\b/;
const EYE_WORD = new RegExp(String.raw`\b${CONTEXT_EYE_WORD}\b`);
/** A line about a device going black, with no word about the eye or seeing in it. */
const NOT_THE_EYE = { test: (line: string): boolean => DEVICE_WORD.test(line) && !EYE_WORD.test(line) };
/**
 * #588 Codex round 5: a line that names a device counts only when one of its
 * clauses holds the loss and is about the eye, so "my vision is blurry and my
 * phone went black" is not a loss, and "my eye went black, I can't see my
 * phone" still is.
 */
function lossNotAboutADevice(isLoss: (text: string) => boolean, line: string): boolean {
  if (!isLoss(line)) return false;
  if (!DEVICE_WORD.test(line)) return true;
  return line
    .split(/[.;,!?]|\b(?:and|but|then|y|pero)\b/)
    .some((clause) => isLoss(clause) && !NOT_THE_EYE.test(clause));
}

/** A total loss of sight in the caller's own lines (CALLER_TOTAL_LOSS), never about a device. */
export function callerLinesStateTotalLoss(lines: readonly string[]): boolean {
  return lines.some((raw) => {
    const line = withoutDeniedSymptoms(norm(raw.replace(/[’‘]/g, "'"))).replace(SPOTS_NOT_LOSS, ' ');
    return lossNotAboutADevice((t) => CALLER_TOTAL_LOSS.test(t), line);
  });
}

/** A loss of sight in the caller's own lines (CALLER_SIGHT_LOSS, or a context word beside the eye). */
export function callerLinesStateSightLoss(lines: readonly string[]): boolean {
  return lines.some((raw) => {
    // #588 Codex P2: "black spots" are floaters, not a loss of sight.
    const line = withoutDeniedSymptoms(norm(raw.replace(/[’‘]/g, "'"))).replace(SPOTS_NOT_LOSS, ' ');
    // #588 Codex P2: "my phone went black" is a device, not the eye.
    return lossNotAboutADevice((t) => CALLER_SIGHT_LOSS.test(t) || CALLER_SIGHT_LOSS_IN_CONTEXT.test(t), line);
  });
}

export const CALLER_TOTAL_LOSS =
  /\b(?:can'?t|cannot|can not|couldn'?t|could not|unable to)\s+see\s+(?:anything|nothing|at all)\b|\b(?:see|sees|seeing)\s+(?:only\s+)?(?:nothing|black|darkness)\b(?!\s+(?:spots?|dots?|specks?|floaters?|lines?|things?|shapes?))|\b(?:everything|it|all)\s+(?:is|went|turned|looks|got)\s+(?:all\s+)?(?:black|dark)\b|\bwent\s+(?:black|dark)\b|\bblind\b|\bno\s+(?:puede|puedo|pueden)\s+ver\b(?!\s+bien)|\b(?:ve|veo|miro)\s+(?:todo\s+)?(?:negro|oscuro|nada)\b|\bse\s+(?:me\s+|le\s+)?(?:puso|qued[oó])\s+(?:todo\s+)?(?:negro|oscuro)\b/;

/**
 * The caller, in their own words, stated something that rings without
 * triage. Anything the model alone wrote ("sudden", "severe", "vision loss")
 * does not count while a record of the caller's speech exists.
 */
export function callerStatedEmergency(corr: import('./symptomCorroboration').CorroborationResult): boolean {
  return Boolean(
    corr.urgentListStated ||
      corr.eyeEmergencyStated ||
      corr.postOpVisionChangeStated ||
      corr.postOpSymptomStated ||
      corr.severityStated ||
      corr.totalLossStated ||
      corr.sightLossStated ||
      corr.suddenVisionStated,
  );
}

const TRIAGE_DIRECTIVE =
  'Do not page the on-call doctor yet: the caller has not said, in their own words, that this is an emergency ' +
  '(you did). Triage first. Ask these ONE at a time, in the caller\'s language, and wait for each answer; skip ' +
  'one they already answered: 1) "What is happening with your eye right now?" 2) "When did this start? Did it ' +
  'come on suddenly, today or yesterday, or has it been building up over days or weeks?" If they answer about ' +
  'something else, such as when they called or an appointment, ask again in plain words: "I mean your eye. When ' +
  'did the problem with your eye begin?" 3) "How much can you see out of that eye right now?" 4) If they are ' +
  'waiting on a callback, "What was that callback about?" Never ask a yes-or-no question. Then call ' +
  'escalate_to_human once more with what they said, in their words. Never write sudden, severe or vision loss ' +
  'unless the caller said it. If nothing they describe is an emergency, call create_ticket with what they said ' +
  'instead; the After Hours team calls them.';

const TRIAGE_NO_EMERGENCY_DIRECTIVE =
  'After the triage questions the caller still did not describe an emergency in their own words, so the on-call ' +
  'doctor is not paged. Do not call escalate_to_human again for this. The request is filed URGENT for the After ' +
  'Hours team, who will call the caller. If the caller now says, in their own words, that their sight went ' +
  'suddenly, that they cannot see at all, or that the pain is severe, tell them to go to the nearest emergency ' +
  'room.';

/**
 * Decide whether this escalation is one of the operator's three cases.
 *
 * Order matters and encodes the ruling: identity first (a provider who SAID
 * so gets through regardless of what else the sentence says), then acuity,
 * then the refusals (a provider claim the caller never made is the last of
 * them), then open.
 */
export function judgeEscalation(req: EscalationRequest): EscalationVerdict {
  const text = norm([req.reason, req.symptomsSummary, req.providerInfo].filter(Boolean).join(' . '));
  const callerType = (req.callerType ?? '').toLowerCase();

  /**
   * RECORDS REQUESTS NEVER RING (operator, 2026-11-09). Checked FIRST, ahead
   * of the provider case: on 2026-11-07 a provider's office asking for a
   * patient's records was case 1 here and rang the on-call phone twice in four
   * minutes (CAbccc433f0627622f50d32ff4abd7cec8, 47 s, declined;
   * CAe8f5c1f0daedc324c21dc244dce7832d, 24 s, no answer).
   *
   * No exception here, deliberately: records about an eye condition name it
   * ("records for her retinal detachment repair", "post-op notes"), so an
   * acute-word exception let records requests ring. A caller who wants records
   * AND has an emergency happening now is told, below, to escalate again with
   * the emergency alone — that second call is judged on its own.
   */
  if (RECORDS_REQUEST.test(text)) {
    return {
      allowed: false,
      code: 'records_request',
      directive:
        'A medical records request is never a transfer on this line, whoever is asking. Do not call ' +
        'escalate_to_human for it again. Take it as a message for Medical Records. If the caller is asking for ' +
        "someone else's records (a doctor's office, hospital, health plan, attorney or family member), ask " +
        'their name and the office or organization first, then ONE question at a time: the PATIENT\'s first and ' +
        'last name, then the patient\'s date of birth starting with the month, then the day, then the year — ' +
        'never the caller\'s own — then where the records should be sent. Then call create_ticket with ' +
        'request_category medical_records_request, records_requester and requester_name, and tell the caller ' +
        'Medical Records will follow up on the next business day. Only if the caller ALSO says, in their own words, ' +
        'that an eye emergency is happening right now (sudden loss of vision, a curtain, a chemical or an injury ' +
        'to the eye) call escalate_to_human again at once with a reason that describes only that emergency.',
    };
  }

  /**
   * CASE 1 + 2 — a provider's office or a hospital. Highest precedence, BUT
   * ONLY WHEN THE CALLER SAID SO.
   *
   * Operator, 2026-10-19: "no escalation unless the caller themselves said
   * they are a provider." Until then this case took the agent's word for it,
   * and the agent's word was cheap. `callerType` is the agent's guess and the
   * reason is the agent's sentence, so a reason that merely NAMES a doctor
   * ("caller requesting Doctor Nair") matched `dr.` above and rang the
   * on-call phone. Over 75 days of after-hours escalations, patients asking
   * for their own doctor by name rang through this way, and on 2026-10-18 a
   * caller who said only "Operator." was written up as "operator/clinician"
   * and connected (CA4079341a0d7e7cbbc9daf36da56bb7c0).
   *
   * So the provider case now needs the caller's own self-identification (see
   * callerSaysTheyAreAProvider). Without it the call is judged on everything
   * else below — a patient who describes an eye emergency in their own words
   * still rings, as case 3 — and only if nothing else lets it through is it
   * refused, with a directive to ask the caller which office or facility they
   * are calling from. No record of the caller speaking at all still fails
   * open, as every check here does.
   */
  const providerClaimed = callerType === 'healthcare_provider' || providerIdentified(text);
  const corrForProvider = req.corroboration;
  const providerUnstated = providerClaimed && Boolean(corrForProvider?.haveSpeech) && !corrForProvider?.providerStated;
  const callerClinicalEmergency = Boolean(
    corrForProvider?.haveSpeech && (corrForProvider.eyeEmergencyStated || corrForProvider.postOpVisionChangeStated),
  );
  const administrative = hits(text, ADMINISTRATIVE_SUBJECTS);
  const ADMINISTRATIVE_DIRECTIVE =
    'This is a routine request, however urgently the caller phrased it. Appointments, refills, glasses, ' +
    'authorizations, faxes and billing are never transfers on this line. Call create_ticket now and tell ' +
    'the caller the team will follow up. Transfer only for an eye emergency, or a provider or hospital ' +
    'calling about a patient.';

  /**
   * ROUTINE BUSINESS IS CHECKED BEFORE THE PROVIDER CASE (operator ruling
   * 2026-11-30, option c). A provider's office calling about a fax, an
   * authorization, a refill or an appointment is routine business from a
   * provider, and it rang because the provider case was read first. It is the
   * administrative refusal now, unless the reason carries anything clinical:
   * a symptom, an operation, or one of the provider-side clinical words. The
   * narrow concept patterns are read here, never SYMPTOM_PATTERN, which
   * matches "vision" and would be defeated by the practice's own name.
   */
  const clinicalMarker =
    callerClinicalEmergency ||
    URGENT_PHRASE_REGEXES.some((re) => re.test(text)) ||
    PAIN.test(text) ||
    MINOR_SYMPTOM.test(text) ||
    VISION_CHANGE.test(text) ||
    BLOOD.test(text) ||
    DISCHARGE.test(text) ||
    FLOATERS.test(text) ||
    POST_OP.test(text) ||
    POST_PROCEDURE.test(text) ||
    PROVIDER_CLINICAL_MARKER.test(text);
  if (providerClaimed && administrative && !clinicalMarker) {
    return { allowed: false, code: 'administrative_request', directive: ADMINISTRATIVE_DIRECTIVE };
  }

  if (providerClaimed && !providerUnstated) {
    return { allowed: true, basis: 'provider_or_facility' };
  }

  // These are the CALLER's descriptions, independent of an agent's severity
  // adjective, scheduling summary or mention of the patient's surgeon. Keep
  // records first, but do not turn an eye emergency or post-op vision change
  // into an administrative request or an unstated-provider question.
  if (callerClinicalEmergency) {
    return { allowed: true, basis: 'acute_clinical' };
  }

  /**
   * DID THE CALLER SAY IT, OR DID THE AGENT?
   *
   * Checked BEFORE the acute terms, because an invented symptom will always
   * match them — that is the whole problem. Call d30ca58b (2026-08-15 10:20
   * PT): the agent asked "is there any pain with the redness, and has your
   * vision changed at all?", took one "Yes", and paged the on-call provider
   * with "red eye with pain and vision changes reported". The caller had said
   * DISCHARGE and asked for a callback.
   *
   * Operator: *"This is not a reason for the agent to pass the call through as
   * urgent."*
   *
   * Refuses only when EVERY acute claim in the reason is unsupported and none
   * is supported. A caller who genuinely said "it hurts" corroborates the pain
   * claim and goes straight through; a caller we have no speech for at all
   * fails open. The bar is "did they raise this", not "did they use this word"
   * — see CLAIM_EVIDENCE, where "stings", "burns" and "cloudy" all count.
   */
  const corr = req.corroboration;
  /**
   * AND NEVER WHEN THE CALLER DESCRIBED AN ACUTE EVENT in their own words,
   * whatever the claim lists matched. A caller who said "my eye is bleeding"
   * or "there's something in my eye" while the model wrote "sudden vision
   * loss" is the call this line exists to ring through; the per-claim
   * evidence lists can always be one wording short, and a miss there refused
   * an emergency (review P1, #353).
   *
   * ACUTE, NOT ANY SYMPTOM. An earlier fix let any symptom word lift this
   * refusal, and that reopened the call it was built for: d30ca58b's caller
   * said "discharge" and asked for a callback, the agent wrote "pain and
   * vision changes", and the operator ruled on 2026-08-15 that this "is not a
   * reason for the agent to pass the call through as urgent". Red, itchy,
   * watering, discharge and pressure are what the caller should be ASKED
   * about one question at a time — the directive below — not a licence for
   * the symptoms the agent added. The refusal costs a real emergency one
   * question, after which an honest re-escalation passes.
   *
   * A SUPPORTED claim counts as the caller describing something for the
   * provider refusal and the acute door below: the caller's own words backed
   * what the model wrote. Without it, a patient who said "I lost my eyesight"
   * while the model wrote "sudden vision loss, requesting the on-call
   * physician" was refused as an unstated provider — "physician" made it a
   * provider claim, and the acute door and refusal 3 read only
   * symptomStated/acuteStated (review r2 P1, #353).
   */
  const callerDescribedSomething = Boolean(
    corr?.symptomStated || corr?.acuteStated || (corr?.supported.length ?? 0) > 0,
  );
  if (
    corr &&
    corr.haveSpeech &&
    corr.unsupported.length > 0 &&
    corr.supported.length === 0 &&
    !corr.acuteStated &&
    // The caller was asked one funnel question after a refusal and SPOKE
    // since (the agent's bounded second pass). CLAIM_EVIDENCE accepts only the
    // caller's own symptom words, so a "Yes" to that question relayed by the
    // model would otherwise be refused here as invented.
    !req.callerWasAsked
  ) {
    return {
      allowed: false,
      code: 'symptoms_not_stated_by_caller',
      // v313 (Wayne, 2026-12-10): ONE simple, open follow-up before the
      // on-call is refused, in the caller's language (VA-95541, VA-95557).
      directive:
        `The caller never mentioned ${corr.unsupported.join(' or ')}. Do not report symptoms they did not ` +
        'describe — the on-call provider acts on what you write. Ask ONE simple, open question: "What is ' +
        'happening with your eye right now?" (in Spanish: "¿Qué le está pasando con el ojo ahora mismo?"). ' +
        'One question at a time, never a two-part question: a single "yes" to one answers neither part. If ' +
        'they then describe the problem, call escalate_to_human once more with what they said, in their ' +
        'words. If they still describe no emergency, call create_ticket with what they actually said and ' +
        'tell them the team will call them back.',
    };
  }

  /**
   * A POST-OP MEDICATION PROBLEM WITH NO SYMPTOM IS NOT A TRANSFER.
   *
   * Operator, 2026-10-02, asked whether a patient whose post-op drops never
   * reached the pharmacy is "post-surgical trouble": "no, it should record an
   * urgent ticket in after hours." Checked BEFORE the acute terms because
   * "post-op" and "after surgery" ARE acute terms here — on their own they
   * mean post-surgical trouble and ring the on-call provider, which is right
   * when the patient describes a symptom and wrong when the subject is a
   * prescription.
   *
   * So the carve-out needs all three: the operation already happened, a
   * medication is the subject, and NO symptom is named. Any symptom word —
   * pain, vision, redness, swelling, discharge — and this steps aside and the
   * acute check below rings as before. It errs toward ringing on purpose: a
   * needless call costs the on-call provider a phone call, a wrongly refused
   * one could cost somebody their sight. A provider or a hospital calling
   * about a post-op patient never reaches here (case 1/2 above).
   *
   * The refusal files the ticket itself (v80), URGENT and to After Hours —
   * see the no-IVR agent's fileRefusedEscalationTicket.
   */
  if (mentionsPostOpMedication(text) && !SYMPTOM_PATTERN.test(text)) {
    return {
      allowed: false,
      code: 'post_op_medication',
      directive:
        'A post-operative medication or prescription problem with no new symptom is not a transfer on this ' +
        'line. It files URGENT for the After Hours team. If the caller then describes a symptom in their own ' +
        'words — new pain, a change in vision or discharge — that is post-surgical trouble.',
    };
  }
  // An operation that is not recent ("cataract surgery two years ago") beside
  // a medication, with no symptom, is a routine refill: not the urgent post-op
  // ticket above, and not a default-open ring below either.
  if (mentionsPastSurgery(text) && mentionsMedication(text) && !SYMPTOM_PATTERN.test(text)) {
    return {
      allowed: false,
      code: 'administrative_request',
      directive: ADMINISTRATIVE_DIRECTIVE,
    };
  }

  /**
   * A PROVIDER CLAIM THE CALLER NEVER MADE MUST NOT RING THROUGH THE ACUTE
   * DOOR EITHER. The acute lists read the model's sentence, so "clinician
   * calling about a post-op patient" for a caller who said "Operator. Page
   * Dr. Hart." rang as acute_clinical and skipped refusal 3 below (review P2,
   * #353). When the provider claim is unstated, an acute match counts only if
   * the CALLER described a symptom or an acute event; otherwise the call falls
   * through to refusal 3, which asks one question and lets a real provider or
   * a described emergency back in. A provider who said so never reaches here,
   * and with no record of the caller speaking `providerUnstated` is false, so
   * that path — the old core's when it feeds nothing — is unchanged.
   */
  const acuteCorroborated = !providerUnstated || callerDescribedSomething;

  /**
   * CASE 3 — a truly urgent patient (operator ruling 2026-11-30, options a–f).
   * A hard acute term or a change in vision rings outright; floaters, blood,
   * a post-operative symptom and pain ring only in the combinations below.
   * "cannot see" beside an administrative subject ("when will my glasses be
   * ready") is still the administrative refusal (the 08-11 07:47 escalation).
   * Severity must be the CALLER's word when a record of their speech exists;
   * the model's relay counts only with no record, or after one funnel
   * question the caller answered (callerWasAsked).
   */
  // #543 Codex round 3: "post-op redness, no vision loss" is not vision loss.
  const affirmedForAcute = withoutDeniedSymptoms(text);
  // Wayne 2026-12-06: sudden versus over time is the key distinction. A
  // vision change told as gradual does not ring as acute; unclear timing keeps
  // the rules below (unqualified "decreased vision" still rings, 2026-12-01).
  const timing = visionTiming(text);
  const gradualVision = timing === 'gradual';
  const listed = listedAcute(text, gradualVision);
  const hardAcute = listed.acute.length > 0;
  // ai-bridge #124: a scheduling word beside a vision change told as sudden is
  // not routine business; any other administrative subject still vetoes.
  const schedulingOnly = administrative && !hits(text, NON_SCHEDULING_SUBJECTS);
  const visionVetoed = administrative && !(schedulingOnly && timing === 'sudden');
  // Never beside an administrative subject: "I can't see well without my
  // glasses, when will they be ready?" is the glasses question (#543 r8).
  const urgentEvent =
    (!gradualVision && VISION_DECREASE_EVENTS.some((re) => re.test(affirmedForAcute)));
  const affirmed = withoutDeniedSymptoms(text);
  const affirmedVision = VISION_CHANGE.test(affirmed);
  const affirmedPain = PAIN.test(affirmed);
  const affirmedDischarge = DISCHARGE.test(affirmed);
  const affirmedBlood = BLOOD.test(affirmed);
  const acuteVision =
    !gradualVision && (ACUTE_VISION_CHANGE.test(affirmed) || (affirmedVision && MACULAR_DISTORTION.test(affirmed)));
  const plainVision = (affirmedVision || gradualVision) && !acuteVision;
  const medicationTied = MEDICATION_CONTEXT.test(text);
  const postOp = POST_OP.test(text) || POST_PROCEDURE.test(text);
  const eyePressure = EYE_PRESSURE.test(withoutDeniedSymptoms(text));
  const blood = BLOOD.test(text);
  const pain = PAIN.test(text);
  const discharge = DISCHARGE.test(text);
  const floaters = FLOATERS.test(text);
  const minor = MINOR_SYMPTOM.test(text);
  const nauseaVomitHalo = NAUSEA_OR_HALOS.test(withoutDeniedSymptoms(text));
  // v313: a relay is trusted for severity only after a question that asked
  // about severity, or a yes/no funnel question; not after the open
  // symptoms question (see `askedFor`).
  // #588 Codex P1: after the triage questions the relay is not trusted for
  // severity either; only the caller's own words ring.
  const relayTrusted =
    Boolean(req.callerWasAsked) &&
    req.askedFor !== 'symptoms_not_stated_by_caller' &&
    req.askedFor !== 'triage_first';
  const severe =
    Boolean(corr?.severityStated) ||
    (affirmedMatch(SEVERITY, text) && (!corr?.haveSpeech || relayTrusted));
  // v287: plain blur rings only with severity or suddenness; tied to a
  // medication it needs the CALLER's own word for it, never the model's relay.
  const visionChange =
    (acuteVision && !visionVetoed) ||
    (!administrative && plainVision && (medicationTied ? Boolean(corr?.severityStated) : severe));
  // Listed severe pain, on the model's words, counts under the same rule as
  // `severe`: the caller's own word when we heard them.
  const severePainListed =
    listed.severePain && (!corr?.haveSpeech || relayTrusted || Boolean(corr?.severityStated));
  // The list's afterProcedure phrases are what Wayne named; the gate's wider
  // post-op combination beside them is unchanged.
  const afterProcedureListed =
    postOp &&
    matchUrgentCategories(text, { procedureContext: true }).some(
      (m) => m.categoryId === 'worsening_after_surgery_or_injection',
    );
  // Wayne 2026-12-12: what rings on a vision claim alone, apart from every
  // other door, so the triage step below can ask before that claim pages.
  const hardAcuteBesideVision = listed.acute.some((m) => m.categoryId !== 'sudden_vision_loss_or_drop');
  const ringsOnVisionClaim = (hardAcute && !hardAcuteBesideVision) || visionChange || (urgentEvent && !visionVetoed);
  const ringsOtherwise =
    hardAcuteBesideVision ||
    severePainListed ||
    afterProcedureListed ||
    (postOp && (affirmedPain || affirmedDischarge || affirmedBlood || affirmedVision || eyePressure || (minor && severe))) ||
    (affirmedBlood && (affirmedPain || affirmedVision)) ||
    (floaters && (affirmedVision || severe)) ||
    (affirmedPain && (severe || nauseaVomitHalo)) ||
    (minor && severe) ||
    // ai-bridge #124: a listed emergency in the CALLER's own words rings
    // whatever routine subject the model wrote beside it (VA-94251).
    Boolean(corr?.urgentListStated) ||
    // v284: an acute event in the CALLER's own words (flashes, a curtain, a
    // chemical, an injury, severe pain) rings even when the model's reason
    // paraphrased it into something milder. Never beside an administrative
    // subject, the 08-11 "cannot see ... glasses" rule.
    (Boolean(corr?.acuteStated) && !visionVetoed);
  const rings = ringsOnVisionClaim || ringsOtherwise;
  /**
   * TRIAGE BEFORE THE ON-CALL PHONE RINGS (Wayne, 2026-12-12, VA-97207):
   * "have the agent ask follow up questions ... it should be able to do better
   * triaging than just handing things over on a word that was mentioned."
   *
   * Everything above that rings reads the MODEL's sentence. On VA-97207 the
   * caller said "a technician was supposed to call me back about a lack of
   * vision" and, asked sudden or gradual, answered with when they had CALLED
   * ("today, twice"); the model wrote "possible sudden vision loss" and the
   * list rang it. So when a record of the caller's speech exists and the
   * caller has not stated an emergency in their own words, the first
   * escalation is a set of triage questions, not a page. A caller who did
   * state one (a listed emergency, sudden, severe, total loss, a post-op
   * symptom, an eye emergency) still rings at once, as the Dec 11 caller
   * whose eye "ve todo negro" must.
   *
   * The second pass after those questions reads the caller's words again and
   * never the model's relay: still nothing stated is `triage_no_emergency`,
   * which files URGENT for the After Hours team. A second pass earned by
   * another funnel question keeps that question's own rule (a relayed
   * "severe" after the severity question), so it is not triaged again.
   */
  const triagePass = !req.callerWasAsked || req.askedFor === 'symptoms_not_stated_by_caller';
  if (
    acuteCorroborated &&
    ringsOnVisionClaim &&
    !ringsOtherwise &&
    corr?.haveSpeech &&
    !callerStatedEmergency(corr) &&
    (triagePass || req.askedFor === 'triage_first')
  ) {
    if (req.askedFor === 'triage_first') {
      return { allowed: false, code: 'triage_no_emergency', directive: TRIAGE_NO_EMERGENCY_DIRECTIVE };
    }
    return { allowed: false, code: 'triage_first', directive: TRIAGE_DIRECTIVE };
  }
  if (acuteCorroborated && rings) {
    return { allowed: true, basis: 'acute_clinical' };
  }

  // REFUSAL 1 — the agent could not do its job. File the ticket.
  if (hits(text, COMMUNICATION_FAILURE_TERMS) || callerType === 'patient_unresponsive') {
    return {
      allowed: false,
      code: 'communication_failure',
      directive:
        'Not being able to collect a detail is not an emergency, and this line does not transfer for it. ' +
        'Call create_ticket now with whatever you DID manage to get — a partial ticket reaches the right ' +
        'team, an unnecessary transfer wakes the on-call provider. Tell the caller their message is going ' +
        'to the team and someone will call them back.',
    };
  }

  // REFUSAL 2 — routine practice business dressed as urgent. v284: a NAMED
  // symptom after surgery beside a prescription word is post-surgical
  // trouble first; it gets the post-op question below, not this refusal.
  // Wayne 2026-12-06: a vision change told as gradual, with an ask to be
  // seen, is a routine appointment too.
  if ((administrative && !(postOp && minor)) || (gradualVision && !postOp && ROUTINE_VISIT_ASK.test(text))) {
    return {
      allowed: false,
      code: 'administrative_request',
      directive: ADMINISTRATIVE_DIRECTIVE,
    };
  }

  // REFUSAL 3 — the agent called this a provider call and the caller never
  // said so. Last, so an emergency the caller described still rings above,
  // and never when the CALLER described a symptom (see symptomStated). The
  // reason is the model's sentence, so a symptom in it proves nothing: a
  // model that writes "redness" into the reason of a caller who said only
  // "Operator." would otherwise skip this refusal and ring through
  // default-open (Codex P1, #353).
  if (providerUnstated && !callerDescribedSomething) {
    return {
      allowed: false,
      code: 'provider_not_stated_by_caller',
      directive:
        'The caller has not said they are a doctor, a nurse, or calling from a doctor\'s office, hospital, ER, ' +
        'lab or clinic, and this line transfers a provider call only when the caller says so. Asking for a ' +
        'doctor by name, or for an operator, does not make someone a provider. Ask ONE question: "Are you ' +
        'calling from a doctor\'s office, a hospital, a clinic or a laboratory, and which one?" If they name ' +
        'one — a laboratory reporting results counts — call escalate_to_human once more. If not, take their ' +
        'message.',
    };
  }

  /**
   * DEFAULT-CLOSED FOR A SYMPTOM THAT IS NOT ON THE URGENT LIST (operator
   * ruling 2026-11-30, options a, b, d, e and f). Everything that reaches
   * here named a symptom and none of the combinations that ring above. Each
   * refusal files an URGENT ticket for the After Hours team (the no-IVR
   * agent's fileRefusedEscalationTicket) and hands the agent ONE question; a
   * yes in the caller's own words re-opens the ring on the next call.
   *
   * They sit AFTER refusal 3 on purpose: an unstated provider with a minor
   * symptom still gets the provider question first, as on v99.
   */
  if (floaters) {
    return {
      allowed: false,
      code: 'floaters_only',
      directive:
        'Floaters on their own are not a transfer on this line; they file URGENT for the After Hours team. ' +
        'Ask ONE question: "Are you also seeing flashes of light, a curtain or shadow over part of your ' +
        'vision, or any loss of vision?" If they say yes to any of those, or say a shower of new floaters ' +
        'came on suddenly, call escalate_to_human once more with what they said, in their words. If not, ' +
        'take the message.',
    };
  }
  if (affirmedBlood) {
    return {
      allowed: false,
      code: 'blood_only',
      directive:
        'Blood or a red spot on the eye with no injury, pain or change in vision is not a transfer on this ' +
        'line; it files URGENT for the After Hours team. Ask ONE question: "Was there an injury, or do you ' +
        'have pain or any change in your vision?" If they say yes to any of those, call escalate_to_human ' +
        'once more with what they said, in their words. If not, take the message.',
    };
  }
  // v284: only a post-op call that NAMES a minor symptom is refused here. A
  // post-op call naming no symptom at all ("recent eye surgery with concerning
  // symptoms") is not positively classified, so it stays default-open below.
  if (postOp && minor) {
    return {
      allowed: false,
      code: 'post_op_minor_symptom',
      directive:
        'After surgery this line transfers for new pain, a change in vision or discharge. Redness, itching ' +
        'or swelling on their own file URGENT for the After Hours team. Ask ONE question: "Since the ' +
        'surgery, do you have new pain, a change in your vision, or discharge from the eye?" If they say ' +
        'yes to any of those, call escalate_to_human once more with what they said, in their words. If ' +
        'not, take the message.',
    };
  }
  if (pain || minor || plainVision) {
    return {
      allowed: false,
      code: 'symptom_not_severe',
      directive:
        'This symptom rings the on-call provider only when the caller calls it severe or says it came on ' +
        'suddenly; otherwise it files URGENT for the After Hours team. Ask ONE question: "Would you call ' +
        'it mild, moderate or severe?" (in Spanish: "¿Diría que es leve, moderado o fuerte?") If they say severe, or that it came on suddenly, call ' +
        'escalate_to_human once more with what they said, in their words. If not, take the message.',
    };
  }

  // Anything else goes through. Deliberate: a reason that names no symptom at
  // all, and an empty reason, stay default-open.
  return { allowed: true, basis: 'unclassified_default_open' };
}
