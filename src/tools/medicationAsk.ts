/**
 * A REFILL TAKEN ON ANOTHER LINE STILL NEEDS THE DRUG AND THE PHARMACY.
 *
 * The tech line's own tool asks for the medication and the pharmacy and puts
 * each on its own line (`file_tech_ticket`). The surgery and optical lines send
 * a medication request to Clinical Tech Support too (`detectCrossQueue`,
 * `opticalLineNeedFor`), but their tools had no field for either, so the agent
 * never asked. Over the 14 days to 2026-12-11, 81 medication tickets the
 * surgery and optical lines sent to Technicians named a pharmacy on 32 and a
 * drug on 9; the tech line's own refills name a pharmacy on about nine in ten.
 * VA-97198: "I need to give the new pharmacy information", filed without it.
 *
 * This is the tech tool's ask, carried to the lines that file into the same
 * queue. It is asked ONCE per call (`gateAttempts`), the way the office and
 * surgeon asks are: a caller who does not know the name is filed anyway, and
 * whatever the caller already said in the request is not asked again.
 */
import { fold } from './queueRouting';
import { gateRefusalsSoFar, noteGateRefusal } from './gateAttempts';
import { missing, type MissingFields } from './registry';
import { TECH_KEYTERMS } from '../config/techKeyterms';
import { isTwilioCallSid } from './callSid';

/** Clinical Tech Support, the medication queue. */
const TECH = 3;

/** The two fields, worded as `file_tech_ticket` words them. */
export const MEDICATION_FIELDS = {
  medication: {
    type: 'string',
    description: 'For a refill or prescription request: the medication by name, or "not known" if the caller cannot say.',
    askAs: 'Which medication is it?',
  },
  pharmacy: {
    type: 'string',
    description: 'For a refill or prescription request: the pharmacy name and cross-street or city, or "not known".',
    askAs: 'Which pharmacy should it go to?',
  },
} as const;

/**
 * Asks that a pharmacy has to act on: a refill, a renewal, running out, a new
 * or changed pharmacy, a prescription to send. A question ABOUT drops (how to
 * use them, a reaction) is not one, and is not asked for a pharmacy.
 */
const NEEDS_A_PHARMACY = new RegExp(
  [
    String.raw`\brefill\w*`,
    String.raw`\brenew\w*`,
    String.raw`\b(?:ran|run|running)\s+(?:out|low)\b`,
    String.raw`\bout\s+of\s+(?:\w+\s+){0,2}(?:drops|medication|medicine|prescription)`,
    String.raw`\bpharmac(?:y|ies)\b`,
    String.raw`\bfarmacia\b`,
    String.raw`\bprescription\s+(?:sent|to|for)\b`,
    String.raw`\bsend\w*\s+(?:\w+\s+){0,3}prescription`,
    String.raw`\bnew\s+prescription\b`,
    String.raw`\b(?:resurtir|surtir|renovar|renueven)\b`,
    String.raw`\bse\s+(?:me|le)\s+acab\w*`,
    String.raw`\breceta\b`,
  ].join('|'),
);

const GENERIC_TERMS = new Set(
  ['glaucoma drops', 'artificial tears', 'allergy drops', 'steroid drops', 'antibiotic drops', 'dry eye',
    'cvs', 'walgreens', 'rite aid', 'costco pharmacy', 'prescription refill', 'prior authorization'],
);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
/** A drug named by the tech line's transcriber list. */
const DRUG_NAMES = `(?:${TECH_KEYTERMS.map((k) => fold(k)).filter((k) => !GENERIC_TERMS.has(k)).map(escape).join('|')})`;
const A_DRUG_NAME = new RegExp(`\\b${DRUG_NAMES}\\b`);
/** A drug named only to be ruled out: "my other drops, not timolol" (Codex P2 on #587, round 3). */
const A_DRUG_REFUSED = new RegExp(
  String.raw`\b(?:not|don'?t|do\s+not|never|no\s+longer|instead\s+of|rather\s+than|ya\s+no|other\s+than)\b[^.,;?!]{0,20}\b` + DRUG_NAMES + String.raw`\b`,
);
/** A pharmacy named in the request itself. */
const PHARMACY_NAMES =
  String.raw`(?:cvs|walgreens?|rite\s*aid|costco|walmart|wal-mart|target|vons|ralphs|albertsons|stater|sav-?on|kaiser|optum\w*|express\s+scripts|caremark|mail[- ]order|amazon\s+pharmacy)`;
