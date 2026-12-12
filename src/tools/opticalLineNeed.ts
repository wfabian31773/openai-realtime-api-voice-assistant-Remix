import { opticalLineNeedFor, type QueueRedirect } from './queueRouting';
import { describesASymptom } from './symptomRead';

/**
 * v314: where an optical-line request the optical classifier
 * could not place goes, by its need (`opticalLineNeedFor`).
 *
 * v320 (Wayne, 2026-12-11): the caller's language does not pick the
 * department. A Spanish caller's appointment talk goes to the HVA Hub (9 /
 * type 32) exactly like an English caller's; only staff move a ticket to the
 * OCS Hub.
 */
export function opticalLineNeedRedirect(text: string): QueueRedirect | null {
  // A request that carries a symptom is never moved on a guess (Codex on #579):
  // it files where it did before this reader, with the clinical handling there.
  if (describesASymptom(text)) return null;
  return opticalLineNeedFor(text);
}
