/**
 * v313 — A RECORDS ASK FILES TO MEDICAL RECORDS, FROM EVERY LINE.
 *
 * Operator, 2026-12-10, on VA-95120: a caller on the optical line asked for
 * medical records. The optical tool filed it to Optical Support (dept 1, reason
 * 536 "Other - See Description"), staff moved it to the HVA Hub, and it reached
 * Medical Records only by hand. "What part of this ticket regards optical?"
 *
 * `queueRouting.ts` used to say Medical Records was "a HOME department, never a
 * destination": nothing redirected into it. That rule is retired for one class
 * of request, a RECORDS ASK, read here and nowhere else:
 *
 *   records_copy                 copies of records, a chart, notes, a report,
 *                                a visit summary or history, or a records form
 *                                or letter (also the shared records reader,
 *                                `recordsLinePurpose`);
 *   chart_audit                  a chart pull, chart review or audit (Optum,
 *                                a health plan, HEDIS, risk adjustment);
 *   seen_verification            a payer or office verifying that a patient
 *                                or member was seen, or a date of service;
 *   past_dates_or_history        the dates or history of a past surgery or
 *                                visit, or who performed it;
 *   clearance_to_another_doctor  a clearance, report or notes to be sent to
 *                                another doctor;
 *   records_fax_number           the records fax number.
 *
 * What it is NOT, and keeps the routing it had: a glasses or contact-lens
 * prescription (staff file those in Optical and in Medical Records alike; not
 * decided here), a prescription to be filled (Tech Support), what results mean
 * (clinical), a future surgery date (Surgery), an appointment ask (HVA Hub).
 *
 * Read over the caller's request only. Lines we generate (routing notes,
 * delivery lines, intake gaps, lookup results) are removed first, so a note
 * can never be its own evidence.
 */
import { recordsLinePurpose, recordsLineRedirect, recordsRequestText } from '../../shared/records-request-intent';
import { classifyRecordsRequest, MEDICAL_RECORDS_DEPARTMENT_ID } from './medicalRecordsTaxonomy';

export { MEDICAL_RECORDS_DEPARTMENT_ID };

/** Lines this repo writes onto a ticket description. Never caller evidence. */
const GENERATED_LINE =
  /^\s*(?:[\w ]+ request\s*[-—–]+\s*taken on (?:another|the [\w-]+) line and routed here\.?|Patient called the PCP Support line\.?|Deliver by (?:FAX|EMAIL|MAIL)\b.*|Records? (?:to be )?deliver\w*.*|(?:Records )?delivery method\b.*|Callback number\b.*|Caller callback number\b.*|\[Intake incomplete\b.*|NOT CAPTURED ON THE CALL\b.*|Last visit on record\b.*|Callback \+?\d[\d ()+-]* reaches\b.*|Request taken on another line and routed by its subject\.?|[\w ]+ request\s*[-—–]+\s*taken on the [\w-]+ line and routed here\b.*|Caller asked to reach the on-call team\..*|No [\w ]*found in visit history\b.*|(?:No (?:upcoming )?appointments? (?:on record|found)|Last provider (?:on record|seen))\b.*)\s*$/i;

export function callerRequestText(text: string): string {
  return recordsRequestText(String(text ?? ''))
    .split(/\r?\n/)
    .filter((line) => !GENERATED_LINE.test(line))
    .join('\n')
    .trim();
}

const fold = (s: string) =>
  String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’‘]/g, "'");

/**
 * "Record" that is not a document: "the record shows", "on her record", "no
 * matching patient record", "appointment records were found". Read as a
 * document, every lookup sentence would be a records ask.
 */
