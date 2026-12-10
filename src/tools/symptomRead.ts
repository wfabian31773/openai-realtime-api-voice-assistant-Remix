import { hasClinicalComplaint } from './requestClassification';
import { CALLER_SYMPTOM } from '../services/symptomCorroboration';

/**
 * The symptom test the optical-line need reader and the teardown sweep
 * share. Moved out of requestSweep.ts (v315) so the live filing tool reads
 * the same words as the sweep (Codex on #579: the live fallback had no
 * symptom guard).
 *
 * The caller-symptom lexicon the after-hours gate reads, plus "seeing double"
 * (see the v253/v254 notes in requestSweep.ts).
 */
const SEES_DOUBLE = /\b(?:seeing|see|sees|saw) double\b|\bveo doble\b/;

export function describesASymptom(request: string): boolean {
  const text = request.toLowerCase().replace(/[’‘]/g, "'");
  return hasClinicalComplaint(request) || CALLER_SYMPTOM.test(text) || SEES_DOUBLE.test(text);
}
