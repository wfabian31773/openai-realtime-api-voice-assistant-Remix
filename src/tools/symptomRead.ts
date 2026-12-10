import { hasClinicalComplaint } from './requestClassification';
import { CALLER_SYMPTOM } from '../services/symptomCorroboration';
import { OPTICAL_NEED_EYEWEAR, OPTICAL_NEED_EYEWEAR_STRONG } from './queueRouting';

/**
 * The symptom test the optical-line need reader, the teardown sweep and the
 * Spanish catch-all move share. Moved out of requestSweep.ts (v315) so the live
 * filing tool and the OCS override read the same words as the sweep (Codex on
 * #579: the live fallback had no symptom guard).
 *
 * The caller-symptom lexicon the after-hours gate reads, plus "seeing double"
 * (see the v253/v254 notes in requestSweep.ts).
 */
const SEES_DOUBLE = /\b(?:seeing|see|sees|saw) double\b|\bveo doble\b/;

export function describesASymptom(request: string): boolean {
  const text = request.toLowerCase().replace(/[’‘]/g, "'");
  return hasClinicalComplaint(request) || CALLER_SYMPTOM.test(text) || SEES_DOUBLE.test(text);
}

/**
 * Results or medication talk. A results request has no reason of its own in
 * Technicians (only "Other"), so a ticket that reads like one is CLASSIFIED
 * clinical work by its words even when its pair is the catch-all, and a
 * Spanish caller's catch-all move to the OCS Hub leaves it where it is.
 */
const CLINICAL_NEED =
  /\b(?:results?|resultados?|test\s+results?|drops|eye\s+drops|medication|medicine|pharmacy|refill|gotas|medicina|medicamento|farmacia|receta)\b/;

export function namesAClinicalNeed(text: string): boolean {
  const t = String(text ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return CLINICAL_NEED.test(t);
}

/**
 * Real optical work in the caller's words: glasses, contacts, an order, a
 * pickup, a repair, a prescription (English and Spanish). Optical work filed
 * as the Optical catch-all is still optical work, so a Spanish caller's
 * catch-all move to the OCS Hub leaves it in Optical. Measured over the last
 * 30 days: 82 of 143 Spanish optical-line catch-all tickets named such a word,
 * and staff kept 70 of them in Optical.
 */
export function namesOpticalWork(text: string, eyewearOnly = false): boolean {
  const t = String(text ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return (eyewearOnly ? OPTICAL_NEED_EYEWEAR_STRONG : OPTICAL_NEED_EYEWEAR).test(t);
}