const A_PHARMACY_NAME = new RegExp(String.raw`\b${PHARMACY_NAMES}\b`);
/** A pharmacy named only to be turned down: "don't send it to CVS", "not Walgreens" (Codex P2, round 2). */
const A_PHARMACY_REFUSED = new RegExp(
  String.raw`\b(?:not|don'?t|do\s+not|never|no\s+longer|instead\s+of|rather\s+than|ya\s+no)\b[^.,;?!]{0,20}\b${PHARMACY_NAMES}\b`,
);

/**
 * A pharmacy CHANGE: a chain named here may be the one being left ("sent to a
 * new pharmacy because I no longer use CVS"), so it does not count as the
 * destination (Codex P2 on #587).
 */
const A_PHARMACY_CHANGE =
  /\b(?:new|different|another|other)\s+pharmac|\b(?:chang\w*|switch\w*|mov\w*|transfer\w*)\s+(?:\w+\s+){0,3}pharmac|\bno\s+longer\s+(?:use|go|going)\b|\b(?:somewhere|someplace)\s+else\b|\belsewhere\b|\bby\s+mistake\b|\bwrong\s+pharmac|\b(?:otra|nueva)\s+farmacia|\bcambiar\s+(?:\w+\s+){0,2}farmacia/;

/**
 * A refill being MOVED away from a named pharmacy ("transfer my refill from
 * CVS"): that pharmacy is the source, not the destination, unless another one
 * is named as where it goes ("from CVS to Walgreens"). A plain "my refill from
 * CVS" is where the caller fills it, and counts (Codex P2s on #587 and #589).
 */
const A_PHARMACY_SOURCE = new RegExp(
  String.raw`\b(?:transfer\w*|mov(?:e|ed|ing)|switch\w*|chang\w*)\b[^.?!]{0,40}\bfrom\s+(?:the\s+)?${PHARMACY_NAMES}\b`,
);
/** The destination of that same transfer: "from CVS to Walgreens", in one sentence (Codex P2 on #589, round 2). */
const A_PHARMACY_DESTINATION = new RegExp(
  String.raw`\bfrom\s+(?:the\s+)?${PHARMACY_NAMES}\b[^.?!]{0,30}\b(?:to|at)\s+(?:the\s+)?${PHARMACY_NAMES}\b`,
);

function given(value: string): boolean {
  return value.trim().length > 0;
}

/**
 * v330: "not known" BEFORE THE ASK IS NOT AN ANSWER. The optical agent fills
 * `pharmacy: "not known"` (or `medication`) on its first call without ever
 * asking, and a filled field skipped the one-time ask. Daybook 2026-12-14:
 * VA-97718, VA-97723 and VA-97782 filed "Pharmacy: not known" and VA-97792
 * "Medication: not known" with no question asked on the call. Until the
 * one-time ask has happened, a placeholder counts as missing; after it, it
 * files as the caller's "I don't know".
 */
const A_PLACEHOLDER =
  /\b(?:not\s+known|unknown|not\s+(?:yet\s+)?(?:given|specified|provided|stated|sure|asked|collected|obtained|confirmed)|to\s+be\s+(?:confirmed|determined)|tbd|n\/a|none|(?:does\s+not|doesn['’]?t|do\s+not|don['’]?t|did\s+not|didn['’]?t|can['’]?t|cannot)\s+(?:know|remember|recall|say)|no\s+(?:lo\s+)?(?:sabe|se|recuerda|recuerdo)|desconocid[oa]s?)\b/gi;
