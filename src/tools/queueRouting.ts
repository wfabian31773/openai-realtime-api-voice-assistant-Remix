import { correctSurgeryIntake, hasClinicalComplaint, isSurgeryRequest } from './requestClassification';
import { SCHEDULING } from '../../shared/scheduling-cues';
import { SURGERY_SCHEDULING_CUES } from './surgeryTaxonomy';
import { TECH_KEYTERMS } from '../config/techKeyterms';
import { matchUrgentCategories } from '../config/urgentSymptomList';
import { recordsRedirectFor } from './recordsAsk';

export { SCHEDULING, type SchedulingCue } from '../../shared/scheduling-cues';

/**
 * A caller who pressed the wrong option is not the caller's problem.
 *
 * OPERATOR RULING, 2026-08-13:
 *
 *   "These are specific queues that are being forwarded. But if someone calls
 *    and they press two for medication refill, and it's an optical question, we
 *    can't just tell the patient call back, call the wrong extension. We have to
 *    have a process where it goes to the appropriate department, which in this
 *    case obviously is optical. And anything that's schedule related that comes
 *    through any of these should go to the HVA hub."
 *
 * Each queue agent knows its own subject because of the line that rang. That is
 * what keeps its prompt small, and it is right almost all of the time — but
 * "almost all" over 9,288 tickets a quarter is a lot of patients told to hang up
 * and dial again. Department 3's own data already shows it: "assistance with
 * eyeglass prescription selection" and "request to schedule an eye exam" are
 * sitting in the medication queue today.
 *
 * So a queue tool files into ITS OWN department unless the caller's words
 * clearly belong to another one, and then it files there instead. The patient is
 * never asked to call back, and the receiving team gets a ticket that says how
 * it arrived.
 *
 * WHAT THIS IS NOT
 *
 * It is not a general classifier and it must not become one. Its job is to catch
 * the OBVIOUS misroute — glasses on the medication line, an appointment request
 * on any line — and to stay silent otherwise, because the line that rang is
 * better evidence than a keyword. When it is unsure it returns null and the
 * home queue keeps the call.
 */

export interface QueueRedirect {
  departmentId: number;
  departmentName: string;
  requestTypeId: number;
  requestReasonId: number;
  requestReason: string;
  /** One line for the description, so the receiving team knows how it arrived. */
  note: string;
}

/** Departments a queue call can legitimately be redirected into. */
const OPTICAL = 1;
const SURGERY = 2;
const TECH = 3;
const HVA_HUB = 9;
/**
 * Medical Records: a home department, and since v313 a destination for one
 * class of request, a RECORDS ASK (`recordsAsk.ts`).
 *
 * Until v313 nothing redirected INTO it: "can I get a copy of my records" on
 * the optical line was left for the optician to pass along. VA-95120
 * (2026-12-08) showed what that costs: a provider office's records request
 * filed to Optical Support, moved by hand to the HVA Hub, then by hand again
 * to Medical Records. Over 30 days staff moved 91 voice tickets into Medical
 * Records from another queue. See the records rule in `detectCrossQueue`.
 *
 * Records requests also constantly name
 * another department's subject — "the notes from the surgery I had on 7/30",
 * "a copy of my glasses prescription" — and without a guard those would be
 * dragged off the records queue by the surgery and optical cues below.
 */
const MEDICAL_RECORDS = 16;
/** PCP Support files records requests on its own path (pcpAgent, R-008). */
const PCP_SUPPORT = 18;

/**
 * What a records request sounds like. Used ONLY to keep such a request on the
 * records line, never to route one there.
 */
const RECORDS_CUES = [
  // Deliberately broad, and safe because it is CONSULTED ONLY when the call
  // arrived on the records line. On that line a document word is the default
  // reading — "the notes from the surgery she had on 7/30" is a records
  // request, not a surgery one. It is still specific enough that a genuine
  // optical request reaching this line ("my glasses broke") routes onward, as
  // the operator's ruling requires.
  'record', 'chart', 'note', 'report', 'documentation',
  'copy of', 'copies of', 'release of information',
  'expediente', 'historial', 'copia', 'copias', 'informe',
];

/**
 * Sub-specialties the practice actually schedules separately. A caller naming
 * one of these is not asking for a routine exam.
 */
export const SPECIALIST_CUES = [
  'cornea specialist', 'retina specialist', 'glaucoma specialist',
  'oculoplastic', 'oculoplastics', 'neuro-ophthalm', 'neuro ophthalm',
  'pediatric optometrist', 'pediatric ophthalm', 'peds',
  'see a specialist', 'specialist consult', 'specialist appointment',
  'referral appointment', 'referred to', 'was referred', 'referral from my',
  'cataract consult', 'cataract evaluation', 'consult for my cataract',
  'low vision', 'uveitis',
  'especialista', 'consulta con especialista',
];

/**
 * Optical, which is glasses and contacts as OBJECTS — the frames, the lenses,
 * the prescription for them, collecting them.
 *
 * Deliberately narrow; this is about the eyewear itself. "Contact lens
 * prescription renewal" is a Tech Support reason (157) and stays there on every
 * line but the medication line, where v202's contact-lens rule below sends it to
 * Optical (staff moved all 11 such tech-line tickets there in 14 days).
 */
const OPTICAL_CUES = [
  'glasses', 'eyeglass', 'eye glasses', 'spectacles', 'frames', 'frame',
  'lenses ready', 'new lenses', 'bifocal', 'progressive', 'reading glasses',
  'sunglasses', 'my glasses are', 'pick up my glasses', 'lentes', 'gafas', 'armazon', 'armazón',
];

/**
 * Surgery, when the words are unmistakably about an operation.
 *
 * Exported for the same reason `SCHEDULING` and `SPECIALIST_CUES` are: so the
 * invariant `OPERATION_CUES` claims about it — a strict subset, differing by
 * exactly the facility words — can be asserted rather than trusted.
 */
export const SURGERY_CUES = [
  'my surgery', 'the surgery', 'cataract surgery', 'lasik', 'surgery date',
  'surgery center', 'pre-op', 'post-op', 'operation', 'cirugía', 'cirugia',
];

/**
 * Medication, which belongs to Clinical Tech Support.
 *
 * SPLIT ON PURPOSE. "Prescription" means a drug on this line and a pair of
 * glasses on the optical one — "assistance with eyeglass prescription
 * selection" is a real department 3 ticket today, and treating that word as a
 * medication signal kept it in the medication queue.
 *
 * So the ambiguous words identify a medication call, but they do NOT hold a
 * call against a clearer signal from another queue. Only the unambiguous ones
 * do that.
 */
const TECH_CUES_STRONG = [
  // 'medicine' as well as 'medication' — a real PCP transcript read "I want
  // the refer some my eye doctor medicine" and matched nothing, because the
  // list had the clinical word and not the ordinary one. Patients say
  // medicine; charts say medication.
  'refill', 'pharmacy', 'medication', 'medicine', 'eye drop', 'eyedrop',
  'prior auth', 'medicamento', 'medicina', 'farmacia', 'gotas',
];
const TECH_CUES_AMBIGUOUS = ['prescription', 'receta', 'rx'];
const TECH_CUES = [...TECH_CUES_STRONG, ...TECH_CUES_AMBIGUOUS];

/**
 * v202 — REQUESTS FILE WHERE STAFF WORK THEM. Operator, 2026-11-11: "We're
 * doing more transferring of tickets than anything else … Staff are working
 * too hard chasing down the right person for the tickets." Measured over the
 * fourteen Pacific days 2026-10-28..11-10, agent tickets on the queue lanes,
 * the router below run over each ticket's own description and checked
 * against where staff moved it. Four gaps, each fixed where its decision is
 * made:
 *
 *   1. THE OPERATION WORD ON THE SURGERY LINE (`namesAnOperation`).
 *      `SURGERY_CUES` lists phrases ("my surgery", "the surgery") and not the
 *      word, so "Patient's surgery is Monday … the drops have not arrived" and
 *      "Surgery was cancelled, when will it be rescheduled" matched nothing:
 *      the first went to Technicians as a medication request and the second
 *      to the HVA Hub as a reschedule, against this file's own rule that a
 *      request naming its home subject stays home and the operator's
 *      "surgery is an exception to that hva hub rule". 42 such tickets in 14
 *      days; staff moved 24 back to Surgery Coordination.
 *   2. A ROUTINE VISIT ASKED ABOUT ON THE SURGERY LINE (`asksAboutARoutineVisit`).
 *      "Will my eyes be dilated at tomorrow's appointment", "what is the visit
 *      tomorrow for", "new patient wants an appointment": no operation, no
 *      scheduling cue, so the surgery coordinators got them and moved 160 of
 *      839 surgery-line tickets to the Hub in the window.
 *   3. CONTACT LENSES ON THE MEDICATION LINE (`CONTACT_LENS`). Staff moved
 *      every one of the 11 tech-line contact-lens tickets in the window to
 *      Optical, renewals of the lens prescription included.
 *   4. AN EYE EXAM THAT ALREADY HAPPENED (`examAlreadyHappened`). "A copy of
 *      my glasses prescription from my eye exam" fired the `eye exam`
 *      scheduling cue and went to the Hub; it is an optical request.
 *
 * Each is gated on the line that took the call, so PCP (department 18), the
 * records line and the HVA Hub read this file exactly as before.
 */
const SURGERY_DENIAL =
  /\b(?:not|no)\s+(?:(?:about|for|a|an|the|my|any|need|want|planning|to|have|having|undergo|cataract|eye|specific|scheduled)\s+)*(?:surgery|surgeries|surgical|operations?|procedures?)\b/g;
const OPERATION_WORD =
  /\b(?:surgery|surgeries|surgical|operations?|lasik|prk|pre[-\s]?op(?:erative)?|post[-\s]?op(?:erative)?|procedures?|cirugias?|operacion(?:es)?)\b/;

/**
 * Does the request name an operation — the WORD, not a phrase, and not in a
 * denial ("no surgery date", "not about surgery")? Read on the surgery line
 * to keep a request HOME, and on the optical line only alongside its own
 * guards; never to send a tech-line request anywhere.
 */
export function namesAnOperation(text: string): boolean {
  return OPERATION_WORD.test(fold(text).replace(SURGERY_DENIAL, ' '));
}

/**
 * v307 (VA-95626, Dec 9 2026): on the optical line the bare word "procedure"
 * sent "what exam or procedure will be done at today's visit" to Surgery,
 * filed on the optometrist. A procedure counts there only when its sentence
 * names an operation kind ("cataract", "laser", "YAG", "surgical", a surgeon:
 * VA-93760's "procedure question for a cataract" stays Surgery's); every
 * other operation word counts as before.
 */
const OPERATION_KIND =
  /\b(?:surg\w*|laser|cataracts?|retina\w*|yag|lasik|prk|glaucoma|eyelid|oculoplastic|cornea\w*|implants?|injections?|catarata\w*)\b/;
export function namesAnOperationBeyondProcedure(text: string): boolean {
  const t = fold(text).replace(SURGERY_DENIAL, ' ');
  if (t.split(/[.;!?]/).some((c) => /\bprocedures?\b/.test(c) && OPERATION_KIND.test(c))) return true;
  return OPERATION_WORD.test(t.replace(/\bprocedures?\b/g, ' '));
}

/** A visit, an appointment or an exam, by name. */
const VISIT_WORD =
  /\b(?:appointments?|appts?|visits?|check[- ]?ups?|exams?|examinations?|new patient|first[- ]time patient|citas?)\b/;
/**
 * TODAY'S visit stays where it lands. On the surgery line staff left 7 of the
 * 10 same-day visit questions in Surgery Coordination (running late, cancel
 * this afternoon's, what is today's for), so the rule leaves them alone; the
 * after-hours line has its own same-day ruling.
 */
const SAME_DAY_WORDS =
  /\b(?:today|tonight|this morning|this afternoon|hoy|esta manana)\b|\b(?:running late|run late|be late|late for|arrived late|on (?:my|our|his|her|their) way|outside the (?:office|building|clinic))\b/;
const NO_SURGEON = /\b(?:no|not|without)\s+(?:(?:a|any|specific|particular|preferred)\s+)*surgeons?\b/g;
const BIOPSY_OR_OPERATIVE = /\b(?:biops(?:y|ies)|preoperative|postoperative|pre-operative|post-operative)\b/;

/**
 * A question about a routine visit, taken on the surgery line: names a visit,
 * names no operation (the denial-aware word above AND the surgery taxonomy's
 * own procedure boxes, so "cataract" and a named procedure still stay), no
 * surgeon the caller named, no clinical complaint, and not today's visit.
 */
