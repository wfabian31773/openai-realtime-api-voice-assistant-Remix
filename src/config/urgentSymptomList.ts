/**
 * SIGNED OFF 2026-12-06 (providers, via Wayne, 9:23 PM PT): final. Edit phrases here only.
 *
 * THE ONE URGENT-SYMPTOM LIST (Wayne, 2026-12-06). What counts as an eye
 * emergency out of hours, in the words callers and the model use, kept as
 * data so it can be edited without touching logic. The after-hours gate (src/services/afterHoursEscalationGate.ts)
 * builds its acute regexes from this list; WHEN a phrase rings (refusal
 * order, the funnel questions, severity for pain, the floaters-alone and
 * blood-alone questions, the post-op minor-symptom funnel, provider and
 * records cases, denials) stays logic in the gate.
 *
 * NOT URGENT (Wayne, 2026-12-06): redness alone, after surgery or not, is in
 * no category here and must never be added. A vision change that came on
 * gradually or over time, where the caller wants an appointment, is a routine
 * appointment: see visionTiming below, read by the gate.
 *
 * PHRASE MINI-SYNTAX (compiled by compilePhrase, tested in the .test.ts):
 *   plain words        matched as whole words, any spacing or a comma between
 *   (a|b|c d)          one of the alternatives; an alternative may be words
 *   *N                 up to N other words here ("sudden *2 vision loss")
 *   word*              the word and anything it starts ("detach*" = detached)
 * Accents are optional both ways: "vision" also matches "visión", and
 * "químico" also matches "quimico". Lowercase only; no other symbols.
 */

import { affirmedMatch, withoutDeniedSymptoms } from '../services/symptomDenial';

export const URGENT_LIST_STATUS = {
  signoff: 'signed_off',
  signedOffBy: 'providers via Wayne',
  signedOffOn: '2026-12-06',
  decidedBy: 'Wayne 2026-12-06',
  version: 1,
} as const;

/**
 * What a non-transfer line files for an urgent symptom hit: After Hours
 * department 8, type 34, reason 159, priority urgent, via the legacy
 * create-ticket explicit triple. Reason 159 is Wayne's decision (2026-12-06
 * 7:39 PM PT) for the lines that cannot transfer, so the On-Call team sees
 * these as its own; one line to change if that is revisited. NOT for
 * submit-ticket (a hinted 159 is refused there) and not the failed-transfer
 * fallback (urgentFallbackTicketParams). No assignee: ticketing rule 39
 * assigns After Hours type 34 by type.
 */
export const URGENT_NON_TRANSFER_FILING = {
  departmentId: 8,
  requestTypeId: 34,
  requestReasonId: 159,
  priority: 'urgent',
} as const;

export type UrgentCategoryId =
  | 'sudden_vision_loss_or_drop'
  | 'cannot_open_eyes_pain_or_irritation'
  | 'severe_eye_pain'
  | 'new_flashes_floater_shower_or_curtain'
  | 'chemical_splash_or_eye_injury'
  | 'worsening_after_surgery_or_injection';

export interface UrgentCategory {
  id: UrgentCategoryId;
  label: string;
  description: string;
  phrases: readonly string[];
  /** afterProcedure phrases count only when the text says an operation or procedure happened. */
  kind: 'standalone' | 'afterProcedure';
  /** The After Hours type-34 pair a ticket for this category carries (src/tools/afterHoursTaxonomy.ts). */
  reason: { requestTypeId: 34; requestReasonId: number };
  /**
   * A negator in the few words before the phrase denies it ("I don't have
   * severe eye pain"). Only where the phrase itself is the severity: on the
   * other categories an unpunctuated "No I got hit in the eye" must still count.
   */
  negatorBeforeDenies?: true;
}

/**
 * Wayne's list, in his order. Six ids: his flashes, floaters and curtain item
 * is one category (one reason, 165, Retinal Detachment Symptoms).
 */
