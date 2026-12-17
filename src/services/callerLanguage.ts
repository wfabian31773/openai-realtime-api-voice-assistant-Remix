/**
 * The caller's language, for the on-call provider (Dr. Koudsi, 2026-12-12:
 * "what to do with Spanish-only callers") and for the interpreter, which
 * takes any language (Wayne, 2026-12-17: "make it robust so it gets any
 * language that it hears"). Spanish is read from the caller's own lines with
 * the director's existing Spanish reader; any other language is the one the
 * agent names on its hand-off tool, since recognising a language is the
 * model's job, not a regex's.
 */
import { looksSpanish } from "../director/director";

/** Two or more of the caller's lines read as Spanish (one can be a greeting or a name). */
export function callerSpokeSpanish(lines: readonly string[]): boolean {
  return lines.filter((l) => looksSpanish(l)).length >= 2;
}

/**
 * Canonical English names, looked up by name, native name or ISO code. Only a
 * name from this table ever reaches the interpreter's instructions, a doctor's
 * text or a briefing (Codex on #621: the field is model-written, so a free
 * phrase must never be pasted into a prompt).
 */
const LANGUAGES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Spanish", ["es", "spa", "espanol", "español", "castellano"]],
  ["Tagalog", ["tl", "tgl", "fil", "filipino", "pilipino"]],
  ["Mandarin", ["zh", "cmn", "chinese", "mandarin chinese", "中文", "普通话", "國語", "国语"]],
  ["Cantonese", ["yue", "廣東話", "广东话", "粵語"]],
  ["Vietnamese", ["vi", "vie", "tiếng việt", "tieng viet"]],
  ["Korean", ["ko", "kor", "한국어"]],
  ["Armenian", ["hy", "hye", "հայերեն"]],
  ["Farsi", ["fa", "fas", "persian", "فارسی"]],
  ["Arabic", ["ar", "ara", "العربية"]],
  ["Russian", ["ru", "rus", "русский"]],
  ["Ukrainian", ["uk", "ukr", "українська"]],
  ["Japanese", ["ja", "jpn", "日本語"]],
  ["Hindi", ["hi", "hin", "हिन्दी", "हिंदी"]],
  ["Punjabi", ["pa", "pan", "ਪੰਜਾਬੀ"]],
  ["Bengali", ["bn", "ben", "bangla", "বাংলা"]],
  ["Urdu", ["ur", "urd", "اردو"]],
  ["Gujarati", ["gu", "guj"]],
  ["Tamil", ["ta", "tam"]],
  ["Telugu", ["te", "tel"]],
  ["Thai", ["th", "tha", "ไทย"]],
  ["Khmer", ["km", "khm", "cambodian"]],
  ["Lao", ["lo", "lao", "laotian"]],
  ["Hmong", ["hmn"]],
  ["Burmese", ["my", "mya"]],
  ["Indonesian", ["id", "ind", "bahasa indonesia"]],
  ["Ilocano", ["ilo"]],
  ["Cebuano", ["ceb", "bisaya", "visayan"]],
  ["Portuguese", ["pt", "por", "português", "portugues"]],
  ["French", ["fr", "fra", "français", "francais"]],
  ["Haitian Creole", ["ht", "hat", "kreyòl", "creole"]],
  ["German", ["de", "deu", "deutsch"]],
  ["Italian", ["it", "ita", "italiano"]],
  ["Polish", ["pl", "pol", "polski"]],
  ["Romanian", ["ro", "ron", "română"]],
  ["Greek", ["el", "ell", "ελληνικά"]],
  ["Turkish", ["tr", "tur", "türkçe"]],
  ["Hebrew", ["he", "heb", "עברית"]],
  ["Amharic", ["am", "amh"]],
  ["Tigrinya", ["ti", "tir"]],
  ["Somali", ["so", "som"]],
  ["Swahili", ["sw", "swa", "kiswahili"]],
  ["Samoan", ["sm", "smo"]],
  ["Tongan", ["to", "ton"]],
  ["Mixteco", ["mixtec", "mixteco"]],
  ["Zapoteco", ["zapotec", "zapoteco"]],
  ["K'iche'", ["quc", "quiche", "k'iche", "kiche"]],
  ["Q'anjob'al", ["kjb", "kanjobal", "q'anjob'al"]],
  ["Mam", ["mam"]],
  ["American Sign Language", ["asl", "sign language"]],
];

const BY_KEY = new Map<string, string>();
for (const [name, keys] of LANGUAGES) for (const k of [name, ...keys]) BY_KEY.set(k.normalize("NFC").toLowerCase(), name);

/** Said when the caller does not speak English but the language is not one we recognise. */
export const OTHER_LANGUAGE = "Other";

/**
 * The language's canonical name for a doctor's text, a briefing or the
 * interpreter, or null when there is none or it is English. "es" is the stored
 * code for Spanish. A non-English value we do not recognise is OTHER_LANGUAGE:
 * the interpreter still joins and finds the language by ear, but no free text
 * from the model is ever repeated.
 */
export function callerLanguageName(language: string | null | undefined): string | null {
  const key = (language ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  if (!key || /^(en|eng|english|ingl[eé]s|unknown|none|n\/?a)$/.test(key)) return null;
  if (key === OTHER_LANGUAGE.toLowerCase()) return OTHER_LANGUAGE;
  return BY_KEY.get(key) ?? OTHER_LANGUAGE;
}

/**
 * The language stored on an escalation: "es" when the caller's own lines are
 * Spanish, otherwise the non-English language the agent named, otherwise none.
 */
export function escalationCallerLanguage(lines: readonly string[], named?: string | null): string | undefined {
  if (callerSpokeSpanish(lines)) return "es";
  const name = callerLanguageName(named);
  if (!name) return undefined;
  return name === "Spanish" ? "es" : name;
}
