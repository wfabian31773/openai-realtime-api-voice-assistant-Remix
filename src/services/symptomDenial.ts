/**
 * The after-hours gate's denial helpers, in a leaf module so the urgent
 * symptom list (src/config/urgentSymptomList.ts) can read them without
 * importing the gate, which imports the list. Moved verbatim from
 * afterHoursEscalationGate.ts; the gate re-exports withoutDeniedSymptoms.
 */

/**
 * #543 Codex P2: a symptom the text DENIES is not evidence for the ring
 * combinations ("eye bleeding, no pain or vision changes"; "floaters with no
 * vision changes"). "no longer" is not a negator ("I can no longer see"), and
 * "can't see" is untouched because "see" is not a governed word.
 */
// Review E #10: the list's other categories deny the same way ("no chemical
// splash", "no curtain", "have not lost vision").
const DENIED_GOVERNED =
  "(?:pain|painful|hurt\\w*|ache\\w*|aching|sore|dolor|duele\\w*|vision|sight|visual|blur\\w*|cambios?|nausea\\w*|vomit\\w*|halos?|n[aá]useas?|v[oó]mitos?|discharge|pus|bleed\\w*|blood|sangr\\w*|secreci[oó]n|pressure|presi[oó]n|flash\\w*|destellos?|injur\\w*|trauma|golpe|floaters?|tear|tears|torn|chemicals?|splash\\w*|curtain\\w*|shadow|veil|detach\\w*)";
const DENIED_FILLER =
  "(?:(?:any|other|real|new|more|significant|major|have|having|had|has|experiencing|reported|reports|eye|eyes|my|his|her|their|the|in|of|to|change|changes|loss|decrease|decreased|worsening|lost|losing|lose|chemical|tengo|tiene|ning[uú]n|ninguna|el|la|los|las|de|en|su|mi)\\s+){0,3}";
/**
 * #543 Codex round 5: only the DENIED WORDS are removed, never the rest of the
 * clause, so "no pain and seeing flashes" keeps its flashes. A negator, at most
 * three filler words from a closed list ("no new eye pain", "doesn't have any
 * discharge"), the governed word, then any "or X" / "nor X" / "ni X" / "o X"
 * the same negator covers ("no pain or vision changes"). "and" never extends a
 * denial ("no pain and vision loss" keeps the vision loss).
 */
const DENIED_SYMPTOM_CLAUSE = new RegExp(
  `(?:\\b(?:no(?!\\s+longer)|not|without|denies|denied|sin)\\b|n't)\\s+${DENIED_FILLER}${DENIED_GOVERNED}\\b` +
    `(?:\\s+(?:or|nor|o|ni)\\s+${DENIED_FILLER}${DENIED_GOVERNED}\\b)*`,
  'g',
);
export function withoutDeniedSymptoms(text: string): string {
  return text.replace(DENIED_SYMPTOM_CLAUSE, ' ');
}

/**
 * #543 Codex P2: "I don't have severe eye pain" is not caller-stated severe
 * pain. A severe-pain match counts only when no negator sits in the few words
 * before it. "never" is not a negator here ("never had pain this severe").
 */
const NEGATOR_BEFORE = /(?:\b(?:no|not|without|sin)\b|n't)\s+(?:[a-z']+\s+){0,3}$/;
export function affirmedMatch(re: RegExp, text: string): boolean {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  for (const m of text.matchAll(g)) {
    if (!NEGATOR_BEFORE.test(text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0))) return true;
  }
  return false;
}