/**
 * Words that say only WHAT is unknown ("eye drops - name not known"). Any
 * other word left over is something the caller said ("latanoprost, dosage
 * unknown", "CVS on Main, phone not known"), so the field is an answer
 * (Codex P2 on #608).
 */
const SAYS_ONLY_WHAT_IS_UNKNOWN = new Set([
  'the', 'a', 'an', 'his', 'her', 'their', 'my', 'of', 'by', 'caller', 'patient', 'name', 'names', 'is', 'was',
  'eye', 'eyes', 'drop', 'drops', 'medication', 'medications', 'medicine', 'pharmacy', 'ointment',
  'prescription', 'prescribed', 'gotas', 'farmacia', 'medicamento', 'nombre', 'el', 'la', 'de',
  // Qualifiers of the unknown, not answers: "medication name and dosage
  // unknown", "pharmacy name not known by the caller yet" (Codex P2 on #608, round 2).
  'and', 'or', 'dosage', 'dose', 'strength', 'yet', 'still', 'exact', 'exactly', 'at', 'this', 'time', 'right', 'now',
  'store', 'location', 'address', 'phone', 'number', 'brand', 'type', 'kind', 'which', 'one', 'ones', 'either', 'both',
  'any', 'two', 'y', 'o', 'todavia', 'aun', 'who', 'he', 'she', 'they', 'it', 'i', 'lo', 'cual', 'ella', 'to', 'for', 'with', 'from', 'me', 'us', 'them', 'him',
  // What a possessive leaves once the apostrophe is gone ("patient's"; Codex P2 on #608, round 5).
  's',
  // Spanish articles and possessives (Codex P2 on #608, round 6).
  'los', 'las', 'del', 'al', 'su', 'sus', 'un', 'una', 'que', 'usa', 'paciente', 'medicina', 'pomada', 'receta', 'medicamentos', 'medicinas', 'recetas', 'farmacias', 'nombres',
]);

function onlyAPlaceholder(value: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(value)) return true;
  const v = fold(value);
  if (!v.match(A_PLACEHOLDER)) return false;
  const left = v.replace(A_PLACEHOLDER, ' ').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean);
  return left.every((w) => SAYS_ONLY_WHAT_IS_UNKNOWN.has(w));
}

/** A field that holds what the caller said, not a placeholder the agent filled. */
export function answered(value: string): boolean {
  return given(value) && !onlyAPlaceholder(value);
}

/**
 * The one-time ask, or null to file. Only for a request filed into Clinical
 * Tech Support that a pharmacy has to act on, and only for what is missing
 * from both the field and the caller's own words.
 */
export function medicationAskBeforeFiling(
  callSid: string | undefined,
  tool: string,
  input: { departmentId: number; text: string; medication: string; pharmacy: string },
): MissingFields | null {
  if (input.departmentId !== TECH) return null;
  // Without a real call id the once-only count cannot be kept, so asking
  // could refuse every retry: file instead (Codex P2 on #587, round 2).
  if (!isTwilioCallSid(callSid)) return null;
  const t = fold(input.text);
  if (!NEEDS_A_PHARMACY.test(t)) return null;
  const want: string[] = [];
  if (!answered(input.medication) && !(A_DRUG_NAME.test(t) && !A_DRUG_REFUSED.test(t))) want.push('medication');
  const pharmacyInWords = A_PHARMACY_NAME.test(t) && !A_PHARMACY_CHANGE.test(t) && !A_PHARMACY_REFUSED.test(t)
    && (!A_PHARMACY_SOURCE.test(t) || A_PHARMACY_DESTINATION.test(t));
  if (!answered(input.pharmacy) && !pharmacyInWords) want.push('pharmacy');
  if (want.length === 0) return null;
  if (gateRefusalsSoFar(callSid, tool, 'medication') >= 1) return null;
  noteGateRefusal(callSid, tool, 'medication');
  const first = want[0] === 'medication' ? MEDICATION_FIELDS.medication.askAs : MEDICATION_FIELDS.pharmacy.askAs;
  return missing(
    want,
    first,
    `Not filed yet. Ask one question at a time: ${want
      .map((f) => `"${MEDICATION_FIELDS[f as 'medication' | 'pharmacy'].askAs}"`)
      .join(', then ')}. Then call ${tool} again with the same fields plus ${want.join(' and ')}. ` +
      'Skip any of these the caller already told you on this call they do not know. ' +
      'If the caller does not know, pass "not known" and it files. Do not ask for anything else again.',
  );
}