export const URGENT_CATEGORIES: readonly UrgentCategory[] = [
  {
    id: 'sudden_vision_loss_or_drop',
    label: 'Sudden loss or drop in vision',
    description: 'A SUDDEN loss, drop, decrease or change in vision, or going blind. Gradual change is routine.',
    kind: 'standalone',
    reason: { requestTypeId: 34, requestReasonId: 161 },
    phrases: [
      '(sudden|suddenly|complete|total) *2 (vision|sight|eyesight) (loss|change|changes|drop|decrease|decline)',
      '(sudden|suddenly) *1 (drop|decrease|decline|loss|change|worsening) (in|of) *1 (vision|sight|eyesight)',
      '(vision|sight|eyesight) *1 (suddenly|all of a sudden) (dropped|decreased|declined|went|got worse|worsened|changed|is gone)',
      '(suddenly|all of a sudden) *2 (vision|sight|eyesight) (dropped|decreased|declined|went|got worse|worsened|is gone)',
      '(vision|sight|eyesight) *1 (dropped|decreased|declined|got worse|worsened|changed|went blurry|went dark) (suddenly|all of a sudden)',
      '(vision|sight|eyesight) *2 (suddenly|all of a sudden) *1 (blurry|blurred|blurrier|dim|dark|cloudy|foggy)',
      '(cannot|can\'t|can not) *2 see *2 eye*',
      '(vision|sight) loss*',
      '(lost|losing) (vision|sight)',
      'went blind',
      'sudden blur*',
      'perdida de (vision|vista)',
      'perdi la vista',
      '(vision|vista) *1 (bajo|disminuyo|empeoro) de repente',
      'de repente *2 (no veo|no puedo ver)',
    ],
  },
  {
    id: 'cannot_open_eyes_pain_or_irritation',
    label: 'Cannot open the eyes (pain or irritation)',
    description: 'Cannot open the eye(s), or they are too painful, irritated or swollen to open, or stuck shut.',
    kind: 'standalone',
    reason: { requestTypeId: 34, requestReasonId: 163 },
    phrases: [
      '(cannot|can\'t|can not) *2 open *2 eye*',
      '(unable to|couldn\'t|could not) *1 open *2 eye*',
      'too *1 (painful|irritated|swollen|sore|inflamed) to open',
      'too *1 (painful|irritated|swollen|sore|inflamed) for me to open',
      '(eye|eyes) *6 (cannot|can\'t|can not|couldn\'t|could not|unable to) open (it|them)',
      '(swollen|glued|stuck) *1 shut',
      'no (puedo|puede) abrir *2 ojo*',
    ],
  },
  {
    id: 'severe_eye_pain',
    label: 'Severe eye pain',
    description: 'Eye pain the caller calls severe. Plain "pain" is not on this list; the gate asks how bad it is.',
    kind: 'standalone',
    reason: { requestTypeId: 34, requestReasonId: 163 },
    negatorBeforeDenies: true,
    phrases: [
      '(severe|sharp|sudden|worst|terrible|excruciating|unbearable) *2 pain',
      // Severity told after the pain; no free gap, so "the pain is not severe" stays out.
      'pain (is|was|feels|that is|has been|got|is getting) (severe|terrible|intense)',
      'pain (is|was|feels|that is|has been|got|is getting) (really|very|so|extremely) (severe|terrible|intense)',
      'intense pain',
      'excruciating',
      'unbearable',
      'dolor (severo|insoportable)',
      'no aguanto *1 dolor',
    ],
  },
  {
    id: 'new_flashes_floater_shower_or_curtain',
    label: 'New flashes, a shower of floaters, or a curtain or shadow',
    description:
      'Flashes of light; a shower, burst or sudden dark floater; floaters with a tear or detachment; a curtain, ' +
      'shadow, veil or dark spot over the vision. "New floaters" alone is the floaters question, not this.',
    kind: 'standalone',
    reason: { requestTypeId: 34, requestReasonId: 165 },
    phrases: [
      'flash*',
      'destello*',
      '(sudden|suddenly|dark|big|large) *1 (floater|floaters)',
      '(shower|lots|bunch|burst) of *1 (floater|floaters)',
      '(floater|floaters) *8 (tear|torn|detach*)',
      'retina* (tear|torn|detach*)',
      'tear in (my|the|his|her|their) retina*',
      'detach*',
      'desprendimiento*',
      'curtain*',
      'cortina*',
      '(shadow|veil|shade) (over|across)',
      'sombra',
      '(dark|black) spot*',
      'lluvia de moscas volantes',
    ],
  },
  {
    id: 'chemical_splash_or_eye_injury',
    label: 'Chemical splash or eye injury',
    description: 'A chemical or splash in the eye, a burn, a foreign body, or a blow or injury to the eye.',
    kind: 'standalone',
    reason: { requestTypeId: 34, requestReasonId: 162 },
    phrases: [
      'chemical*',
      'splash*',
      'burn*',
      'foreign body',
      'something in my eye*',
      'hit in (the|my) eye*',
      '(injury|injured|injuries)',
      'trauma*',
      'quimico*',
      'golpe en (el|mi) ojo*',
    ],
  },
  {
    id: 'worsening_after_surgery_or_injection',
    label: 'Worsening after surgery, an injection, laser or a procedure',
    description:
      'After an operation or procedure: new or worsening pain, a new or worsening change in vision, discharge or ' +
      'bleeding. Redness alone is not urgent.',
    kind: 'afterProcedure',
    reason: { requestTypeId: 34, requestReasonId: 160 },
    phrases: [
      'new pain',
      '(more|worse|worsening|increasing) pain',
      'pain *2 (getting|got|gotten) worse',
      '(pain|hurts|hurting|aches) *2 (worse|worsening|increasing|more)',
      'change in *1 (vision|sight)',
      '(vision|sight) *2 changed',
      '(vision|sight) *2 (getting|got|gotten) worse',
      '(vision|sight) *2 (worse|worsening|blurrier|darker|dimmer|cloudier)',
      'discharge',
      'pus',
      'bleed*',
      'dolor nuevo',
      'mas dolor',
      'secrecion',
      '(sangre|sangrado|sangrando)',
      '(vision|vista) *1 (empeoro|empeorando|empeorado)',
    ],
  },
];

