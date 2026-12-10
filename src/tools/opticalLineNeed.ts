import { opticalLineNeedFor, type QueueRedirect } from './queueRouting';
import { describesASymptom } from './symptomRead';
import {
  isSpanishLanguage,
  OCS_HUB_DEPARTMENT_ID,
  SPANISH_OUTREACH_REQUEST_TYPE_ID,
  SPANISH_OUTREACH_SCHEDULING_REASON_ID,
  SPANISH_OUTREACH_SCHEDULING_REASON,
} from '../services/spanishSchedulingToOcs';

/**
 * v315 (provisional): where an optical-line request the optical classifier
 * could not place goes, by its need (`opticalLineNeedFor`), with a Spanish
 * caller's appointment talk sent to the OCS Hub.
 *
 * The general override (`routeSpanishSchedulingToOcs`) moves only a new
 * appointment or a reschedule (R-028); a Spanish confirmation or cancel stays
 * in the HVA Hub on the legacy path. The routing contract files all four to
 * the OCS Hub for a Spanish caller (R-028 new/reschedule, R-030
 * cancel/confirm), and staff moved 6 of the 12 Spanish optical-line tickets
 * of the 2026-12-10 sweep there from a confirmation ask. So on this path the
 * Hub is chosen here, with the same triple the override files.
 */
export function opticalLineNeedRedirect(text: string, language: string | undefined): QueueRedirect | null {
  // A request that carries a symptom is never moved on a guess (Codex on #579):
  // it files where it did before this reader, with the clinical handling there.
  if (describesASymptom(text)) return null;
  const need = opticalLineNeedFor(text);
  if (!need) return null;
  if (need.departmentId === 9 && need.requestTypeId === 32 && isSpanishLanguage(language)) {
    return {
      ...need,
      departmentId: OCS_HUB_DEPARTMENT_ID,
      departmentName: 'OCS Hub',
      requestTypeId: SPANISH_OUTREACH_REQUEST_TYPE_ID,
      requestReasonId: SPANISH_OUTREACH_SCHEDULING_REASON_ID,
      requestReason: SPANISH_OUTREACH_SCHEDULING_REASON,
    };
  }
  return need;
}