export function asksAboutARoutineVisit(text: string): boolean {
  const t = fold(text).replace(NO_SURGEON, ' ');
  if (!VISIT_WORD.test(t)) return false;
  if (namesAProcedure(text) || BIOPSY_OR_OPERATIVE.test(t)) return false;
  if (/\bsurgeons?\b/.test(t) || hasClinicalComplaint(text)) return false;
  // v205: "a copy of the visit notes", "the report from her last eye visit".
  // The visit is where a document came from, not a visit being asked about
  // (Codex P2 on #450, round 3, now taken).
  if (everyVisitIsADocumentsSource(t)) return false;
  return !SAME_DAY_WORDS.test(t);
}

/**
 * v240 — A NEW PATIENT ASKING FOR A CONSULT IS ASKING FOR AN APPOINTMENT.
 *
 * `asksAboutARoutineVisit` leaves any request that names an operation where it
 * lands, which is right for a patient whose surgery is being arranged: that is
 * coordinator work (standing instruction 10, "surgery is an exception to that
 * hva hub rule"). A NEW patient has no surgery to arrange. "New patient wants
 * an appointment for cataract surgery" is a first visit, a consult the HVA Hub
 * books, and the surgery comes after it. Over the 14 days to 2026-11-14 staff
 * moved 13 of the 18 surgery-line tickets of that shape to the Hub, 3 to
 * Technicians and left 2 in Surgery; an existing patient scheduling surgery
 * stayed in Surgery on 41 of 52.
 *
 * So, on the surgery line only: the request names a new or first-time patient
 * (not denied), asks for a visit (an appointment, a consult, an evaluation, or
 * to schedule, book or set one up), and names no booked surgery (no surgery
 * date the caller gave, no appointment already held), nothing for today, no
 * change to an existing appointment, and no clinical complaint. A request
 * that only asks a price, an insurance or a status question is not this rule's.
 *
 * The ask must be AFFIRMATIVE (github-actions review of #486, two rounds): a
 * booking verb ("schedule", "book", "set up"), or an asking word followed
 * closely by the visit ("wants an appointment", "requesting a consultation",
 * "would like to make an appointment", "wants to be seen"). A visit noun alone
 * is not an ask, so "asking how much a consultation costs" stays where it
 * lands. Every one of the 19 tickets this rule moves in the corpus asks this
 * way. And three things veto it outright, whatever else the request says: a
 * pre-op or post-op visit (a surgery is already set), an operation already
 * scheduled, booked or set ("surgery scheduled for Monday"), and any word that
 * acts on an appointment already held (cancel, reschedule, postpone, confirm),
 * because the shared SCHEDULING cues are first-person and miss "calling to
 * cancel her consultation".
 */
const NEW_PATIENT_DENIED =
  /\b(?:not|no|never|isn['’]t|wasn['’]t)\s+(?:been\s+)?(?:an?\s+)?(?:new|first[- ]time)\s+patients?\b|\bno\s+(?:es|soy)\s+(?:una?\s+)?pacientes?\s+nuev[oa]s?\b/g;
const NEW_PATIENT =
  /\b(?:new|first[- ]time)\s+patients?\b|\bpacientes?\s+nuev[oa]s?\b|\bnuev[oa]s?\s+pacientes?\b/;
const A_VISIT = String.raw`(?:appointments?|appts?|consult(?:ation)?s?|evaluations?|exams?|visits?|citas?|consultas?|be\s+seen|be\s+evaluated)`;
// An asking word that only asks ABOUT a visit (round 3 of the review of #486:
// "wants to know the cataract surgery consultation cost") is not a booking.
// The words are refused between the asking word and the visit noun, so "does
// not know which surgeon" elsewhere in the request still routes (4 of the 19).
const ONLY_ASKS_ABOUT = String.raw`(?:know|find|learn|ask|asking|wonder\w*|understand|check\w*|about|saber|preguntar)\b`;
// A question about what a visit costs is not a request for one.
const ASKS_ABOUT_COST = /\b(?:costs?|price[sd]?|pricing|how\s+much|fees?|cuanto\s+cuesta|precio)\b/;
const ASKS_TO_BOOK = new RegExp(
  String.raw`\b(?:schedul(?:e|es|ing)|be\s+scheduled|get\s+scheduled|book(?:s|ing)?|set(?:s|ting)?\s+up|agendar|programar|sacar)\b`
  + String.raw`|\b(?:wants?|wanting|needs?|needing|would\s+like|requests?|requesting|asking\s+for|asks?\s+for|asked\s+for|looking\s+for|interested\s+in|make|making|get|quiere|necesita|solicita|pide)\s+(?:(?!${ONLY_ASKS_ABOUT})\S+\s+){0,5}?`
  + A_VISIT + String.raw`\b`,
);
// A surgery already set: pre-op and post-op visits, or an operation scheduled.
const A_SURGERY_IS_SET =
  /\bpre[- ]?op\b|\bpost[- ]?op\b|\b(?:surgery|surgeries|operation|procedure|cirugia)\s+(?:\S+\s+){0,2}?(?:scheduled|booked|set\s+for|programada)\b/;
// Acting on an appointment already held, in any person.
const ACTS_ON_AN_APPOINTMENT =
  /\b(?:cancel\w*|reschedul\w*|re-schedul\w*|postpon\w*|confirm\w*|cancelar|reprogramar|confirmar)\b/;
const A_SURGERY_ALREADY_BOOKED =
  /\bsurgery date given by caller\b|\b(?:surgery|surgeries|operation|procedure|cirugia)\s+(?:is\s+|was\s+)?(?:on|this|next)\s+(?:the\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|week|jan\w*|feb\w*|mar\w*|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*|\d)/;
const HOLDS_AN_APPOINTMENT =
  /\b(?:has|have|had|with)\s+(?:an?\s+|(?:her|his|their|my)\s+)?(?:appointment|appt|consult(?:ation)?|surgery)\s+(?:on|for\s+(?:the\s+)?\d|at\s+\d|scheduled|booked|set)\b|\b(?:already|is|was)\s+(?:scheduled|booked)\b/;
// Rule 5's fallback when no SCHEDULING cue fired: a word that changes a visit.
const RESCHEDULE_WORD = /\b(?:reschedul\w*|re-schedul\w*|rebook\w*|re-book\w*|reprogram\w*)\b/;
const CANCEL_WORD = /\b(?:cancel\w*|cancelar|cancelo|cancelaron)\b/;
const CANCELLED_BY_THE_OFFICE =
  /\b(?:office|clinic|you|they)\s+(?:\S+\s+)?cancel\w*|\bcancel\w*\s+by\s+(?:the|your)\s+(?:office|clinic)\b|\bcancelaron\b/;
// The SCHEDULING reasons that act on an appointment the patient already holds.
const EXISTING_APPOINTMENT_REASONS: ReadonlySet<number> = new Set([147, 148, 149, 151]);

export function newPatientAsksForAConsult(text: string, surgeryDateGiven = false): boolean {
  if (surgeryDateGiven) return false;
  const t = fold(text);
  if (!NEW_PATIENT.test(t.replace(NEW_PATIENT_DENIED, ' '))) return false;
  if (!ASKS_TO_BOOK.test(t)) return false;
  if (A_SURGERY_ALREADY_BOOKED.test(t) || A_SURGERY_IS_SET.test(t) || HOLDS_AN_APPOINTMENT.test(t)) return false;
  if (ACTS_ON_AN_APPOINTMENT.test(t)) return false;
  if (ASKS_ABOUT_COST.test(t)) return false;
  if (SAME_DAY_WORDS.test(t) || hasClinicalComplaint(text)) return false;
  return !SCHEDULING.some((s) => EXISTING_APPOINTMENT_REASONS.has(s.reasonId) && hit(t, s.cues));
}

/**
 * v205 — EVERY VISIT THE REQUEST NAMES IS WHERE A DOCUMENT CAME FROM.
 *
 * Operator, 2026-11-11: "a request for visit notes moves from Surgery to the
 * HVA Hub." The visit word fired the routine-visit rule above while nothing
 * asked for a visit. The records-line hold already reads this binding (v152,
 * `BOUND_AFTER` / `BOUND_BEFORE`): a visit word counts as the document's only
 * when a document word sits right after it ("visit NOTES", "visit SUMMARY") or
 * names it as its source ("the REPORT FROM her last eye visit", "a COPY OF the
 * visit notes"), and an ask for a visit in any other words ("and needs to book
 * an appointment") still sends the request to the Hub. A kind of visit ("eye",
 * "follow-up", "office") between the two still binds.
 */
const VISIT_WORD_G = new RegExp(VISIT_WORD.source, 'g');
const VISIT_KIND = /(?:\b(?:new|routine|follow[ -]?up|return|office|clinic|eye|annual|yearly|dilated|last|recent)\s+)+$/;

// Called only once `VISIT_WORD` has matched, so the loop runs at least once.
function everyVisitIsADocumentsSource(folded: string): boolean {
  for (const visit of folded.matchAll(VISIT_WORD_G)) {
    const before = folded.slice(0, visit.index!).replace(VISIT_KIND, '');
    const after = folded.slice(visit.index! + visit[0].length).replace(THEN_APPOINTMENT_NOUN, '');
    if (!BOUND_AFTER.test(after) && !BOUND_BEFORE.test(before)) return false;
  }
  return !hasSeparateAppointmentAsk(folded);
}

/**
 * v205 — WHAT IS BEING SCHEDULED. The surgery taxonomy reads a few scheduling
 * phrases that name no operation ("needs scheduling", "has not been
 * scheduled") as surgery scheduling, which is right on its own: on the surgery
 * line those words mean the operation. Operator, 2026-11-11: "'Needs
 * scheduling for an eye exam' stays in Surgery." When the request names an
 * exam to book (an exam name not in the past, "after her eye exam" is
 * history), that exam is what is scheduled, so those phrases stop counting as
 * an operation; a named operation or procedure still does. The phrases are
 * GENERATED from the taxonomy's own list, never a second one, and on first
 * use: `surgeryTaxonomy` reaches this module through `cueMatch`, so the list
 * is not defined yet while this module loads.
 */
let operationFree: readonly string[] | undefined;
function operationFreeScheduling(): readonly string[] {
  return (operationFree ??= SURGERY_SCHEDULING_CUES
    .map(fold)
    .filter((c) => !namesAnOperation(c) && !/\bsx\b/.test(c)));
}

function namesAnExamToBook(folded: string): boolean {
  for (const name of EXAM_NAME_CUES.map(fold)) {
    let at = folded.indexOf(name);
    while (at !== -1) {
      if (!EXAM_IN_THE_PAST.test(folded.slice(0, at))) return true;
      at = folded.indexOf(name, at + name.length);
    }
  }
  return false;
}

/**
 * Does the request name an operation or a procedure? `namesAnOperation`, or
 * the surgery taxonomy's own boxes (`isSurgeryRequest`), with the
 * operation-free scheduling phrases left out when an exam is what is being
 * booked. Read on the surgery line and by the after-hours scheduling rule.
 */
export function namesAProcedure(text: string): boolean {
  if (namesAnOperation(text)) return true;
  const t = fold(text);
  if (!namesAnExamToBook(t)) return isSurgeryRequest(text);
  let without = t;
  for (const phrase of operationFreeScheduling()) without = without.split(phrase).join(' ');
  return isSurgeryRequest(without);
}

/** Contact lenses as a product: Optical's, on every measured tech-line ticket. */
const CONTACT_LENS = /\b(?:contacts|contact[- ]lens(?:es)?|lentes de contacto)\b/;
/**
 * v205 — A SYMPTOM THE CONTACT-LENS RULE DID NOT KNOW. Operator, 2026-11-11:
 * "A contact lens allergic reaction goes to Optical even though it's a
 * symptom." `hasClinicalComplaint` is shared with the ticketing app and reads
 * pain, redness and blur; a lens wearer's complaint is usually an allergy, an
 * itch, an irritation or an infection. Those keep the request clinical, on the
 * medication line, before the lens sends it to Optical. A scratched LENS is
 * the lens, so `scratch` is read only as a feeling or an abrasion, and a lens
 * that keeps tearing is a damaged lens: `tearing` counts only with an eye as
 * its subject or as "tearing up" (Codex P2 on #453).
 */