// ---------------------------------------------------------------------------
// The compiler for the mini-syntax above. Logic, not data: edit phrases above.

const LETTER = "a-z0-9'\\u00e0-\\u00ff";
const SEP = '[\\s,]+';
const GAP_WORD = `[^\\s.!?,]+${SEP}`;
const FOLD: Record<string, string> = {
  a: '[aáà]', á: '[aáà]', e: '[eéè]', é: '[eéè]', i: '[iíì]', í: '[iíì]',
  o: '[oóò]', ó: '[oóò]', u: '[uúü]', ú: '[uúü]', ü: '[uúü]', n: '[nñ]', ñ: '[nñ]',
};

function compileWord(word: string): string {
  const stem = word.endsWith('*');
  const base = stem ? word.slice(0, -1) : word;
  if (!/^[a-z0-9'.à-ÿ-]+$/.test(base)) throw new Error(`urgentSymptomList: bad word "${word}"`);
  const body = [...base].map((ch) => FOLD[ch] ?? ch.replace(/[.\-]/g, '\\$&')).join('');
  return stem ? `${body}[${LETTER}]*` : body;
}

function compileWords(words: string): string {
  return words.trim().split(/\s+/).map(compileWord).join(SEP);
}

/** Split on spaces that are not inside parentheses. */
function tokens(phrase: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of phrase) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (depth < 0 || depth > 1) throw new Error(`urgentSymptomList: bad parentheses in "${phrase}"`);
    if (ch === ' ' && depth === 0) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (depth !== 0) throw new Error(`urgentSymptomList: bad parentheses in "${phrase}"`);
  if (cur) out.push(cur);
  return out;
}

/** One phrase of the mini-syntax to a RegExp. Throws on anything it does not know. */
export function compilePhrase(phrase: string): RegExp {
  if (phrase !== phrase.toLowerCase()) throw new Error(`urgentSymptomList: phrase must be lowercase: "${phrase}"`);
  const toks = tokens(phrase);
  if (toks.length === 0) throw new Error('urgentSymptomList: empty phrase');
  const parts: string[] = [];
  toks.forEach((tok, i) => {
    const gap = /^\*(\d)$/.exec(tok);
    if (gap) {
      if (i === 0 || i === toks.length - 1) throw new Error(`urgentSymptomList: a gap cannot start or end "${phrase}"`);
      parts.push(`(?:${GAP_WORD}){0,${gap[1]}}`);
      return;
    }
    const alts = /^\((.+)\)$/.exec(tok);
    const body = alts ? `(?:${alts[1].split('|').map(compileWords).join('|')})` : compileWord(tok);
    parts.push(i < toks.length - 1 ? `${body}${SEP}` : body);
  });
  return new RegExp(`(?<![${LETTER}])${parts.join('')}(?![a-z0-9\\u00e0-\\u00ff])`);
}

/** Every category's phrases, compiled once. */
export const URGENT_CATEGORY_REGEXES: ReadonlyArray<{ id: UrgentCategoryId; regexes: readonly RegExp[] }> =
  URGENT_CATEGORIES.map((c) => ({ id: c.id, regexes: c.phrases.map(compilePhrase) }));

/** All phrases of all categories, for "does this text name anything on the list at all". */
export const URGENT_PHRASE_REGEXES: readonly RegExp[] = URGENT_CATEGORY_REGEXES.flatMap((c) => c.regexes);

export interface UrgentMatch {
  categoryId: UrgentCategoryId;
  phrase: string;
}

const norm = (s: string) => ` ${s.replace(/[’‘]/g, "'").toLowerCase().replace(/\s+/g, ' ')} `;

/**
 * The categories this text names, one match per category, in list order.
 * Denial-aware: "no vision loss" and "no flashes" do not match (the gate's
 * own denial reading). afterProcedure categories match only when the caller
 * of this function has established procedure context.
 */
export function matchUrgentCategories(text: string, opts: { procedureContext?: boolean } = {}): UrgentMatch[] {
  const raw = norm(text);
  const affirmed = withoutDeniedSymptoms(raw);
  const out: UrgentMatch[] = [];
  URGENT_CATEGORIES.forEach((c, ci) => {
    if (c.kind === 'afterProcedure' && !opts.procedureContext) return;
    const regexes = URGENT_CATEGORY_REGEXES[ci].regexes;
    const at = regexes.findIndex((re) => re.test(affirmed) && (!c.negatorBeforeDenies || affirmedMatch(re, affirmed)));
    if (at >= 0) out.push({ categoryId: c.id, phrase: c.phrases[at] });
  });
  return out;
}

/** The type-34 pair for a set of matches: the first category's, else 551 (urgent, symptom not specified). */
export function urgentReasonFor(matches: readonly UrgentMatch[]): { requestTypeId: 34; requestReasonId: number } {
  const first = matches.length ? URGENT_CATEGORIES.find((c) => c.id === matches[0].categoryId) : undefined;
  return first ? { ...first.reason } : { requestTypeId: 34, requestReasonId: 551 };
}

// ---------------------------------------------------------------------------
// SUDDEN OR OVER TIME (Wayne, 2026-12-06): the key distinction for a vision
// change. Sudden is urgent; gradual with an appointment ask is routine;
// unclear is for the agent to ask.

const SUDDEN_MARKER =
  /(?<![a-z])(?:sudden(?:ly)?|all of a sudden|out of nowhere|overnight|this morning|just now|(?:an|one|a few|a couple of|two|three|\d+) hours? ago|de repente|de golpe|repentin\w*)(?![a-z])/;
const GRADUAL_MARKER =
  /(?<![a-z])(?:gradual(?:ly)?|slowly|over time|over (?:the )?(?:(?:last|past) )?(?:few |several |couple (?:of )?|many )?(?:weeks|months|years)|for (?:weeks|months|years)|(?:getting|gotten|been getting) (?:\w+ )?worse|worse and worse|poco a poco|con el tiempo|lentamente|desde hace (?:semanas|meses|a[nñ]os))(?![a-z])/;
const VISION_WORD = /(?<![a-z])(?:vision|sight|eyesight|see|seeing|blind|blurr?\w*|visi[oó]n|vista|veo|ver)(?![a-z])/;
/**
 * A vision change told as worsening ("has been getting worse"), for the line
 * detector's sudden-or-gradual question. Not urgent by itself: timing decides.
 */
export const VISION_WORSENING =
  /(?<![a-z])(?:vision|sight|eyesight)\s+(?:[a-z']+\s+){0,3}(?:worse|worsen\w*|blurrier|dimmer|darker|cloudier)(?![a-z])/;
/** A gradual marker counts only in a clause about vision: "vision loss, diabetic for years" is not gradual. */
const CLAUSE_BREAK = /[.;!?,]|(?<![a-z])(?:and|but|y|pero)(?![a-z])/;

/**
 * A sudden marker counts only where it times the vision event (review E #12):
 * a clause about the vision, an onset told with "it" ("it came on this
 * morning", "this morning it went dark"), waking or noticing, or a bare answer
 * ("suddenly"). "I called this morning to book an appointment" times the call.
 */
const ONSET_CLAUSE = /(?<![a-z'])(?:it|it's|that|eso|fue|woke|wake|waking|noticed|notice|started|began|happened)(?![a-z'])/;
const BARE_ANSWER = /^(?:\s|yes|yeah|no|it|was|very|really|pretty|quite|um|uh|s[ií]|fue)*$/;
const SUDDEN_MARKER_ALL = new RegExp(SUDDEN_MARKER.source, 'g');

function timesTheVision(clause: string): boolean {
  if (VISION_WORD.test(clause)) return true;
  const rest = clause.replace(SUDDEN_MARKER_ALL, ' ');
  return ONSET_CLAUSE.test(rest) || BARE_ANSWER.test(rest);
}

export function visionTiming(text: string): 'sudden' | 'gradual' | 'unclear' {
  const clauses = norm(text).split(CLAUSE_BREAK).map((c) => ` ${c} `);
  const gradualIn = (c: string) => VISION_WORD.test(c) && GRADUAL_MARKER.test(c);
  // A clause that is both ("getting worse since this morning") does not
  // decide it: unclear, so the agent asks (Wayne: when unclear, ask).
  const sudden = clauses.some((c) => affirmedMatch(SUDDEN_MARKER, c) && timesTheVision(c) && !gradualIn(c));
  if (sudden) return 'sudden';
  const mixed = clauses.some((c) => affirmedMatch(SUDDEN_MARKER, c) && gradualIn(c));
  if (mixed) return 'unclear';
  return clauses.some(gradualIn) ? 'gradual' : 'unclear';
}
