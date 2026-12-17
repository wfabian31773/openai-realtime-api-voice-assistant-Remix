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
 * The language's name for a doctor's text or briefing, or null when there is
 * none or it is English. "es" is the stored code for Spanish; anything else is
 * the name the agent gave, kept to letters, spaces and hyphens.
 */
export function callerLanguageName(language: string | null | undefined): string | null {
  const raw = (language ?? "").trim();
  if (!raw) return null;
  if (/^es$/i.test(raw)) return "Spanish";
  const name = raw.replace(/[^\p{L} \-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 30);
  if (!name || /^(en|english|ingl[eé]s|unknown|none|n\/?a)$/i.test(name)) return null;
  return name.charAt(0).toUpperCase() + name.slice(1);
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