const LENS_SYMPTOM =
  /\b(?:allerg\w*|reactions?|itch\w*|irritat\w*|infect\w*|inflam\w*|sore(?:ness)?|scratchy|(?:corneal )?abrasion|sting(?:s|ing)?|watery|watering|eyes?\s+(?:(?:is|are|keeps?|ha(?:s|ve) been|been|started)\s+)?tearing|tearing\s+(?:up|eyes?)|gritty|foreign (?:body|object)|something (?:stuck )?in (?:my|her|his|their|the) eyes?|alergi\w*|picaz\w*|picor|comezon|irritad\w*|irritacion|infeccion|ardor|lagrime\w*)\b/;
/**
 * v205 — A DRUG NAMED BESIDE THE LENSES. "Lost his contacts and needs a refill
 * of his eye drops" asks for the drops. `refill` and `pharmacy` are not read
 * here: lens wearers refill lenses at pharmacies, and all 11 tech-line lens
 * tickets in the 14 days to 2026-11-10 that said so were moved to Optical by
 * staff. Drops made for the lens (rewetting, lens, comfort or lubricating
 * drops, "eye drops" among them) are the lens's (Codex P2 on #453).
 */
const LENS_DRUG =
  /\b(?:(?<!(?:rewetting|lens|comfort|lubricating|contact) )(?:eye ?drops?|(?<!eye )drops)|medications?|medicines?|ointments?|antibiotics?|steroids?|gotas|medicamentos?|medicinas?)\b/;
/** Eyewear by name, for the exam-already-happened rule and the optical-line guard. */
const EYEWEAR = /\b(?:glasses|eyeglass(?:es)?|spectacles|frames?|lens|lenses|contacts|lentes|gafas)\b/;

/**
 * Every exam the request names already happened ("had an eye exam", "after
 * their eye exam", "from her last eye exam"), the request is about eyewear,
 * and nothing asks for a new visit. Then the exam name is history, not a
 * booking, and the scheduling step stands aside.
 */
const EXAM_IN_THE_PAST =
  /\b(?:had|after|from|since|following|during|at)\s+(?:(?:an?|the|my|her|his|their|your|last|recent|most|previous|prior|latest|recently)\s+){0,3}$/;
/**
 * Codex P2 on #481. A negation within four words before a visit cue, in the
 * same clause ("never had an eye exam", "has not been rescheduled", "wasn't
 * seen today"), says the visit did NOT happen, so it reports nothing and the
 * scheduling redirect stands. Read by `examAlreadyHappened` and by
 * `schedulingWordsReportAVisit`. A negation that is not about the visit errs
 * toward the Hub, which is where `main` sends these.
 */
