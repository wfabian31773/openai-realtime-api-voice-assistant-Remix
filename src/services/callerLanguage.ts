/**
 * The caller's language, for the on-call provider (Dr. Koudsi, 2026-12-12:
 * "what to do with Spanish-only callers"). Read from the caller's own lines
 * with the director's existing Spanish reader; never from the model's words.
 */
import { looksSpanish } from "../director/director";

/** Two or more of the caller's lines read as Spanish (one can be a greeting or a name). */
export function callerSpokeSpanish(lines: readonly string[]): boolean {
  return lines.filter((l) => looksSpanish(l)).length >= 2;
}