/** The lines `file_tech_ticket` writes, for the description of a ticket filed into Technicians. */
export function medicationLines(departmentId: number, medication: string, pharmacy: string): string {
  if (departmentId !== TECH) return '';
  return [
    given(medication) ? `\n\nMedication: ${medication.trim()}` : '',
    given(pharmacy) ? `${given(medication) ? '\n' : '\n\n'}Pharmacy: ${pharmacy.trim()}` : '',
  ].join('');
}

/**
 * v343: A PHARMACY ON THE LINE IS ASKED WHICH MEDICATION.
 *
 * The tech line's prompt asks for the drug, but nothing held the agent to it
 * when the caller was the pharmacy itself (or a plan's prescription desk):
 * the agent filed "medication name not provided by the pharmacy" without ever
 * asking (VA-99634), and prior-authorization, clarification and coverage
 * calls went in with no drug at all. A pharmacy always has the drug in front
 * of it, and Technicians cannot work the ticket without it. 13 tech-line
 * tickets in the 14 days to 2026-12-17 (pharmacyDrugAsk20261218.test.ts).
 *
 * Only when the request OPENS with the pharmacy (or an RX advocate) as the one
 * calling, with nothing but pharmacy roles between it and "calling".
 * Asked ONCE per call, before filing, only when the medication field holds no
 * answer and the request names no drug. A caller who still cannot say files
 * with "not known", as `medicationAskBeforeFiling` does.
 */
/**
 * The pharmacy has to be the one calling, said where the request opens: the
 * agent writes "Walmart pharmacy calling ...", "A pharmacy is calling ...",
 * "Pharmacy technician from a specialty pharmacy calling ...". A pharmacy that
 * only comes up in the patient's story ("Patient received a call from CVS",
 * "she says the pharmacy keeps calling") is not the caller, so nothing said
 * by or about the patient may come first (Codex #624, rounds 1 to 3).
 */
const NOT_A_PHARMACY_SUBJECT = String.raw`(?:patient|patients|pt|caller|callers|she|he|they|i|her|his|their|my|wife|husband|son|daughter|mother|father|mom|dad)`;
const PHARMACY_NAME_WORDS =
  String.raw`(?:cvs|walgreens?|walmart|wal-mart|rite|aid|costco|target|vons|ralphs|albertsons|kaiser|optum|express|scripts|caremark|blinkrx|blink|rx|mail|order|mail-order|specialty|compounding|local|retail|hospital|independent|outpatient|pharmacy|pharmacist|technician|tech|from|a|an|the)`;
/**
 * At most one free word (a pharmacy's own name: "Bond", "Finleys"), then only
 * pharmacy-name words. A reporting clause ("Caller reports the pharmacy is
 * calling", "Patient says ...") cannot come first (Codex #624 r6).
 */
const OPENING = String.raw`^[^\p{L}\p{N}]*(?:(?!${NOT_A_PHARMACY_SUBJECT}\b)[\w'’-]+\s+)?(?:${PHARMACY_NAME_WORDS}\s+){0,5}?`;
/** A staff member's name, never a negation ("pharmacist not calling", Codex #624 r8). */
const A_NAME = String.raw`(?:\s+(?!(?:not|never|no|isn|isnt|wasn|wasnt|hasn|hasnt|didn|didnt|doesn|doesnt|won|wont|stopped)\b)[\w'’-]+)?`;
const PHARMACY_SAYS_IT_IS_CALLING =
  String.raw`(?:pharmac(?:y|ies)|pharmacist${A_NAME}|rx\s+advocate)` +
  String.raw`(?:\s+(?:staff|team|desk|department|line))?` +
  String.raw`(?:\s+(?:technician|tech|pharmacist|representative|rep)${A_NAME})?` +
  String.raw`(?:\s+(?:is|are|was))?(?:\s+(?:also|again|now|currently|back))?\s+calling\b`;