const RECORD_NOT_A_DOCUMENT = [
  /\b(?:the|our|her|his|their|patient's|your|my)?\s*records?\s+(?:shows?|showed|says?|said|indicates?|lists?|confirms?|has|have|had|does(?:n't| not)|did(?:n't| not)|is|was)\b/g,
  /\b(?:on|in|per|according to|from|against|with)\s+(?:the|our|her|his|their|your|my|file|patient's)?\s*(?:patient\s+)?records?\b(?!\s+(?:request|copy|copies|department|dept|office))/g,
  /\b(?:matching|matched|existing|no|any|appointment|scheduling|patient)\s+(?:patient\s+)?records?\s+(?:found|on file|matched|returned|could|were|was)\b/g,
  /\b(?:no|any)\s+(?:matching\s+|existing\s+)?(?:patient\s+)?records?\b(?!\s+(?:request|copy|copies))/g,
  /\brecorded\b|\brecording\b|\bfor the record\b|\bon file\b/g,
  /\b(?:medical\s+)?records?\s+(?:team|staff|department|dept)\s+(?:to\s+)?(?:follow|call|reach|get back|contact)\w*\b/g,
  /\b(?:calling from|called|calling|call|reached|reach|transferred to)\s+(?:the\s+)?(?:medical\s+)?records(?:\s+(?:office|department|dept|line))?\b/g,
  /\b(?:do not|don't|dont|does not|doesn't|did not|didn't|no longer|never)\s+(?:need|needs|want|wants|request|requested|asked for)\s+(?:any\s+|the\s+|my\s+|her\s+|his\s+)?(?:medical\s+)?(?:records?|notes|reports?|cop(?:y|ies))\b/g,
  /\b(?:appointment|scheduling|visit|insurance|billing|pharmacy)\s+records?\b/g,
];

/** Every records ask matches this; most text that matches it is not one. */
export const RECORDS_ASK_GATE =
  /record|chart|\bfax|\bcop(?:y|ies)\b|\bcopias?\b|clearance|audit|optum|hedis|risk adjustment|\bseen\b|treated|verif|valid|histor|dates?\b|\bwhen\b|\bwho\b|report|notes?\b|summary|results?|imaging|letter|form\b|paperwork|\bproof\b|\broi\b|release|subpoena|fmla|disability|transcription|medical file|pre-?ops?\b|diagnos|findings|expediente|registro|informe|constancia|comprobante/;

/** A prescription copy is Optical's or Tech Support's; taken out before reading. */
const PRESCRIPTION =
  /\b(?:(?:a|an|the|my|her|his|their|our|new|current|updated|latest|last|recent|most|glasses|eyeglass(?:es)?|eyewear|contacts?|lens(?:es)?|spectacle|vision|eye|medication|medicine)\s+)*(?:prescriptions?|rx|recetas?)(?:\s+(?:numbers?|history|printout))?\b/g;

const ASK = String.raw`(?:need|needs|needed|want|wants|wanted|request|requests|requested|requesting|asking for|asks for|asked for|would like|looking for|calling for|calling about getting|get|getting|obtain|send|sent to|resend|fax|email|mail|pick up|necesita|necesito|quiere|quiero|solicita|pide)`;
const DOC_NOUN = String.raw`(?:(?:medical|clinical|visit|office|consult(?:ation)?|progress|chart|surgery|surgical|operative|op|exam|retinal|diabetic|eye|doctor'?s?|ophthalmology|optometry|treatment|last|latest|most|recent|all|full|complete|prior|previous|past|old|pre-?op|post-?op|imaging)\s+)*(?:(?<!\bto )records?|notes|(?<!\bto )reports?|medical file|summary of (?:his|her|my|their|the) visits?|visit summary|summary of (?:the|his|her|my|their) (?:last |recent )?(?:visit|exam|appointment)|treatment history|medical history|transcriptions?|documentation|pre-?ops)\b(?!\s+(?:verified|checked|reviewed|show|shows|showed))`;
const DOC_ASK = new RegExp(String.raw`\b${ASK}\b(?:(?!\brxcopy\b)[^.!?\n]){0,60}?\b${DOC_NOUN}`);
const COPY_OF =
  /\b(?:copy|copies|printout|print out|copia|copias)\s+(?:of|de)\s+(?:(?:a|an|the|my|her|his|their|our|your|all|last|latest|recent|most|prior|previous|[a-z]+'s|sus?|los|las|el|la)\s+)*(?:(?!rxcopy\b|from\b|for\b|so\b|to\b|with\b|at\b|that\b|and\b)[a-z-]+\s+){0,3}?(?:records?|charts?|notes|reports?|exams?|visits?|transcriptions?|files?|history|paperwork|documentation|summary|everything|consults?|imaging|scans?|tests?|(?<!signature )forms?|expediente|registros?|informes?|notas)\b/;

/** The caller named the department's work: medical records, a medical file, a records request. */
const RECORDS_NAMED =
  /\bmedical (?:records?|files?|charts?)\b|\brecords? requests?\b|\b(?:send|fax|forward|transfer|email|mail)\w*\s+(?:(?:his|her|my|their|the|all|past|prior|old|previous|[a-z]+'s)\s+)*records?\s+to\b(?!\s+(?:azul|us|our|the office|this office))|\b(?:consult|clinical|clinic|contact|progress|chart|office visit|office|visit) notes?\b/;

/** Records that were asked for and have not arrived: "the notes were never sent to her doctor". */
const RECORDS_NOT_RECEIVED =
  /\b(?:the|her|his|my|their|our|visit|exam|medical|consult|clinical|office|appointment|surgery|surgical)\s+(?:notes|records?|reports?|charts?)\b[^.!?]{0,30}\b(?:never|not|weren't|wasn't|haven't|hasn't|have not|has not)\s+(?:been\s+)?(?:sent|received|faxed|gotten|arrived)\b|\bhas(?:n't| not) (?:got|gotten|received) the (?:notes|records?|report)\b/;

const CHART_AUDIT =
  /\b(?:charts?|records?)\s+(?:pulls?|retrievals?|reviews?|audits?|chase)\b|\bhedis\b|\brisk adjustment\b|\b(?:medicare|medicaid)\s+(?:risk|advantage)\s+(?:review|audit)\b|\b(?:medical\s+)?records?\s+retrieval\b|\baudit\w*\b[^.!?]{0,60}\b(?:charts?|records?|members?|claims?)\b|\b(?:charts?|records?|members?)\b[^.!?]{0,60}\baudit\w*\b|\boptum\b[^.!?]{0,80}\b(?:records?|charts?|notes|review|audit)\b/;

const SEEN_VERIFICATION =
  /\b(?:verify|verifying|verification|validate|validating|confirm|confirming|check|checking|whether|if)\b[^.!?]{0,80}\b(?:was|were|has been|have been|had been|ever been|is being)\s+(?:seen|treated|examined)\b(?!\s+(?:before|here before)\b)(?![^.!?]{0,15}\bor scheduled\b)|\bmembers?\b[^.!?]{0,60}\b(?:was|were|been)\s+(?:seen|treated)\b|\bdates? of service\b(?![^.!?]{0,40}\b(?:upcoming|next)\b)/;

const FUTURE_OR_SCHEDULING =
  /\b(?:upcoming|next|will|going to|scheduled for|reschedul\w*|schedul\w*|cancel\w*|book\w*|postpon\w*|when is|when will|when can|when should)\b/;
const PAST_PROCEDURE =
  /\b(?:surger(?:y|ies)|procedures?|operations?|lasik|prk|laser(?: surger(?:y|ies)| treatments?| procedures?)?|visits?|exams?)\b/;
const PAST_DATES_OR_HISTORY =
  /\b(?:dates?|what day|what year)\s+(?:of|for|when)\b(?!\s+(?:birth|nacimiento)\b)[^.!?]{0,60}\b(?:had|did|done|performed|prior|previous|past|last year|both|two|three|all)\b|\b(?:know|asking|asks|wants?|needs?|find out|remember|tell (?:me|her|him|them|us))\b[^.!?]{0,20}\bwhen\s+(?:he|she|i|they|the patient|we)\s+(?:had|did)\s+(?:(?:the|his|her|my|their|a|an|both|two)\s+)?(?:[a-z-]+\s+)?(?:surger|procedure|operation|lasik|laser|prk)|\b(?:surgical|surgery|procedure|treatment) history\b|\bhistory of (?:(?:her|his|my|their|the|patient's)\s+)?(?:surger(?:y|ies)|procedures?|treatments?)\b|\b(?:wants? to know|needs? to know|would like to know|find out|asking|asks)\b[^.!?]{0,30}\bwho\s+(?:did|performed|operated)\b|\bnames?\s+(?:of the (?:doctors?|surgeons?)\s+)?who\s+(?:did|performed|operated)\b/;

const CLEARANCE_TO_ANOTHER_DOCTOR =
  /\b(?:send|resend|re-send|fax|refax|re-fax|forward|email|mail|sent|faxed)\b[^.!?]{0,60}\b(?:clearance|consult(?:ation)? (?:notes?|reports?|letters?)|reports?|notes|findings)\b[^.!?]{0,60}\bto\s+(?:(?:the|her|his|my|their|patient's|joseph's|a|an|another|new|other)\s+)*(?:pcp|primary(?: care)?(?: doctor| physician)?|doctor|doctors|physician|dr\.?|surgeon|cardiologist|neurologist|specialist|provider|endocrinologist|internist)\b|\b(?:medical|surgical|pre-?op(?:erative)?|cardiac)\s+clearance\b[^.!?]{0,60}\b(?:sent|faxed|forwarded)\s+to\s+(?:(?:the|her|his|my|their|[a-z]+'s)\s+)*(?:pcp|primary(?: care)?(?: doctor| physician)?|doctor|physician|dr\.?|cardiologist|specialist|provider)\b/;

const RECORDS_FAX =
  /\bfax(?:\s*(?:number|no\.?|#|line))\b(?:(?!\b(?:cop(?:y|ies)|send\w*|e-?mail\w*|mail\w*|forward\w*|release\w*)\b)[^.!?]){0,40}\b(?:medical\s+)?records?\b|\b(?:medical\s+)?records?(?:\s+(?:department|office|dept)(?:'s)?)?\s+fax(?:\s*(?:number|no\.?|#|line))?\b/;

const INTERPRETATION =
  /\b(?:understand\w*|explain\w*|interpret\w*|go(?:ing)?\s+over|make\s+sense\s+of|what\s+(?:\w+\s+){0,5}means?)\b/;
const WANTS_THE_DOCUMENT =
  /\b(?:cop(?:y|ies)|send\w*|sent|fax\w*|e-?mail\w*|mail\w*|print\w*|pick\s+up|release\w*|transfer\w*|forward\w*)\b/;

const EXPLICIT_RECORDS_COPY =
  /(?<!\b(?:not|don't|dont|never|no)\s+(?:\w+\s+){0,2})\b(?:cop(?:y|ies)\s+of\s+(?:\w+\s+){0,3}(?:chart|records?|file|notes?|reports?|summary|results?)|medical\s+records?|(?:send|fax|e-?mail|mail|forward|transfer)\w*\s+(?:\w+\s+){0,3}(?:chart|records?|notes?|reports?|summary|results?|letter))\b/;

const APPOINTMENT_ASK =
  /\b(?:reschedul\w*|rebook\w*|cancel\w* (?:my|her|his|their|the|an?) (?:appointment|appt|visit|exam)|(?:make|book|schedule|get|set up|need|needs|want|wants) (?:an? |my |her |his )?(?:new )?(?:appointment|appt)|(?:make|book|schedule|set up) (?:an? |my |her |his )?(?:new |follow-?up )?(?:visit|exam|follow-?up)|(?:a|another) new appointment|next appointment|when is (?:my|her|his|their|the) (?:next )?(?:appointment|appt|visit))\b/;

export type RecordsAskKind =
  | 'records_copy'
  | 'chart_audit'
  | 'seen_verification'
  | 'past_dates_or_history'
  | 'clearance_to_another_doctor'
  | 'records_fax_number';

/**
 * Does this request ask Medical Records for something? The kind, or null.
 * Read over the request the caller made (a tool's description).
 */
export function recordsAskKind(text: string): RecordsAskKind | null {
  return recordsAskEvidence(text)?.kind ?? null;
}

/** The kind and the rule that read it (tests and the replay read the rule). */
export function recordsAskEvidence(text: string): { kind: RecordsAskKind; rule: string } | null {
  const request = callerRequestText(text);
  let t = fold(request);
  if (!t.trim() || !RECORDS_ASK_GATE.test(t)) return null;
  for (const re of RECORD_NOT_A_DOCUMENT) t = t.replace(re, ' ');
  const withoutPrescriptions = t.replace(PRESCRIPTION, ' rxcopy ');
  if (CHART_AUDIT.test(t)) return { kind: 'chart_audit', rule: 'chart_audit' };
  // Wayne, 2026-12-10: a "seen or scheduled" check with the PCP stays with PCP.
  const pcpCheck = /\b(?:pcp|primary\s+care|primary\s+(?:doctor|physician|provider))\b|\bseen\s+or\s+scheduled\b|\bscheduled\s+or\s+seen\b/.test(t);
  if (!pcpCheck && SEEN_VERIFICATION.test(t)) return { kind: 'seen_verification', rule: 'seen_verification' };
  if (CLEARANCE_TO_ANOTHER_DOCTOR.test(t)) return { kind: 'clearance_to_another_doctor', rule: 'clearance' };
  if (RECORDS_FAX.test(t)) {
    // Codex P2 on #580 (870e94e): a copy asked for beside the fax number is
    // still a records ask, or the sweep could treat it as answered and drop it.
    const rest = t.replace(new RegExp(RECORDS_FAX.source, 'g'), ' ');
    const other = rest.trim() ? recordsAskEvidence(rest) : null;
    return other && other.kind !== 'records_fax_number' ? other : { kind: 'records_fax_number', rule: 'records_fax' };
  }
  // Codex P2 on #580 (9995a66, 870e94e): help understanding a report or notes
  // is a clinical question, not a request for the document, unless a copy is
  // asked for too.
  const interpretOnly = INTERPRETATION.test(t) && !WANTS_THE_DOCUMENT.test(t);
  // Codex P2 on #580 (5dc9ba4): an appointment named only as the purpose
  // ("a copy of her chart to take to her next appointment", "send my records
  // before I schedule") does not veto an explicit copy of the chart or records.
  const appointmentAsk = (APPOINTMENT_ASK.test(t) && !EXPLICIT_RECORDS_COPY.test(withoutPrescriptions)) || interpretOnly;
  if (!appointmentAsk && DOC_ASK.test(withoutPrescriptions)) return { kind: 'records_copy', rule: 'doc_ask' };
  if (!appointmentAsk && COPY_OF.test(withoutPrescriptions)) return { kind: 'records_copy', rule: 'copy_of' };
  if (!appointmentAsk && RECORDS_NAMED.test(withoutPrescriptions)) return { kind: 'records_copy', rule: 'records_named' };
  if (!appointmentAsk && RECORDS_NOT_RECEIVED.test(withoutPrescriptions)) return { kind: 'records_copy', rule: 'records_not_received' };
  if (PAST_DATES_OR_HISTORY.test(t) && PAST_PROCEDURE.test(t) && !FUTURE_OR_SCHEDULING.test(t)) {
    return { kind: 'past_dates_or_history', rule: 'past_dates' };
  }
  return null;
}

export function asksForRecords(text: string): boolean {
  return recordsAskKind(text) !== null;
}

export interface RecordsRedirect {
  departmentId: number;
  departmentName: 'Medical Records';
  requestTypeId: number;
  requestReasonId: number;
  requestReason: string;
  note: string;
  kind: RecordsAskKind;
}

/** The note a redirected ticket carries, so staff can see how it arrived. */
export const RECORDS_REDIRECT_NOTE = 'Medical Records request — taken on another line and routed here.';

/** Medical Records' own pair for this ask (a records reason, else its catch-all). */
export function recordsRedirectFor(text: string): RecordsRedirect | null {
  const kind = recordsAskKind(text);
  if (!kind) return null;
  const { classification } = classifyRecordsRequest(callerRequestText(text));
  return {
    departmentId: MEDICAL_RECORDS_DEPARTMENT_ID,
    departmentName: 'Medical Records',
    requestTypeId: classification.requestTypeId,
    requestReasonId: classification.requestReasonId,
    requestReason: classification.requestReason,
    note: RECORDS_REDIRECT_NOTE,
    kind,
  };
}

/**
 * v313: where a records-line request files. `recordsLineRedirect` (the copy
 * shared with the ticketing app, pinned to it) reads a records ask it has no
 * words for as "unknown" and sends it to the HVA Hub, and reads some as
 * another team's: "the dates of both laser surgeries" (Surgery), "Molina
 * validating a member was seen" and "the records fax number" (the Hub), a
 * doctor's office asking for notes (PCP Support). Over 30 days staff moved 30
 * records-line tickets from those queues back into Medical Records by hand.
 *
 *   - a records ask stays in Medical Records, whatever else the reader saw;
 *   - everything else is the shared reader's decision, unchanged: an appointment,
 *     an office's address or phone, a portal account, a request it cannot read
 *     at all, still goes to the HVA Hub; billing, optical, clinical and surgery
 *     requests still go to their teams.
 *
 * Urgent symptoms never reach this: the records tools file them on their own
 * urgent route first.
 */
export function recordsLineDestination(text: string): ReturnType<typeof recordsLineRedirect> {
  if (asksForRecords(text)) return null;
  // Wayne, 2026-12-10: a check whether a member was seen or scheduled with
  // their PCP stays with PCP Support (R-008 leaves PCP its own path).
  const asked = fold(callerRequestText(text));
  if (PCP_SEEN_CHECK.test(asked)) {
    return {
      departmentId: 18,
      departmentName: 'PCP Support',
      requestTypeId: 80,
      requestReasonId: 550,
      requestReason: 'Other - See Description',
      note: 'PCP Support request — taken on the records line and routed here.',
    } as NonNullable<ReturnType<typeof recordsLineRedirect>>;
  }
  // Wayne, 2026-12-10 (ruling on #580): a prescription copy or test results
  // stay in Medical Records on the records line. Staff kept or moved all 18
  // such tickets of 2026-11-10..12-10 into Medical Records by hand.
  // Where the shared reader already sends one to a team that fills or
  // explains it (Tech), that stands; a copy it would park in the HVA Hub, or
  // leave here, files to Medical Records.
  const shared = recordsLineRedirect(text);
  if (shared?.departmentId === 9 && wantsAPrescriptionOrResults(text)) return null;
  if (shared) return shared;
  return null;
}

/** "seen or scheduled", or seen / scheduled with or by the PCP (not a records request from a PCP office). */
const PCP_SEEN_CHECK =
  /\bseen\s+or\s+scheduled\b|\bscheduled\s+or\s+seen\b|\b(?:seen|scheduled|established)\s+(?:with|by|at)\s+(?:(?:their|her|his|my|the|a|an|our)\s+)?(?:pcp|primary\s+care|primary\s+(?:doctor|physician|provider))\b/;
/** A prescription asked for as a copy or sent somewhere (not a refill or a new prescription). */
const PRESCRIPTION_COPY =
  /\b(?:cop(?:y|ies)|send\w*|sent|e-?mail\w*|fax\w*|mail\w*|print\w*|text\w*|forward\w*|need\s+my|get\s+my|have\s+my|want\s+my|like\s+my)\b(?:\s+\w+){0,6}?\s+(?:prescriptions?|rx|recetas?)\b|\b(?:prescriptions?|rx|recetas?)\b(?:\s+\w+){0,3}?\s+(?:cop(?:y|ies)|sent|e-?mailed|faxed|mailed|printed|texted)\b/;
const TEST_RESULTS =
  /\b(?:(?:test|lab|labs|oct|scan|imaging|visual\s+field|field|mri|ct|blood\s*work|biopsy|pathology|exam)\s+)?results?\b|\bresultados?\b/;
/** A prescription copy (asked for, or sent somewhere) or test results, read from the request. */
export function wantsAPrescriptionOrResults(text: string): boolean {
  const t = fold(callerRequestText(text))
    .replace(/\b(?:do not|don't|dont|no longer|never|not)\s+(?:\w+\s+){0,4}?(?:results?|prescriptions?|rx)\b/g, ' ');
  const fulfilment = /\b(?:refill\w*|renew\w*|transfer\w*|pharmacy|new\s+prescriptions?|written\s+for)\b/.test(t);
  return (PRESCRIPTION_COPY.test(t) && !fulfilment) || TEST_RESULTS.test(t);
}

/**
 * v313 (VA-96102): is there Medical Records work in this sentence that has to
 * be logged even when the agent answered the caller on the call? The CAP SOP
 * logs every access request, so a records ask, a correction or a withdrawal is
 * always work. The records fax number, given on the call, is not: it is
 * information, like an office's address. An appointment time, an address or a
 * phone number read out on the records line is not records work at all.
 */
export function recordsWorkToLog(sentence: string | undefined | null): boolean {
  const text = String(sentence ?? '').trim();
  if (!text) return true; // nothing to read: never drop it on a guess
  const kind = recordsAskKind(text);
  // A prescription copy or test results are Medical Records work too: never
  // dropped as answered on the call, even beside the fax number (Codex P2 on
  // #580, 53c4a7a; Wayne, 2026-12-10).
  if (wantsAPrescriptionOrResults(text)) return true;
  if (kind === 'records_fax_number') return false;
  if (kind) return true;
  const purpose = recordsLinePurpose(callerRequestText(text));
  return purpose === 'records' || purpose === 'amendment' || purpose === 'cancellation';
}

/**
 * v313 (Wayne, 2026-12-10, ai-bridge #124 direction): an urgent symptom always
 * wins over a records ask in the same sentence, from any source. What a
 * records ask names as its SUBJECT is not a symptom happening now ("records
 * for her retinal detachment repair", "a records request for a flashes visit
 * in 2023"), so that phrase is taken out before urgency is read; everything
 * else the caller said ("because she suddenly has a curtain over her vision",
 * "; she has severe eye pain since this morning") is read as it stands.
 * The subject stops at the first "and", "with", or onset word ("suddenly",
 * "lost", "can't"), or at a colon, dash, bracket or line break, so a symptom
 * joined on after the subject is never erased (Codex P1s on #580, 246c2ac,
 * 1b96aa5).
 */
const RECORDS_SUBJECT =
  /\b(?:records?|charts?|notes|reports?|files?|history)\s+(?:requests?\s+)?(?:for|from|of|about|regarding|on|after)\s+(?:(?!\b(?:because|but|since|now|currently|today|tonight|right\s+now|and|plus|also|while|with|suddenly|sudden|just|started|starting|lost|losing|can'?t|cannot|having|has|have|is|was)\b|\s+-\s)[^.;,!?:\n()\u2013\u2014"])*/gi;
/** A legal matter's name ("a personal injury case") is not an injury to the eye now. */
const LEGAL_MATTER = /\b(?:personal\s+injury|(?:injury|accident|auto|car|workers'?\s+comp\w*)\s+(?:case|claim|lawsuit|attorney|lawyer|law\s+firm|matter))\b/gi;
export function withoutRecordsSubjects(text: string): string {
  return text.replace(RECORDS_SUBJECT, ' ').replace(LEGAL_MATTER, ' ');
}