const NEGATED_BEFORE = /(?:\b(?:not|never|no)|n['\u2019]t)(?:\s+[^\s.,;:!?]+){0,4}\s+$/;
const ASKS_FOR_A_VISIT =
  /\b(?:wants?|needs?|would like|requesting|requests?|book|schedul\w*|set up|make|get)\s+(?:(?:an?|another|new|the|my|her|his|their|eye|a new|routine|annual)\s+){0,3}(?:eye exam|exam|appointment|appt|visit|check[- ]?up)\b/;

export function examAlreadyHappened(text: string): boolean {
  const t = fold(text);
  if (!EYEWEAR.test(t) || ASKS_FOR_A_VISIT.test(t)) return false;
  const names = EXAM_NAME_CUES.map(fold);
  const fired = SCHEDULING.flatMap((s) => s.cues).map(fold).filter((c) => t.includes(c));
  if (!fired.length || !fired.every((c) => names.includes(c))) return false;
  for (const name of names) {
    let at = t.indexOf(name);
    while (at !== -1) {
      const before = t.slice(0, at);
      if (!EXAM_IN_THE_PAST.test(before) || NEGATED_BEFORE.test(before)) return false;
      at = t.indexOf(name, at + name.length);
    }
  }
  return true;
}

/**
 * v233 — A SCHEDULING WORD THAT REPORTS A VISIT IS NOT A BOOKING.
 *
 * The scheduling step reads its cues as substrings, so a request about drops
 * or glasses went to the HVA Hub because the caller said when they had been
 * in: "she was seen today and the drops are not at the pharmacy", "out of her
 * drops, requesting a same-day callback", "her check was rescheduled, should
 * she keep using the drops", "given drops after an eye exam", "are their eye
 * exam glasses ready". Measured over the 14 days 2026-10-31..11-13, every
 * optical, surgery and tech agent ticket carrying a scheduling cue and a drug,
 * drop or eyewear word (427, run through this router as it was on `main` and
 * as it is now): 4 change department, and staff had moved all 4 out of the Hub
 * to the department this rule now picks (3 to Technicians, 1 to Optical). Two
 * more (VA-80971, VA-82854) were rescued until Codex round 2 and are back in
 * the Hub, because their descriptions name a month or a weekday ahead
 * (`LOOKS_AHEAD_TO_A_VISIT`); the stricter rule stands by ruling.
 *
 * `examAlreadyHappened`'s rule, widened by one subject and three cues: the
 * request names eyewear, a drug (`TECH_CUES`) or a kind of drug (`A_DRUG`),
 * nothing asks for a visit, and every scheduling cue the request fired, at
 * every place it fired, reports a visit rather than asking for one:
 *   - an exam name after a past marker ("after an eye exam", the existing
 *     rule) or naming the eyewear it produced ("eye exam glasses");
 *   - "seen today" after was/were/got/been ("she was seen today");
 *   - "same day" or "same-day" naming a callback ("same-day callback");
 *   - "rescheduled", past tense, after was/were/but/and/a subject ("her
 *     check was rescheduled", "but rescheduled").
 * Any other cue, any other place a cue fires, or an ask for a visit anywhere
 * ("wants to be seen today", "needs to be rescheduled", "schedule an
 * appointment") keeps the Hub. Gated on the optical and tech lines, where the
 * measurement is; surgery (0 of 427 changed), PCP, the records line and the
 * Hub read this as before.
 */
const SEEN_IN_THE_PAST = /\b(?:was|were|got|been)\s+(?:just\s+|already\s+)?$/;
const RESCHEDULED_IN_THE_PAST = /\b(?:was|were|been|got|already|but|and|she|he|they|we|i|who|patient)\s+$/;
const THEN_A_CALLBACK = /^\s*(?:call[- ]?backs?|calls?|phone calls?|return calls?|responses?|replies)\b/;
const THEN_EYEWEAR = /^\s*(?:glasses|eyeglass(?:es)?|lenses|prescriptions?|rx)\b/;
/** A drug by its kind, where the request names no brand the cue lists know ("her drops"). */
const A_DRUG = /\b(?:drops|ointments?|antibiotics?|steroids?|gotas)\b/;
/**
 * Codex on #481, rounds 1 and 2. The suppression is for a description that
 * only REPORTS a visit, so it applies only when the description holds no
 * forward-looking visit language at all (`LOOKS_AHEAD_TO_A_VISIT`). Any one of
 * these keeps the Hub, as on `main`:
 *   - a time to come: tomorrow, tonight, later today, next week or month, a
 *     weekday, "in N days", "upcoming", or any calendar date;
 *   - a question about when: "when", "time", "date", "what day", "which day"
 *     anywhere in the description ("what time it is", "the original date"),
 *     a date of birth excepted;
 *   - a visit to come: "be seen", "come in", "get in", "see the doctor", "an
 *     appointment for", "schedule";
 *   - an ask to act on a visit again or anew: "again", a visit verb on a
 *     pronoun ("reschedule it", "cancel that"), a pronoun with a participle
 *     ("wants it moved"), or a new appointment, date or time;
 *   - an appointment or a visit named anywhere (round 3: "asking for another
 *     appointment").
 * And a visit that did NOT happen reports nothing (`NEGATED_BEFORE`, read
 * first in `reportsAVisit`). These are families, not a phrase list to grow:
 * a description the rule cannot read as history goes to the Hub, because the
 * failure on that side is a lost appointment request.
 */
const WEEKDAY = '(?:mon|tues|wednes|thurs|fri|satur|sun)days?';
const MONTH =
  '(?:january|february|march|april|june|july|august|september|october|november|december|' +
  'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)';
const MONTH_BEFORE_A_DAY = '(?:may|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\\.?\\s+\\d{1,2}\\b';
const LOOKS_AHEAD_TO_A_VISIT = new RegExp(
  [
    // A time to come.
    '\\b(?:tomorrow|tmrw|tonight|manana|upcoming|later today|later this)\\b',
    `\\bnext\\s+(?:week|month|year|time|day|visit|appointment|appt|available|${WEEKDAY})\\b`,
    `\\b(?:${WEEKDAY}|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\\b`,
    '\\b(?:in|within)\\s+(?:\\d+|a|an|one|two|three|four|five|a few|a couple of)\\s+(?:more\\s+)?(?:days?|weeks?|months?)\\b',
    `\\b${MONTH}\\b`,
    `\\b${MONTH_BEFORE_A_DAY}`,
    '\\b\\d{1,2}[/-]\\d{1,2}\\b',
    '\\bthe\\s+\\d{1,2}(?:st|nd|rd|th)\\b',
    // A question about when: "what time is it", "the original date", "which
    // day". A date of birth is not a visit's date.
    '\\b(?:when|cuando|times?|hora|what day|which day)\\b',
    '\\b(?:dates?|fecha)\\b(?!\\s+(?:of\\s+birth|de\\s+nacimiento))',
    // A visit to come.
    '\\bbe(?:ing)?\\s+seen\\b',
    '\\b(?:come|coming)\\s+(?:in|back)\\b',
    '\\bget\\s+in\\b',
    '\\bsee\\s+(?:(?:the|a|an|her|his|their|my|your)\\s+)?(?:doctor|dr|physician|provider|optometrist|ophthalmologist|surgeon|someone|somebody)\\b',
    '\\b(?:appointments?|appts?)\\s+(?:for|on)\\b',
    '\\bschedul\\w*',
    // An ask to act on a visit again or anew.
    '\\bagain\\b',
    '\\b(?:move[ds]?|moving|change[ds]?|changing|reschedul\\w*|cancel\\w*|confirm\\w*|postpon\\w*|push(?:ed|es|ing)?|book\\w*|schedul\\w*)\\s+(?:it|them|that)\\b',
    '\\b(?:it|them|that)\\s+(?:moved|changed|rescheduled|cancell?ed|confirmed|postponed|pushed back|booked)\\b',
    '\\bnew\\s+(?:(?:appointment|appt|visit|exam|follow[- ]?up)\\s+)?(?:dates?|times?|days?)\\b',
    '\\bnew\\s+(?:appointments?|appts?|visits?)\\b',
    // Codex round 3 on #481: an appointment or a visit named anywhere. The
    // cues this suppression reads ("seen today", an exam name, "same-day
    // callback", "rescheduled") are what a report of a visit says; a
    // description that also names an appointment may be asking for one in
    // words no family here lists ("asking for another appointment"), so it
    // keeps the Hub, as on main. 0 of the 4 rescued corpus tickets names one.
    '\\b(?:appointments?|appts?|visits?|citas?|consultas?)\\b',
  ].join('|'),
);

function reportsAVisit(cue: string, before: string, after: string): boolean {
  if (NEGATED_BEFORE.test(before)) return false;
  if (EXAM_NAME_CUES.map(fold).includes(cue)) return EXAM_IN_THE_PAST.test(before) || THEN_EYEWEAR.test(after);
  if (cue === 'seen today') return SEEN_IN_THE_PAST.test(before);
  if (cue === 'same day' || cue === 'same-day') return THEN_A_CALLBACK.test(after);
  if (cue === 'reschedule') return after.startsWith('d') && RESCHEDULED_IN_THE_PAST.test(before);
  return false;
}

export function schedulingWordsReportAVisit(text: string, homeDepartmentId: number): boolean {
  if (homeDepartmentId !== OPTICAL && homeDepartmentId !== TECH) return false;
  const t = fold(text);
  if (!EYEWEAR.test(t) && !hit(t, TECH_CUES) && !A_DRUG.test(t)) return false;
  if (ASKS_FOR_A_VISIT.test(t) || hasSeparateAppointmentAsk(t) || LOOKS_AHEAD_TO_A_VISIT.test(t)) return false;
  const fired = SCHEDULING.flatMap((s) => s.cues).map(fold).filter((c) => t.includes(c));
  if (!fired.length) return false;
  for (const cue of fired) {
    let at = t.indexOf(cue);
    while (at !== -1) {
      if (!reportsAVisit(cue, t.slice(0, at), t.slice(at + cue.length))) return false;
      at = t.indexOf(cue, at + cue.length);
    }
  }
  return true;
}

/** The (department 1) pair for a contact-lens request, the same split `classifyNonSurgicalRequest` makes. */
function contactLensPair(t: string): { requestTypeId: number; requestReasonId: number } {
  // Status of an order already placed, then a new order, then a pickup: "reorder
  // the same ones and pick them up at the office" is an order.
  if (/\b(?:status|ready|arriv\w*|estado|listos)\b/.test(t)) return { requestTypeId: 5, requestReasonId: 21 };
  if (/\b(?:order\w*|reorder\w*|refill\w*|replacement|buy|purchase|box|ordenar)\b/.test(t)) return { requestTypeId: 3, requestReasonId: 11 };
  if (/\b(?:pickup|pick up|recoger)\b/.test(t)) return { requestTypeId: 5, requestReasonId: 21 };
  return { requestTypeId: 66, requestReasonId: 536 };
}

/**
 * Lowercase and strip diacritics, so "Cancelación" and "cancelacion" are the
 * same word to a cue. Both sides go through it, which is what lets a cue be
 * written in whichever form reads better.
 */
export function fold(s: string): string {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Is this scheduling request for a named sub-specialty?
 *
 * The cue list lives HERE rather than in `hubTaxonomy`, even though 152 is a
 * department 9 reason, because hubTaxonomy already imports from this file and
 * the reverse would be a cycle. Same list either way — which is the point: a
 * request routed from another queue gets the same reason as one classified
 * directly.
 */
function specialistReferral(foldedText: string): boolean {
  return SPECIALIST_CUES.some((c) => foldedText.includes(fold(c)));
}

/** `text` is already folded by the caller; cues are folded here. */
function hit(text: string, cues: string[]): boolean {
  return cues.some((c) => text.includes(fold(c)));
}

/**
 * Does this request name a document — a record, a chart, a note, a report?
 *
 * The records-line hold below. Broad on purpose — see RECORDS_CUES — and NOT
 * what `file_records_ticket` reads to keep a third party's request home: that
 * turns the order round, so it reads the narrow `namesADocument`.
 */
export function namesARecord(text: string): boolean {
  return hit(fold(text), RECORDS_CUES);
}

/**
 * Does this request ASK FOR a document — the narrow reading, for the one place
 * a document word OUTRANKS a scheduling cue (v127, Codex P1 on #376).
 *
 * `namesARecord` is the records-line hold, and it is deliberately broad: it is
 * substring matching over `record`, `note` and `report`, and it was safe only
 * because `detectCrossQueue` reads scheduling BEFORE it, so a scheduling cue
 * always won. `file_records_ticket` reads a document word to WITHHOLD the
 * scheduling redirect for a third party, which turns that order round, and the
 * broad list then reads ordinary speech as a document: *"please NOTE the
 * patient needs to reschedule"*, *"calling to REPORT that the patient needs an
 * eye exam"*, and — on most professional calls — *"calling on a RECORDED
 * line"*. Each would have kept a third party's appointment request in Medical
 * Records instead of the HVA Hub, the guard this change promised not to move.
 *
 * So this asks for the NOUN, as a whole word, and the ambiguous ones only in a
 * document phrase: `records`, `chart(s)`, `documentation`, `copy of`, `release
 * of information`; `record`, `notes` and `report(s)` after a determiner or a
 * clinical word ("the most recent eye exam REPORT", "chart NOTES", "her
 * medical RECORD"; `record` and `report(s)` also after `a`/`an`, and `record`
 * after `patient` — "the patient RECORD from her last eye exam", Codex P2 on
 * `9e5b8a6`), and singular `note` only after a clinical word, because
 * "leave a note for the doctor" is a message, not a chart. A verb never
 * matches: "to report", "please note", "the patient reports". "For the
 * record" is not a request for one.
 *
 * Its own list rather than a narrowed `RECORDS_CUES`: the records-line hold is
 * live on every records-lane call and keeps its reading; only the new order
 * needs the narrow one.
 */
const DOCUMENT_CLINICAL =
  "(?:chart|office|visit|progress|clinic|clinical|consult|consultation|op|operative|surgical|surgery|" +
  "exam|examination|medical|pathology|lab|labs|imaging|oct|field|test|testing|radiology|discharge|" +
  "treatment|encounter|doctor|doctors|doctor's|physician|physicians|physician's|provider|providers|provider's)";
const DOCUMENT_DETERMINER =
  "(?:the|this|that|these|those|his|her|their|its|any|all|latest|recent|last|final|full|written)";
const DOCUMENT_PATTERNS: readonly RegExp[] = [
  /\brecords\b/,
  new RegExp(`\\b(?:${DOCUMENT_CLINICAL}|${DOCUMENT_DETERMINER}|patients?|patient's|patients'|a|an)\\s+record\\b`),
  /\bcharts?\b/,
  new RegExp(`\\b${DOCUMENT_CLINICAL}\\s+notes?\\b`),
  new RegExp(`\\b${DOCUMENT_DETERMINER}\\s+notes\\b`),
  /\bnotes\s+(?:from|for)\b/,
  new RegExp(`\\b(?:${DOCUMENT_CLINICAL}|${DOCUMENT_DETERMINER}|a|an)\\s+reports?\\b`),
  /\breports?\s+from\b/,
  /\bdocumentation\b/,
  /\bcop(?:y|ies)\s+of\b/,
  /\brelease\s+of\s+information\b/,
  /\b(?:expediente|historial|copias?|informes?)\b/,
];

export function namesADocument(text: string): boolean {
  const t = fold(text).replace(/\bfor\s+the\s+record\b/g, ' ');
  return DOCUMENT_PATTERNS.some((re) => re.test(t));
}

/**
 * The `SCHEDULING` cues that are an exam's NAME, not an ask to book one — v127,
 * Codex P2 on #376 (head `8e11d5e`).
 *
 * The defect `file_records_ticket` holds against is exactly one of these firing
 * on a document's own name: "the most recent EYE EXAM report" matched reason
 * 146 on `'eye exam'` with nothing in it asking for an appointment. A caller
 * who ALSO asks to book, move, cancel or confirm ("we received the eye exam
 * report and need to reschedule the patient") is making a scheduling request,
 * and every other `SCHEDULING` cue is that kind of ask. So the hold fires only
 * when an exam name was the whole of the scheduling signal.
 *
 * A subset of reason 146's cues, asserted by a test so it cannot drift from
 * the list `detectCrossQueue` reads; the list itself is unchanged.
 */
export const EXAM_NAME_CUES: readonly string[] = [
  'eye exam', 'new patient exam', 'check-up', 'checkup', 'annual exam', 'yearly exam',
  'routine exam', 'vision exam', 'dilated exam',
  'examen de la vista', 'examen de ojos', 'revision general', 'revisión general',
];

export function scheduledOnlyByAnExamName(text: string): boolean {
  const t = fold(text);
  const names = new Set(EXAM_NAME_CUES.map(fold));
  const fired = SCHEDULING.flatMap((s) => s.cues).map(fold).filter((c) => t.includes(c));
  return (
    fired.length > 0 && fired.every((c) => names.has(c)) &&
    everyExamNameIsTheDocuments(t) && everyAppointmentIsTheDocuments(t) &&
    !hasSeparateAppointmentAsk(t)
  );
}

/**
 * EVERY EXAM NAMED IS THE SUBJECT OF A DOCUMENT — Codex P2 on #376, head
 * `48dde27`.
 *
 * An ask in words `SCHEDULING` does not list ("we have the chart notes and need
 * to BOOK an eye exam") fired only an exam name, so the rule above read it as
 * document-only. Adding the missing verbs would be one more list that can
 * always be one verb short — the shape of every round so far on this hold. So
 * the evidence is turned round: the hold needs each exam name to be BOUND to a
 * document — "eye exam REPORT", "the records FROM her last eye exam", "a copy
 * OF the dilated exam" — and anything phrased otherwise, an unknown verb
 * included, falls back to the Hub, which is what this line did before v127.
 * A miss here costs the corpus fix on an odd phrasing; it can no longer keep an
 * appointment request out of the Hub. Binding alone does not establish that
 * the whole request is document-only: a caller may also ask to arrange a visit
 * without naming the exam again.
 */
const BOUND_AFTER = /^\s+(?:reports?|notes?|records?|results?|summary|findings|documentation|informe|informes|notas|resultados)\b/;
const BOUND_BEFORE =
  /\b(?:reports?|notes?|records?|results?|charts?|summary|findings|documentation|copy|copies|informe|informes|notas|resultados|expediente|historial|copia|copias)\s+(?:from|of|for|on|de|del)\s+(?:(?:the|her|his|their|its|this|that|a|an|la|el|su|last|latest|recent|most|prior|previous|ultimo|ultima)\s+){0,3}$/;

function everyExamNameIsTheDocuments(folded: string): boolean {
  for (const name of EXAM_NAME_CUES.map(fold)) {
    let at = folded.indexOf(name);
    while (at !== -1) {
      const before = folded.slice(0, at);
      const after = folded.slice(at + name.length);
      if (!BOUND_AFTER.test(after) && !BOUND_BEFORE.test(before)) return false;
      at = folded.indexOf(name, at + name.length);
    }
  }
  return true;
}

/**
 * Preserve an existing redirect when an appointment ask is phrased separately
 * from the exam report, e.g. "received the eye exam report and need to set up
 * a follow-up visit". These phrases need not match SCHEDULING themselves.
 * A request for a "follow-up visit report" is still a document request.
 */
const ASK_VERB =
  "(?:book(?:ing)?|schedul(?:e|ing)|reschedul(?:e|ing)|arrang(?:e|ing)|set(?:ting)?[ -]+up|mak(?:e|ing)|" +
  "request(?:s|ing)?|needs?|wants?|would\\s+like|cancel(?:l?ing)?|confirm(?:ing)?|mov(?:e|ing)|chang(?:e|ing)|" +
  "postpon(?:e|ing)|push(?:ing)?(?:\\s+back)?|check(?:ing)?\\s+on)";
/**
 * The verb may be chained ("need to CANCEL her visit"), and the ask may be in
 * Spanish ("necesitamos cancelar su cita") — Codex P2 on #376, head `abe568e`:
 * cancel/confirm/move a visit beside an exam report was held in Records.
 */
const APPOINTMENT_ASK = new RegExp(
  `\\b${ASK_VERB}(?:\\s+to\\s+${ASK_VERB})?\\s+(?:(?:an?|the|another|new|next|upcoming|annual|yearly|regular|routine|existing|current|scheduled|earlier|later|first|second|same|follow[ -]?up|return|office|clinic|eye|patient's|my|our|her|his|their|this|that)\\s+){0,5}(?:appointments?|appts?|visits?|follow[ -]?ups?)\\b` +
    `|\\b(?:agendar|programar|reprogramar|hacer|cancelar|confirmar|cambiar|mover|pedir|solicitar|necesita(?:mos|n)?|quiere(?:n)?)\\s+(?:(?:una|un|la|el|su|otra|nueva|proxima|siguiente|de|del|seguimiento)\\s+){0,4}(?:citas?|consultas?|visitas?)\\b`,
  'g',
);

function hasSeparateAppointmentAsk(folded: string): boolean {
  for (const ask of folded.matchAll(APPOINTMENT_ASK)) {
    if (!BOUND_AFTER.test(folded.slice(ask.index! + ask[0].length))) return true;
  }
  return false;
}

/**
 * v295 — OPTICAL_LINE_VISIT_ASK: A VISIT ASKED FOR IN THE THIRD PERSON, ON
 * THE OPTICAL LINE, IS THE HVA HUB'S.
 *
 * Standing rule: scheduling goes to the HVA Hub from every queue, except a
 * surgery date. The shared `SCHEDULING` cues are first-person ("cancel my
 * appointment"), and the optical agent writes the request in the third
 * person ("Cancel upcoming appointment on ...", "Patient wants to change her
 * upcoming appointment", "New patient requesting an eye appointment"), so 10
 * of the 13 optical-line scheduling tickets staff moved on 2026-12-07 were
 * filed in Optical. The surgery line already reads these (rule 5); the
 * optical line had nothing.
 *
 * The ask is `APPOINTMENT_ASK` (the records line's verb-then-visit reading),
 * not bound to a document. It stands aside when the request names eyewear, an
 * operation (Surgery's own rules decide those) or a clinical complaint
 * (`hasClinicalComplaint`): a symptom keeps today's path rather than going to
 * a booking queue. An urgent symptom is never redirected at all (the tool's
 * urgent filing runs first).
 */
const OPTICAL_LINE_EYEWEAR =
  /\b(?:glasses|eyeglass(?:es)?|spectacles|frames?|lens|lenses|contacts|lentes|gafas|optical|optician|eyewear|sunglasses|bifocals?|progressives?)\b/;
/**
 * The asks for a visit a request makes: `APPOINTMENT_ASK` matches not bound to
 * a document and not negated just before ("does not want to cancel her
 * appointment" asks for nothing; Codex P2 on #559).
 */
// A negation reaches only its own clause: "does not want to cancel BUT wants
// to confirm her appointment" still asks to confirm (Codex P2 on #559, r2).
// "and"/"or" do not end it: "does not want to cancel OR reschedule" negates
// both verbs (r3); an affirmative joined by "and" stays in Optical, the safe
// direction.
function sameClause(before: string): string {
  const cut = [...before.matchAll(/\b(?:but|pero|sino)\b|[,;.]/g)].pop();
  return cut ? before.slice(cut.index! + cut[0].length) : before;
}
function liveVisitAsks(t: string): string[] {
  return [...t.matchAll(APPOINTMENT_ASK)]
    .filter((m) => !BOUND_AFTER.test(t.slice(m.index! + m[0].length)) && !NEGATED_BEFORE.test(sameClause(t.slice(0, m.index!))))
    .map((m) => m[0]);
}
export function opticalLineAsksForAVisit(text: string): boolean {
  const t = fold(text);
  if (!liveVisitAsks(t).length) return false;
  if (OPTICAL_LINE_EYEWEAR.test(t) || CONTACT_LENS.test(t) || hit(t, OPTICAL_CUES)) return false;
  if (namesAnOperation(text) || hasClinicalComplaint(text)) return false;
  return true;
}
/**
 * The department 9 type-32 reason for a third-person visit ask, read from the
 * ask itself ("wants to CONFIRM her appointment"), not the whole request, so
 * "no office could be confirmed" beside a new-patient ask is still a new
 * appointment. The office cancelling is a reschedule, as in rule 5.
 */
function visitAskPair(t: string): { requestTypeId: number; requestReasonId: number; requestReason: string } {
  const asks = liveVisitAsks(t).join(' ');
  if (RESCHEDULE_WORD.test(asks) || /\b(?:chang\w*|mov(?:e|ing)|postpon\w*|push\w*|cambiar|mover)\b/.test(asks) ||
      (CANCEL_WORD.test(asks) && CANCELLED_BY_THE_OFFICE.test(t))) {
    return { requestTypeId: 32, requestReasonId: 147, requestReason: 'Reschedule Existing Appointment' };
  }
  if (CANCEL_WORD.test(asks)) return { requestTypeId: 32, requestReasonId: 148, requestReason: 'Cancel Appointment' };
  // "check on her appointment" asks about one already held (Codex P2 on #559).
  if (/\b(?:confirm\w*|confirmar|check(?:ing)?\s+on)\b/.test(asks)) {
    return { requestTypeId: 32, requestReasonId: 149, requestReason: 'Appointment Confirmation Call' };
  }
  if (specialistReferral(t)) return { requestTypeId: 32, requestReasonId: 152, requestReason: 'Specialist Referral Appointment' };
  return { requestTypeId: 32, requestReasonId: 146, requestReason: 'New Appointment Request' };
}

/**
 * EVERY APPOINTMENT NAMED IS THE DOCUMENT'S TOO — Codex P2 on #376, head
 * `abe568e`.
 *
 * `APPOINTMENT_ASK` reads an ask by its verb, and a verb list is one verb
 * short: "we received the eye exam report and need to CANCEL her visit" (or
 * confirm it, or move it, or cancel her appointment) fired only the exam name
 * — `SCHEDULING`'s cues are first-person ("cancel my appointment") — so the
 * hold kept an appointment request out of the Hub. So the appointment NOUN is
 * read the way an exam name already is: it must be bound to a document
 * ("the visit notes", "the records from her last visit", "the eye exam report
 * for her appointment"), or the request falls back to the Hub, which is what
 * this line did before v127. `follow-up` counts only as a NOUN, after an
 * article, a possessive or a kind ("get her A follow-up", "her NEXT
 * follow-up"; Codex P2 on `c239fa3`), so the verb in "calling TO follow up on
 * the eye exam report" is still a records chase.
 */
const APPOINTMENT_NOUN =
  /\b(?:appointments?|appts?|visits?|citas?|consultas?|visitas?)\b|(?<=\b(?:a|an|the|her|his|their|my|our|another|next|upcoming|new|routine|return)\s+)follow[ -]?ups?\b/g;
// `consulta(s)` is the noun `APPOINTMENT_ASK` already reads (Codex P2 on #376,
// head `b02c127`): "… necesitamos posponer su consulta" carries a verb on no
// list. It also means "a question" ("tengo una consulta sobre el informe"),
// which now falls back to the Hub — the accepted cost, where it went before
// v127.
// "the follow-up VISIT report": the noun after a kind of visit is still the
// document's.
const THEN_APPOINTMENT_NOUN = /^\s+(?:visits?|appointments?|appts?)\b/;
// The kinds of visit `APPOINTMENT_ASK` already reads, so "the eye exam report
// from the FOLLOW-UP visit" is still bound to the report.
const APPOINTMENT_KIND = /(?:\b(?:new|routine|follow[ -]?up|return|office|clinic)\s+)+$/;

function everyAppointmentIsTheDocuments(folded: string): boolean {
  for (const noun of folded.matchAll(APPOINTMENT_NOUN)) {
    const before = folded.slice(0, noun.index!).replace(APPOINTMENT_KIND, '');
    const after = folded.slice(noun.index! + noun[0].length).replace(THEN_APPOINTMENT_NOUN, '');
    if (!BOUND_AFTER.test(after) && !BOUND_BEFORE.test(before)) return false;
  }
  return true;
}

/**
 * `hit`, but the cue has to stand as a WHOLE WORD — Codex P2 round 2, PR #298.
 *
 * `hit` is a substring test, which is right for `detectCrossQueue`: several of
 * its cues are deliberate STEMS (`reprogram` catches reprogramar,
 * reprogramación and reprogramacion; `oculoplastic` catches oculoplastics), and
 * a boundary would silently disarm them.
 *
 * It is wrong for WITHHOLDING a redirect on a professional narrative. The bare
 * cue `operation` is contained in `operations`, so an "operations coordinator"
 * or "operations manager" ringing to book an ordinary eye exam matched the
 * surgery exception and stayed in department 18 — their ROLE NAME withheld the
 * route. That is the 'surgery center' finding one level down, and it survived
 * removing 'surgery center'.
 *
 * Safe here and only here because `OPERATION_CUES` contains no stems — every
 * entry is a complete word or phrase — and `schedulingReachesTheHub.test.ts`
 * fires each cue on its own to prove none was disarmed by the boundary.
 *
 * The text is already folded (lowercased, diacritics stripped), so a boundary
 * is "not a letter or a digit". Hyphens count as boundaries, which is what
 * `pre-op` and `post-op` need.
 */
function hitWord(text: string, cues: string[]): boolean {
  return cues.some((c) => {
    const cue = fold(c).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${cue}([^a-z0-9]|$)`).test(text);
  });
}

/**
 * v281 — ONLY A TRUE BILLING QUESTION REACHES BILLING.
 *
 * Operator, 2026-11-30: "only true billing questions, billing does not take
 * payments for surgery or any other procedure, they just collect and resolve
 * billing questions after the fact, not a price for surgery or anything like
 * that."
 *
 * Measured first, agent tickets on optical, surgery, tech and the after-hours
 * line, 2026-10-31..12-01, whose description used a billing word (139): none
 * was filed in Billing (department 4), and staff moved 15 of them there by
 * hand. Nothing in this router named department 4.
 *
 * So a request goes to Billing only when it is about a bill, a charge, a
 * balance, a statement, a refund, a check or an insurance claim that has
 * ALREADY happened, and it is none of these:
 *
 *   - a surgery or any procedure (the operator's words: Billing does not take
 *     payments for them; the line keeps them, as today);
 *   - a price, an estimate, a copay or deductible, an authorization or any
 *     other question about what something WILL cost, unless a bill already
 *     arrived ("I was charged $80 more than the estimate" is a bill);
 *   - a deposit, financing, a payment plan or a payment link;
 *   - glasses, contacts or anything else Optical sells;
 *   - a medication or a pharmacy;
 *   - a records request;
 *   - a vendor or supplier calling about OUR accounts payable;
 *   - a symptom.
 *
 * A billing word under a negation ("no specific bill") is not a billing
 * question. On the surgery line a refund or a payment alone is not enough,
 * because there it is almost always the coordinator's surgery payment; it
 * needs a bill, a statement, a charge, a balance, a claim or a check.
 *
 * Read by `detectCrossQueue` on optical, surgery and tech, and by the
 * after-hours route. PCP, the records line and the HVA Hub are unchanged.
 */
export const BILLING = 4;

const MONEY = String.raw`(?:\$\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s+dollars?\b|\b[a-z]+(?:[- ][a-z]+)?\s+dollars?\b)`;
/** Billing words that name something already sent, charged or owed. */
const BILL_SHAPED = [
  String.raw`\bbilling\b`,
  String.raw`\b(?:a|an|the|my|her|his|their|your|our|this|that|these|those|its|old|last|recent|latest|new|outstanding|unpaid|open|medical|anesthesia|anesthesiologist|hospital|office|doctor'?s?|lab|insurance|surgery|surgical)\s+bills?\b`,
  String.raw`\bbills?\s+(?:from|received|was|were|is|came|says|shows|for|of)\b`,
  String.raw`\b(?:pay|paid|paying)\s+(?:off\s+)?(?:the|a|my|her|his|their|this|that)?\s*bills?\b`,
  String.raw`\b(?:copy|copies)\s+of\s+(?:the|her|his|my|a|their|an)?\s*(?:itemized\s+)?(?:bills?|statements?|invoices?|receipts?)\b`,
  String.raw`\b(?:billing|account|patient|a|an|the|my|her|his|their|monthly|itemized|latest|last|recent)\s+statements?\b`,
  String.raw`\binvoices?\b`,
  String.raw`\b(?:outstanding|remaining|past[- ]due|unpaid|account|total|current|credit|open|owed?|owing)\s+balances?\b`,
  String.raw`\bbalances?\s+(?:on|due|owed|of|remaining|left|for|from)\b`,
  String.raw`\b(?:a|the|my|her|his|their|your)\s+balances?\b`,
  String.raw`\b(?:charged|overcharged|double[- ]charged|billed)\b`,
  String.raw`\b(?:a|an|the|this|that|these|those|extra|unexpected|duplicate|double|unknown)\s+charges?\b`,
  String.raw`${MONEY}\s+charges?\b`,
  String.raw`\bcharges?\s+(?:on|of|for|from)\b`,
  String.raw`\bowe[sd]?\b[^.?!]{0,40}(?:${MONEY}|\bbalance\b|\bbills?\b|\bmoney\b|\bamount\b)`,
  String.raw`${MONEY}[^.?!]{0,40}\b(?:owed?|owing|due)\b`,
  String.raw`\b(?:payment|amount)\s+(?:owed|due)\b`,
  String.raw`\b(?:sent\s+to|in|from|with)\s+collections\b|\bcollections?\s+(?:agency|notice|account)\b`,
  String.raw`\beobs?\b|\bexplanation\s+of\s+benefits\b`,
  String.raw`\bclaims?\s+(?:number|was|were|is|has|denied|rejected|status|for)\b|\b(?:the|my|her|his|their|an|insurance)\s+claims?\b`,
  String.raw`\b(?:refund\s+)?checks?\s+(?:for|of|in\s+the\s+amount\s+of)\s+${MONEY}`,
  String.raw`\bfacturas?\b|\bfacturacion\b|\bcobr(?:o|aron|ado|aran)\b|\bsaldo\b|\bestado\s+de\s+cuenta\b`,
].map((p) => new RegExp(p, 'g'));
/** Off the surgery line, a refund on its own is a billing question too. */
const REFUND = /\b(?:refunds?|refunded|reimburse\w*|reembolsos?)\b/g;
/** What makes a cost question a bill that already arrived. */
const BILL_ARRIVED =
  /\b(?:received|receiving|got|gotten|getting|sent)\b[^.?!]{0,30}\b(?:bills?|statements?|invoices?|notices?|letters?|charges?)\b|\b(?:was|were|been|got|get|getting|being|i|she|he|they|we|you|patient)\s+(?:\w+\s+)?(?:charged|overcharged|billed)\b|\b(?:charged|billed)\s+(?:me|her|him|them|us|twice|again|incorrectly|wrongly|wrong)\b|\b(?:was\s+paid|already\s+paid|paid\s+(?:it|the|her|his|my|in\s+full))\b|\b(?:bills?|statements?)\s+(?:from|says|shows|came)\b/;
/** A question about what something WILL cost, before any bill. */
const BEFORE_THE_FACT =
  /\b(?:co-?pays?|co-?insurance|deductibles?|authorizations?|pre-?auth\w*|prior\s+auth\w*|costs?|how\s+much|prices?|pricing|priced|estimates?|estimated|out[- ]of[- ]pocket|self[- ]pay|cash\s+pay|quotes?|quoted|qualif\w*|afford\w*|upcoming|will\s+(?:be|cost|i|she|he|they)\b|cuanto|cuesta|precio|costo)\b/;
const PAYING_UP_FRONT =
  /\b(?:deposits?|financ\w*|care\s?credit|payment\s+plans?|payment\s+links?|pay\s+online|link\s+to\s+pay|installments?|pay\s+ahead|prepay\w*|down\s+payment)\b/;
const OUR_PAYABLES =
  /\b(?:accounts?\s+payable|credit\s+department|vendors?|suppliers?|b2b|business\s+call|remit(?:tance)?|purchase\s+orders?|p\.?o\.?\s+numbers?|our\s+invoice\s+to\s+you)\b/;
const OPTICAL_WORDS = /\b(?:optical|optician|opticians|eyewear)\b/;
const A_RECORDS_REQUEST = /\b(?:medical\s+records?|records\s+request|request\s+(?:for\s+)?(?:her|his|my|the|their)?\s*records|copy\s+of\s+(?:her|his|my|the|their)\s+(?:records?|chart)|chart\s+notes)\b/;
/**
 * A medication or pharmacy the tech line works, by the transcriber's own drug
 * list (TECH_KEYTERMS, staff-typed ticket counts). "Dry eye" is left out: it
 * names a condition a billed visit can be for, not a drug. A refund for a drug
 * (VA-84101) is the tech line's, not Billing's.
 */
const A_MEDICATION_NAME = new RegExp(
  `\\b(?:${TECH_KEYTERMS.filter((k) => k.toLowerCase() !== 'dry eye')
    .map((k) => fold(k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('|')})\\b`,
);
/**
 * A drop or a prescription named in the singular too ("the drop is too
 * expensive"); `A_DRUG` reads only the plural, because "drop off" is a verb.
 */
const A_DROP_OR_PRESCRIPTION = /\b(?:(?:the|a|her|his|my|their|this|that|eye)\s+drops?|prescriptions?|rx)\b/;
/**
 * A charge that has not happened: "will I be billed", "am I going to get
 * charged". Taken out before reading for a bill, so a question about a future
 * charge is never read as one that arrived.
 */
const WILL_BE_BILLED =
  /\b(?:will|would|won'?t|going\s+to|gonna|might|may|could)\s+(?:[a-z']+\s+){0,2}?(?:be\s+|get\s+)?(?:charged|billed)\b/g;
/** "no specific bill", "not a billing question", "isn't about the charge". */
const NEGATED_JUST_BEFORE = /(?:\b(?:no|not|never|without)|n['’]t)(?:\s+[^\s.,;:!?]+){0,2}\s+$/;

function unnegatedHit(folded: string, patterns: readonly RegExp[]): boolean {
  for (const p of patterns) {
    p.lastIndex = 0;
    for (const m of folded.matchAll(p)) {
      if (!NEGATED_JUST_BEFORE.test(folded.slice(0, m.index))) return true;
    }
  }
  return false;
}

/**
 * Is this a question about a bill, a charge, a balance, a statement, a refund
 * or a claim that already happened, and nothing a line keeps? See BILLING.
 * `homeDepartmentId` is the line that took the call (8 for after hours).
 */
export function isAfterTheFactBillingQuestion(text: string, homeDepartmentId: number): boolean {
  const t = fold(text).replace(/[‘’]/g, "'").replace(WILL_BE_BILLED, ' ');
  if (!t.trim()) return false;
  const billShaped = unnegatedHit(t, BILL_SHAPED);
  const refund = homeDepartmentId !== SURGERY && unnegatedHit(t, [REFUND]);
  if (!billShaped && !refund) return false;
  if (namesAProcedure(text)) return false;
  if (BEFORE_THE_FACT.test(t) && !BILL_ARRIVED.test(t)) return false;
  if (PAYING_UP_FRONT.test(t)) return false;
  if (OUR_PAYABLES.test(t)) return false;
  if (EYEWEAR.test(t) || CONTACT_LENS.test(t) || OPTICAL_WORDS.test(t) || hit(t, OPTICAL_CUES)) return false;
  if (hit(t, TECH_CUES) || A_DRUG.test(t) || A_DROP_OR_PRESCRIPTION.test(t) || A_MEDICATION_NAME.test(t)) return false;
  if (A_RECORDS_REQUEST.test(t)) return false;
  if (hasClinicalComplaint(text)) return false;
  return true;
}

/**
 * v305 — THE BILLING LINE'S TWO READINGS, from the same patterns as above, so
 * the dedicated Billing line (billingTools.ts) and the v281 cross-queue route
 * read a bill the same way. Wayne, 2026-12-09: "There can only be two types of
 * calls, the ones that are questioning a bill or someone questioning a price
 * for a product. All bills go to billing and all prices go to the correct
 * department."
 *
 * `namesABill`: an unnegated bill, charge, balance, statement, claim or refund
 * word. On the Billing line that alone is enough — a bill for glasses or for a
 * surgery is still a bill there — which is why it skips the exclusions
 * `isAfterTheFactBillingQuestion` applies on the other lines.
 */
export function namesABill(text: string): boolean {
  const t = fold(text).replace(/[‘’]/g, "'").replace(WILL_BE_BILLED, ' ');
  if (!t.trim()) return false;
  return unnegatedHit(t, BILL_SHAPED) || unnegatedHit(t, [REFUND]);
}

/**
 * `isPriceQuestion`: a question about what something WILL cost (a price, an
 * estimate, a copay, coverage, a deposit or financing), with no bill that
 * already arrived. "I was charged more than the estimate" is a bill, not this.
 */
export function isPriceQuestion(text: string): boolean {
  const t = fold(text).replace(/[‘’]/g, "'").replace(WILL_BE_BILLED, ' price ');
  if (!t.trim()) return false;
  if (BILL_ARRIVED.test(t)) return false;
  // Narrower than BEFORE_THE_FACT on purpose: "upcoming", "will be" and
  // "authorization" are not price words, and "how much longer" is about time
  // (2026-12-09 replay: 30 days of real calls).
  return PRICE_ASK.test(t);
}
const PRICE_ASK =
  /\b(?:co-?pays?|co-?insurance|deductibles?|costs?|costing|how\s+much(?!\s+(?:longer|time|more\s+time|later|sooner))|prices?|pricing|priced|estimates?|out[- ]of[- ]pocket|self[- ]pay|cash\s+pay|quotes?|quoted|afford\w*|expensive|deposits?|financ\w*|care\s?credit|covered|cover\s+(?:it|the|my|her|his)|pay\s+(?:[\w-]+\s+){0,3}(?:before|ahead|up\s*front)|(?:insurance|plan)\s+(?:was\s+|is\s+)?accepted|accept\s+(?:my|her|his|their)?\s*insurance|cuanto|cuesta|precio|costo)\b/;

/** Billing's own request type and reason for the question. */
export function billingPairFor(text: string): { requestTypeId: number; requestReasonId: number; requestReason: string } {
  const t = fold(text);
  if (/\b(?:refunds?|refunded|reimburse\w*|reembolsos?)\b/.test(t)) {
    return { requestTypeId: 15, requestReasonId: 69, requestReason: 'Refund Request' };
  }
  if (/\b(?:collections?)\b/.test(t)) {
    return { requestTypeId: 18, requestReasonId: 79, requestReason: 'Collections Account' };
  }
  if (/\b(?:eobs?|explanation\s+of\s+benefits)\b/.test(t)) {
    return { requestTypeId: 16, requestReasonId: 72, requestReason: 'EOB Discrepancy' };
  }
  if (/\bclaims?\b[^.?!]{0,30}\b(?:denied|rejected)\b|\b(?:denied|rejected)\s+claims?\b/.test(t)) {
    return { requestTypeId: 16, requestReasonId: 70, requestReason: 'Claim Denied' };
  }
  // v305: two of department 4's own reasons the Billing line needs. A bill
  // that never came (65) is read before a statement request (82), which the
  // word "statement" would otherwise take; a payment plan (66) never reaches
  // here from the other lines (PAYING_UP_FRONT keeps it off Billing there).
  if (/\b(?:never|not|didn'?t|did\s+not|haven'?t|have\s+not|hasn'?t|no)\s+(?:\w+\s+){0,2}?(?:got|gotten|get|received?|receiving|seen|come|came|arrived?)\b[^.?!]{0,30}\b(?:bills?|statements?|invoices?)\b|\b(?:bills?|statements?|invoices?)\b[^.?!]{0,20}\b(?:never|didn'?t|did\s+not|hasn'?t|has\s+not)\s+(?:come|came|arrive[ds]?|shown\s+up)\b|\bno\s+(?:me\s+)?(?:ha\s+)?(?:llego|llegado|recibi)\b/.test(t)) {
    return { requestTypeId: 15, requestReasonId: 65, requestReason: 'Bill Not Received' };
  }
  if (/\b(?:payment\s+plans?|installments?|pay\s+(?:it\s+)?(?:over\s+time|in\s+parts|monthly|a\s+little\s+at\s+a\s+time)|plan\s+de\s+pagos?|pagos?\s+mensuales)\b/.test(t)) {
    return { requestTypeId: 15, requestReasonId: 66, requestReason: 'Payment Plan Setup' };
  }
  if (/\b(?:copy|copies)\s+of\b[^.?!]{0,20}\b(?:bills?|statements?|invoices?|receipts?)\b|\bitemized\b|\bstatements?\b|\bestado\s+de\s+cuenta\b/.test(t)) {
    return { requestTypeId: 18, requestReasonId: 82, requestReason: 'Statement Request' };
  }
  if (/\bbalances?\b|\bsaldo\b/.test(t)) {
    return { requestTypeId: 15, requestReasonId: 68, requestReason: 'Balance Question' };
  }
  return { requestTypeId: 78, requestReasonId: 548, requestReason: 'Other - See Description' };
}

/**
 * Where this request really belongs, or null to keep it on the queue that took
 * the call.
 *
 * ORDER, and why:
 *
 *   1. SCHEDULING FIRST, from every queue — the operator's ruling — EXCEPT an
 *      operation. Asked directly, 2026-08-13: "surgery is an exception to that
 *      hva hub rule."
 *
 *      Moving a surgery date is coordinator work rather than front-desk
 *      scheduling: it drags a surgeon's block, a facility slot, pre-op
 *      measurements and a drop schedule with it, which is why department 2 has
 *      its own reason 531. The exception is the OPERATION, not the word
 *      "reschedule" — "reschedule my post-op appointment" is still Surgery's,
 *      and "reschedule my eye exam" still goes to the Hub.
 *
 *   2. Then the subject-matter queues, each only when the home queue is not
 *      already the right one.
 *
 * A request that mentions BOTH its home subject and another one stays home.
 * "Refill the drops for my cataract surgery" is a medication request on the
 * medication line, not a surgery redirect — so a redirect requires the other
 * queue's language WITHOUT the home queue's.
 */
export function detectCrossQueue(
  text: string,
  homeDepartmentId: number,
  context: { surgeryDateGiven?: boolean } = {},
): QueueRedirect | null {
  const t = fold(text);
  if (!t.trim()) return null;

  // v281: a true billing question goes to Billing from optical, surgery and
  // tech, before the surgery intake check, which reads insurance words as the
  // HVA Hub's. See BILLING.
  if (
    (homeDepartmentId === OPTICAL || homeDepartmentId === SURGERY || homeDepartmentId === TECH) &&
    isAfterTheFactBillingQuestion(text, homeDepartmentId)
  ) {
    return {
      departmentId: BILLING,
      departmentName: 'Billing',
      ...billingPairFor(text),
      note: 'Billing question — taken on another line and routed here.',
    };
  }

  // v313: a records ask files to Medical Records, from every line that files
  // through here (optical, surgery, tech, the answering service and no-IVR
  // v2). Not from the records line (it is home) nor from PCP Support, whose
  // agent files records on its own path (`fileToMedicalRecords`, R-008). An
  // urgent symptom is never sent to Medical Records: the queue tools never
  // redirect an urgent filing, and the answering-service path keeps its
  // clinical department for one. See recordsAsk.ts.
  if (homeDepartmentId !== MEDICAL_RECORDS && homeDepartmentId !== PCP_SUPPORT) {
    const records = recordsRedirectFor(text);
    if (records && matchUrgentCategories(text).length === 0) {
      return {
        departmentId: records.departmentId,
        departmentName: records.departmentName,
        requestTypeId: records.requestTypeId,
        requestReasonId: records.requestReasonId,
        requestReason: records.requestReason,
        note: records.note,
      };
    }
  }

  const corrected = correctSurgeryIntake(text, homeDepartmentId);
  if (corrected) {
    if (corrected.departmentId === homeDepartmentId) return null;
    const departmentName = corrected.departmentId === 1 ? 'Optical Support'
      : corrected.departmentId === 3 ? 'Clinical Tech Support' : 'HVA Hub';
    return { ...corrected, departmentName, requestReason: 'Request classified from caller intent',
      note: 'Request taken on another line and routed by its subject.' };
  }

  // v202 (1): on the surgery line the operation WORD keeps a request home —
  // "Patient's surgery is Monday", "Surgery was cancelled" — where the phrase
  // list saw nothing. Only on that line: elsewhere this flag SENDS requests to
  // Surgery (rule 3), and a past surgery named beside a symptom on the tech
  // line is a clinical question, not coordinator work.
  const mentionsSurgery = homeDepartmentId === SURGERY
    ? namesAProcedure(text)
    : hit(t, SURGERY_CUES);
  const mentionsOptical = hit(t, OPTICAL_CUES);
  const mentionsMedication = hit(t, TECH_CUES);
  // Only an unambiguous drug signal keeps a call on the medication line against
  // a clear signal from elsewhere. See TECH_CUES_STRONG.
  const mentionsMedicationClearly = hit(t, TECH_CUES_STRONG);

  /**
   * A records request on the records line stays there, whatever else it names.
   *
   * "The notes from the surgery she had on 7/30, the PCP has not got the
   * report" is a real department 16 ticket. Every subject-matter rule below
   * would pull it into Surgery on the words "the surgery", and the records team
   * would never see it. Same for "a copy of my glasses prescription".
   *
   * Scheduling is deliberately NOT covered by this guard — the operator's
   * ruling is that schedule-related requests go to the Hub from every queue,
   * and a records line is one of them.
   */
  const holdsOnRecordsLine = homeDepartmentId === MEDICAL_RECORDS && namesARecord(t);

  // 1. Appointments -> HVA Hub, from anywhere, unless it is a surgery date.
  //
  // THIS REPLACES A MANUAL MOVE. Operator, 2026-08-13: "we don't have a queue
  // for the HVA hub... those have been landing [in other queues], and then
  // they've been moving over manually into the HVA hub for our scheduling team
  // to address." Nobody answers a department 9 number; this is the handoff
  // between the queue that took the call and the team that works it, so the
  // reason has to be right or the scheduling team gets an undifferentiated pile
  // instead of a sorted queue.
  // v202 (4): an exam that already happened is history, not a booking —
  // "a copy of my glasses prescription from my eye exam" is Optical's.
  // v233: and no scheduling word that only reports a visit ("she was seen
  // today", "same-day callback") sends a drug or eyewear request there.
  if (!mentionsSurgery && !examAlreadyHappened(text) && !schedulingWordsReportAVisit(text, homeDepartmentId)) {
    for (const s of SCHEDULING) {
      if (hit(t, s.cues)) {
        if (homeDepartmentId === HVA_HUB) return null;
        // A named sub-specialty is a different scheduling problem from a
        // routine exam — different provider list, different slot length, often
        // a referral to chase first. Department 9 has reason 152 for it and it
        // has been used ONCE in 90 days, so it is asked BEFORE the six ordinary
        // appointment reasons rather than after.
        const specialist = specialistReferral(t);
        return {
          departmentId: HVA_HUB,
          departmentName: 'HVA Hub',
          requestTypeId: 32,
          requestReasonId: specialist ? 152 : s.reasonId,
          requestReason: specialist ? 'Specialist Referral Appointment' : s.reason,
          note: 'Scheduling request — taken on another line and routed here.',
        };
      }
    }
  }

  // 1b. v295: the same ruling on the optical line, for a visit asked for in
  // the third person. See OPTICAL_LINE_VISIT_ASK.
  if (homeDepartmentId === OPTICAL && opticalLineAsksForAVisit(text)) {
    return {
      departmentId: HVA_HUB,
      departmentName: 'HVA Hub',
      ...visitAskPair(t),
      note: 'Scheduling request — taken on another line and routed here.',
    };
  }

  // v202 (3): contact lenses on the medication line are Optical's — every one
  // of the 11 in the 14 days to 2026-11-10 was moved there by staff, the
  // lens-prescription renewals included. A symptom stays clinical.
  if (
    homeDepartmentId === TECH && CONTACT_LENS.test(t) &&
    !hasClinicalComplaint(text) && !LENS_SYMPTOM.test(t) && !LENS_DRUG.test(t)
  ) {
    return {
      departmentId: OPTICAL,
      departmentName: 'Optical Support',
      ...contactLensPair(t),
      requestReason: 'Contact lens request',
      note: 'Optical request — taken on another line and routed here.',
    };
  }

  // 2. Optical, when it is about eyewear and NOT about this queue's own subject.
  // A clinical complaint is not a glasses request — leave it on Surgery/HVA —
  // but an explicit appointment still goes to the Hub.
  if (
    homeDepartmentId !== OPTICAL &&
    mentionsOptical &&
    !holdsOnRecordsLine &&
    !(homeDepartmentId === TECH && mentionsMedicationClearly) &&
    !(homeDepartmentId === SURGERY && mentionsSurgery) &&
    !((homeDepartmentId === SURGERY || homeDepartmentId === HVA_HUB) && hasClinicalComplaint(text))
  ) {
    return {
      departmentId: OPTICAL,
      departmentName: 'Optical Support',
      // "General / Other" for department 1 — the receiving optician reads the
      // description. Guessing at one of the eighteen optical reasons from a
      // sentence taken on a different line would be the same mistake this whole
      // effort exists to undo.
      requestTypeId: 66,
      requestReasonId: 536,
      requestReason: 'Other - See Description',
      note: 'Optical request — taken on another line and routed here.',
    };
  }

  // 3. Surgery, when it is unmistakably about an operation. v202: on the
  // optical line the operation WORD counts too, when nothing in the request
  // is eyewear or a symptom — "urgent message for the surgical coordinator
  // about eye surgery" (2 of 2 in the window moved to Surgery by staff).
  const opticalLineOperation =
    homeDepartmentId === OPTICAL && namesAnOperationBeyondProcedure(text) && !EYEWEAR.test(t) &&
    !hit(t, TECH_CUES_STRONG) && !hasClinicalComplaint(text);
  if (
    homeDepartmentId !== SURGERY &&
    (mentionsSurgery || opticalLineOperation) &&
    !holdsOnRecordsLine &&
    !(homeDepartmentId === TECH && mentionsMedicationClearly)
  ) {
    return {
      departmentId: SURGERY,
      departmentName: 'Surgery Coordination',
      requestTypeId: 65,
      requestReasonId: 535,
      requestReason: 'Other - See Description',
      note: 'Surgery request — taken on another line and routed here.',
    };
  }

  // 4. Medication, when it is unmistakably a prescription matter.
  if (
    homeDepartmentId !== TECH &&
    mentionsMedication &&
    !holdsOnRecordsLine &&
    !mentionsSurgery &&
    !mentionsOptical
  ) {
    return {
      departmentId: TECH,
      departmentName: 'Clinical Tech Support',
      requestTypeId: 72,
      requestReasonId: 542,
      requestReason: 'Other - See Description',
      note: 'Medication request — taken on another line and routed here.',
    };
  }

  // 5. v202 (2): a question about a routine visit, on the surgery line, is the
  // HVA Hub's — the operator's "anything that's schedule related … should go
  // to the HVA hub", applied to the visits the scheduling cues do not name.
  if (homeDepartmentId === SURGERY && asksAboutARoutineVisit(text)) {
    const cued = SCHEDULING.find((s) => hit(t, s.cues));
    const newPatient = /\b(?:new patient|first[- ]time patient)\b/.test(t);
    // A cancel or reschedule word the first-person cues miss ("wants to
    // cancel her exam", "the clinic cancelled the visit") is still type 32:
    // the HVA rule reads only 32, and 69 hid these from it. The office
    // cancelling is a reschedule; the caller cancelling is a cancel.
    const changesAVisit = !cued && !newPatient
      ? RESCHEDULE_WORD.test(t) || (CANCEL_WORD.test(t) && CANCELLED_BY_THE_OFFICE.test(t))
        ? { requestTypeId: 32, requestReasonId: 147, requestReason: 'Reschedule Existing Appointment' }
        : CANCEL_WORD.test(t)
          ? { requestTypeId: 32, requestReasonId: 148, requestReason: 'Cancel Appointment' }
          : null
      : null;
    const pair = cued
      ? { requestTypeId: 32, requestReasonId: cued.reasonId, requestReason: cued.reason }
      : newPatient
        ? { requestTypeId: 32, requestReasonId: 146, requestReason: 'New Appointment Request' }
        : changesAVisit ?? { requestTypeId: 69, requestReasonId: 539, requestReason: 'Other - See Description' };
    return {
      departmentId: HVA_HUB,
      departmentName: 'HVA Hub',
      ...pair,
      note: 'Scheduling request — taken on another line and routed here.',
    };
  }

  // 6. v240: a NEW patient asking for a consult about an operation, on the
  // surgery line, is asking for a first visit, which the HVA Hub books. Rule 5
  // leaves it because it names an operation; there is no surgery to arrange
  // yet. A surgery date the caller gave (the model's `surgery_date`) keeps it
  // home, as it keeps any surgery date home.
  if (homeDepartmentId === SURGERY && newPatientAsksForAConsult(text, context.surgeryDateGiven)) {
    const specialist = specialistReferral(t);
    return {
      departmentId: HVA_HUB,
      departmentName: 'HVA Hub',
      requestTypeId: 32,
      requestReasonId: specialist ? 152 : 146,
      requestReason: specialist ? 'Specialist Referral Appointment' : 'New Appointment Request',
      note: 'New patient consult request — taken on another line and routed here.',
    };
  }

  return null;
}

/**
 * The three scheduling intents a caller can STATE rather than imply.
 *
 * ONE CALLER SINCE v236: a PATIENT on the PCP line (v128). The professional
 * route that also read it, and passed the caller's own organisation and role so
 * an employer's name could not withhold the redirect (Codex round 3 on #298),
 * was removed on 2026-11-14: PCP-line scheduling from a professional caller
 * stays in PCP Support (operator: "Keep in PCP Support"). A patient's narrative
 * is their own words, so that strip had nothing to do on this path.
 *
 * WHY THIS EXISTS BESIDE `detectCrossQueue` RATHER THAN INSIDE IT.
 *
 * `detectCrossQueue` reads prose, which is the only evidence a queue lane has:
 * a patient says what they want and the words are all we get. The PCP line is
 * different — its intake asks the caller what the call is about and stores the
 * answer as a closed enum, so on that lane the intent is a STATED FACT and the
 * description is a summary written around it.
 *
 * Reading the stated value is worth a third of the population. Measured over
 * all 217 PCP tickets, 2026-09-14: **75 carry one of these three slugs, and 25
 * of them contain no scheduling cue at all** — a narrative like "caller would
 * like to be seen before their referral expires" states the purpose in the
 * enum and never uses a word this file cues on. Prose alone leaves those 25 in
 * department 18.
 *
 * It is also the safer read on a professional line, and that is not a
 * side-benefit. `detectCrossQueue`'s subject cues fire on a caller's EMPLOYER
 * — `'surgery center'` in SURGERY_CUES routed a Loma Linda Surgery Center
 * caller's ticket to department 2 on 2026-09-08 (CAbf717457), which is still
 * open. An enum filled from a closed list has nothing in it to drift.
 *
 * THE SURGERY EXCEPTION STILL WINS, and it is enforced HERE rather than at the
 * call site so it cannot be forgotten by the next caller of this function.
 * Operator, 2026-08-13: "surgery is an exception to that hva hub rule." A
 * stated `reschedule` whose narrative names an operation is coordinator work,
 * so this declines and the request stays with the line that took it. 4 of the
 * 75 are that shape.
 *
 * BUT IT READS `OPERATION_CUES`, NOT `SURGERY_CUES` — Codex P2, PR #298, and
 * it caught this route doing the exact thing the paragraph above boasts it
 * cannot. `SURGERY_CUES` contains the literal `'surgery center'`, so a
 * referral coordinator AT a surgery centre, ringing to book an ordinary eye
 * exam, hit the exception on their EMPLOYER's name and stayed in department
 * 18. That is #99 arriving through the one line here that reads prose.
 *
 * The operator's own wording settles which list is right: "The exception is
 * the OPERATION, not the word 'reschedule'." A place that performs surgery is
 * not a surgery being performed.
 */
export type StatedSchedulingIntent = 'new' | 'reschedule' | 'cancel';

/**
 * Surgery cues that name a PLACE rather than a procedure.
 *
 * Derived by subtraction rather than written out, so this list stays visibly
 * a statement about `SURGERY_CUES` — if a future facility word is added there
 * and not here, the subtraction is where to add it. `queueRouting.test.ts`
 * asserts the two lists still differ by exactly this.
 *
 * NOT removed from `SURGERY_CUES` itself. That list is read by
 * `detectCrossQueue`, which routes on subject matter across every lane, and
 * changing it is the open #99 work that `docs/BACKEND_HANDOFF.md` requires a
 * before-and-after department-2 misroute measurement for. This narrower list
 * is used ONLY to decide whether to WITHHOLD a scheduling redirect, where a
 * false positive costs a routed ticket and can never misroute one.
 */
const SURGERY_CUES_NAMING_A_PLACE = ['surgery center'];

export const OPERATION_CUES = SURGERY_CUES.filter(
  (cue) => !SURGERY_CUES_NAMING_A_PLACE.includes(cue),
);

/**
 * Reason ids for a STATED intent, read back out of SCHEDULING so this cannot
 * drift from the cue table — the same argument that keeps `hubTaxonomy` on the
 * shared list rather than a copy of it.
 */
const STATED_SCHEDULING_REASON_ID: Record<StatedSchedulingIntent, number> = {
  new: 146,
  reschedule: 147,
  cancel: 148,
};

export function schedulingRedirectForStatedIntent(
  intent: StatedSchedulingIntent,
  text: string,
  homeDepartmentId: number,
): QueueRedirect | null {
  if (homeDepartmentId === HVA_HUB) return null;
  const t = fold(text);
  // The exception, before anything else. An operation is not front-desk
  // scheduling whatever the intake enum says — but a surgery CENTRE is an
  // employer, not an operation. See OPERATION_CUES.
  if (hitWord(t, OPERATION_CUES)) return null;

  const reasonId = STATED_SCHEDULING_REASON_ID[intent];
  const row = SCHEDULING.find((s) => s.reasonId === reasonId);
  // Unreachable while the ids above are in SCHEDULING, and `queueRouting.test.ts`
  // asserts they are. Handled rather than asserted so a future edit to the cue
  // table degrades to "keep it here" instead of throwing inside a filing tool.
  if (!row) return null;

  /**
   * NO SPECIALIST REFINEMENT ON THIS PATH — Codex P2 round 2, PR #298.
   *
   * `specialistReferral` read `SPECIALIST_CUES` over the whole narrative, and
   * on this path the narrative is dominated by the caller's own organisation
   * and role BY CONSTRUCTION — that is what the PCP intake collects. So
   * "coordinator at Example Retina Specialist", booking a routine exam, graded
   * as reason 152.
   *
   * There is no lexical way to separate that employer from a patient who
   * genuinely needs a retina specialist: the two sentences contain the same
   * string. So this stops guessing rather than guessing better — the same
   * ruling as `detectCrossQueue` not being called here at all.
   *
   * The cost is small and was checked rather than assumed: reason 152 has been
   * used ONCE in 90 days (see the note on `specialistReferral`). A refinement
   * that fires once a quarter is not worth a class of mislabelled tickets.
   *
   * `detectCrossQueue` keeps its own specialist read. That is the PATIENT path,
   * where the narrative is the caller's own words about their own care.
   */
  return {
    departmentId: HVA_HUB,
    departmentName: 'HVA Hub',
    requestTypeId: 32,
    requestReasonId: row.reasonId,
    requestReason: row.reason,
    note: 'Scheduling request — taken on another line and routed here.',
  };
}

/**
 * v314: THE OPTICAL LINE FILES ONLY OPTICAL WORK.
 *
 * Wayne's rule (2026-12-10): the optical line files real optical work
 * (glasses, contacts, lab and vendor jobs, Rx copies) and everything else
 * routes by need. A request the optical classifier could not place used to
 * file as Optical "Other" (1/66/536) whenever `detectCrossQueue` saw nothing,
 * and the Support Desk sweep of 2026-12-10 found 25 such optical-line tickets
 * staff had to move: 12 Spanish and 6 English scheduling asks, 7 results,
 * billing, records, surgery and after-hours needs. The cross-queue reader
 * misses them because they are written as reports, not asks ("has an
 * appointment in December, requests the scheduling team verify the details",
 * "is running late for her appointment", "quiere ver los resultados").
 *
 * ONLY FOR A REQUEST THE OPTICAL CLASSIFIER DID NOT CLASSIFY, and only when
 * it names nothing optical: a request with an eyewear word stays in Optical.
 * The order is the need's specificity: surgery, billing, results,
 * medication, records, then any appointment talk (the HVA Hub, whatever
 * language the caller speaks; only staff move a ticket to the OCS Hub, v320).
 */
export const OPTICAL_NEED_EYEWEAR =
  /\b(?:glasses|eyeglass(?:es)?|spectacles|frames?|lens|lenses|contacts|contact\s+lens\w*|lentes|gafas|anteojos|optician|eyewear|sunglasses|bifocals?|progressives?|lab\s+job|vendor|prescriptions?|rx|orders?|ordered|pick\s*-?\s*up|picked\s+up|repairs?|repaired|adjust\w*|fitting|receta|graduacion|pedido|armazon|recoger|recojo|reparar|reparacion|lentillas)\b/;
/**
 * The words that name eyewear itself. The rest of OPTICAL_NEED_EYEWEAR
 * (order, pick up, prescription, repair ...) are generic and must not hide a
 * records, results, medication, billing or surgery ask ("pick up a copy of
 * her medical records").
 */
export const OPTICAL_NEED_EYEWEAR_STRONG =
  /\b(?:glasses|eyeglass(?:es)?|spectacles|frames?|lens|lenses|contacts|contact\s+lens\w*|lentes|gafas|anteojos|optician|eyewear|sunglasses|bifocals?|progressives?|lab\s+job|armazon|lentillas)\b/;
/** Store hours are not a visit ask ("the schedule for opening today"). */
const OPTICAL_NEED_HOURS = /\b(?:opening|open|hours|closing|horario)\b/;
const OPTICAL_NEED_SURGERY = /\b(?:surgery|surgeries|surgical|surgeon|cataract|lasik|pre-?op|post-?op|cirugia|operacion)\b/;
const OPTICAL_NEED_BILLING = /\b(?:bill|bills|billing|billed|statement|balance|invoice|copay|co-pay|charged?|charges|payment|factura|cobro|cuenta)\b/;
const OPTICAL_NEED_RESULTS = /\b(?:results?|resultados?)\b/;
const OPTICAL_NEED_MEDICATION = /\b(?:drops|eye\s+drops|medication|medicine|pharmacy|refill|gotas|medicina|medicamento)\b/;
const OPTICAL_NEED_RECORDS =
  /\b(?:fax(?:ed|es|ing)?|paperwork|medical\s+records?|expediente|(?:copy|copies)\s+of\s+(?:(?:my|her|his|their|the)\s+)?(?:records?|notes|chart|visit))\b/;
const OPTICAL_NEED_APPOINTMENT =
  /\b(?:appointments?|appts?|visits?|scheduling|schedule[ds]?|reschedul\w*|exam|examen|eye\s+test|eyes\s+test|seen|citas?|consulta)\b/;

/**
 * A visit named as already done ("had an eye exam yesterday and wants a
 * callback") is history, not a booking, unless the text also asks to book,
 * move, cancel or confirm one (Codex P2 on #579).
 */
const VISIT_DONE =
  /\b(?:had|has\s+had|have\s+had|was\s+seen|were\s+seen|got\s+seen|came\s+in|went\s+in|been\s+in|last\s+(?:visit|exam|appointment)|(?:exam|visit|appointment|appt)\s+(?:was\s+)?(?:yesterday|last\s+\w+)|after\s+(?:her|his|their|my|the)\s+(?:eye\s+)?(?:exam|visit|appointment))\b/;
const VISIT_STILL_ASKED =
  /\b(?:cancel\w*|reschedul\w*|re-?book\w*|confirm\w*|chang\w*|postpon\w*|schedule|book|new\s+(?:appointment|appt|visit)|another\s+(?:appointment|appt|visit)|next\s+(?:appointment|visit)|wants?\s+(?:an?\s+)?(?:appointment|appt|visit|exam))\b/;
function visitIsHistory(t: string): boolean {
  return VISIT_DONE.test(t) && !VISIT_STILL_ASKED.test(t);
}

export function opticalLineNeedFor(text: string): QueueRedirect | null {
  // A denial ("this is not about surgery") is not a surgery ask (Codex P2 on #579).
  const t = fold(text).replace(SURGERY_DENIAL, ' ');
  if (!t.trim()) return null;
  // A lens named with a surgery is the implant, not eyewear ("her surgery
  // appointment ... about the lens", VA-91399, which staff moved to Surgery).
  const eyewearText = OPTICAL_NEED_SURGERY.test(t) ? t.replace(/\blens(?:es)?\b/g, ' ') : t;
  if (OPTICAL_NEED_EYEWEAR_STRONG.test(eyewearText)) return null;
  if (
    OPTICAL_NEED_EYEWEAR.test(eyewearText) &&
    !(OPTICAL_NEED_SURGERY.test(t) || OPTICAL_NEED_BILLING.test(t) || OPTICAL_NEED_RESULTS.test(t) ||
      OPTICAL_NEED_MEDICATION.test(t) || OPTICAL_NEED_RECORDS.test(t))
  ) {
    return null;
  }
  const note = 'Request taken on the optical line and routed by its need.';
  if (OPTICAL_NEED_SURGERY.test(t)) {
    return { departmentId: SURGERY, departmentName: 'Surgery Coordination', requestTypeId: 65, requestReasonId: 535, requestReason: 'Other - See Description', note };
  }
  if (OPTICAL_NEED_BILLING.test(t)) {
    return { departmentId: BILLING, departmentName: 'Billing', ...billingPairFor(text), note };
  }
  if (OPTICAL_NEED_RESULTS.test(t) || OPTICAL_NEED_MEDICATION.test(t)) {
    return { departmentId: TECH, departmentName: 'Clinical Tech Support', requestTypeId: 72, requestReasonId: 542, requestReason: 'Other - See Description', note };
  }
  if (OPTICAL_NEED_RECORDS.test(t)) {
    return { departmentId: MEDICAL_RECORDS, departmentName: 'Medical Records', requestTypeId: 58, requestReasonId: 504, requestReason: 'Other Records Request', note };
  }
  if (OPTICAL_NEED_APPOINTMENT.test(t) && !visitIsHistory(t) && !(OPTICAL_NEED_HOURS.test(t) && !/\b(?:appointments?|appts?|citas?)\b/.test(t))) {
    // The office cancelling her visit is a rebook, not a caller cancellation.
    const officeCancelled = /\b(?:clinic|office|practice|doctor|dr|staff|they|you|we|ustedes|clinica|consultorio)\s+(?:has\s+|have\s+|had\s+)?(?:cancel\w*|cancelaron)\b/.test(t);
    const pair = officeCancelled ? [147, 'Reschedule Existing Appointment']
      : /\b(?:cancel\w*|cancelar)\b/.test(t) ? [148, 'Cancel Appointment']
      : /\b(?:reschedul\w*|re-?book\w*|chang\w*|mov(?:e|ed|ing)|postpon\w*|cambiar|mover|reprogramar)\b/.test(t) ? [147, 'Reschedule Existing Appointment']
      : /\b(?:confirm\w*|verify\w*|verif\w*|details|time\s+of|what\s+time|when\s+is|running\s+late|late\s+for|check(?:ing)?\s+(?:on|if)|confirmar)\b/.test(t) ? [149, 'Appointment Confirmation Call']
      : [146, 'New Appointment Request'];
    return { departmentId: HVA_HUB, departmentName: 'HVA Hub', requestTypeId: 32, requestReasonId: pair[0] as number, requestReason: pair[1] as string,
      note: 'Scheduling request — taken on another line and routed here.' };
  }
  return null;
}