/** The pharmacy (or its staff) as the whole noun: not "a pharmacy customer". */
const PHARMACY_ROLE_ENDS =
  String.raw`(?:pharmacist|pharmacy(?:\s+(?:staff|technician|tech|representative|rep|team))?)` +
  String.raw`(?=\s*(?:[.,;:!?]|$)|\s+(?:about|regarding|calling|asking|on|for|with|who|and|to)\b)`;
const A_PHARMACY_CALLER = new RegExp(
  [
    // "Walmart pharmacy calling", "CVS Pharmacy pharmacist Sam calling", "RX Advocate calling",
    // "a pharmacy is calling". Only these words may stand between the pharmacy
    // and "calling", so "a pharmacy customer is calling" is not one (Codex #624 r4).
    String.raw`${OPENING}${PHARMACY_SAYS_IT_IS_CALLING}`,
    // "Calling from CVS pharmacy about ..."
    // The pharmacy ends the phrase: never "calling from the pharmacy parking lot" (Codex #624 r7).
    String.raw`${OPENING}calling\s+from\s+(?:${PHARMACY_NAME_WORDS}\s+|[\w'’-]+\s+(?=(?:${PHARMACY_NAME_WORDS}\s+)*pharmac)){0,4}${PHARMACY_ROLE_ENDS}`,
    // "The caller is a CVS pharmacist", "Caller is from the pharmacy about ...": the
    // pharmacy word must end the phrase, so "caller is a pharmacy customer" is not one (Codex #624 r5).
    // At the start only: never "Patient says the caller is a CVS pharmacist" (Codex #624 r7).
    String.raw`^[^\p{L}]*(?:the\s+)?caller\s+is\s+(?:a|an|the|from)\s+(?:\w+\s+){0,2}${PHARMACY_ROLE_ENDS}`,
    // "La farmacia esta llamando ..."
    String.raw`${OPENING}farmacia(?:\s+(?:esta|estan))?\s+llamando\b`,
  ].join('|'),
  'u',
);

/** True when the request says a pharmacy (or a plan's prescription desk) is the caller. */
export function aPharmacyIsCalling(text: string): boolean {
  return A_PHARMACY_CALLER.test(fold(text));
}

export const PHARMACY_DRUG_GATE = 'pharmacy_medication';

export function pharmacyCallerDrugAsk(
  callSid: string | undefined,
  tool: string,
  input: { departmentId: number; text: string; medication: string },
): MissingFields | null {
  if (input.departmentId !== TECH) return null;
  if (!isTwilioCallSid(callSid)) return null;
  const t = fold(input.text);
  if (!A_PHARMACY_CALLER.test(t)) return null;
  if (answered(input.medication)) return null;
  if (A_DRUG_NAME.test(t) && !A_DRUG_REFUSED.test(t)) return null;
  if (gateRefusalsSoFar(callSid, tool, PHARMACY_DRUG_GATE) >= 1) return null;
  if (gateRefusalsSoFar(callSid, tool, 'medication') >= 1) return null;
  noteGateRefusal(callSid, tool, PHARMACY_DRUG_GATE);
  return missing(
    ['medication'],
    MEDICATION_FIELDS.medication.askAs,
    `Not filed yet. The caller is a pharmacy, so they have the drug in front of them: ask "${MEDICATION_FIELDS.medication.askAs}" ` +
      `once, then call ${tool} again with the same fields plus medication. ` +
      'If they still cannot say, pass "not known" and it files. Do not ask for anything else again.',
  );
}
