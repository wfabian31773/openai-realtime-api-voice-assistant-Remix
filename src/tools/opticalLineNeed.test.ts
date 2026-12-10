/**
 * v315 (provisional): the optical line files only optical work.
 *
 * Support Desk sweep, 2026-12-10: 25 optical-line voice tickets filed as
 * Optical "Other" (1/66/536) that staff moved by need — 12 Spanish and 6
 * English scheduling asks, plus results, billing, records, surgery and
 * after-hours needs. Texts below are synthetic, in the shapes those
 * tickets took; no caller words.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { detectCrossQueue, opticalLineNeedFor } from './queueRouting';
import { opticalLineNeedRedirect } from './opticalLineNeed';
import { classifyOptical } from './opticalTaxonomy';
import { sweptOpticalLineNeed } from '../runtime/requestSweep';
import {
  filingLanguageFor,
  noteCallLanguage,
  noteCallerLine,
  releaseCallLanguage,
  resetCallLanguagesForTests,
} from '../services/callLanguage';
import { routeSpanishSchedulingToOcs } from '../services/spanishSchedulingToOcs';

const SID = 'CA' + '0'.repeat(31) + '1';
const dept = (t: string, lang?: string) => opticalLineNeedRedirect(t, lang)?.departmentId ?? 1;
const pair = (t: string) => {
  const r = opticalLineNeedFor(t);
  return r ? [r.departmentId, r.requestTypeId, r.requestReasonId] : null;
};

/** The legacy chain these requests fell through: no optical class, no redirect. */
const fellThrough = (t: string) => !classifyOptical(t) && !detectCrossQueue(t, 1);

describe('opticalLineNeedFor: scheduling goes to the HVA Hub', () => {
  it('the report-shaped asks the legacy chain let fall to Optical Other', () => {
    for (const t of [
      'Patient has an appointment next month and requests the scheduling team verify the details',
      'Wants to confirm that he will attend his upcoming appointment',
      'Caller is running late for her appointment today',
    ]) expect(fellThrough(t)).toBe(true);
  });

  it.each([
    ['Patient has an appointment next month and requests the scheduling team verify the details', 149],
    ['Wants to confirm that he will attend his upcoming appointment', 149],
    ['Caller is running late for her appointment today', 149],
    ['Wants to change her appointment to another day', 147],
    ['Asking to cancel the afternoon appointment', 148],
    ['Needs a new eye exam', 146],
  ])('%s -> 9/32/%s', (text, reason) => {
    expect(pair(text)).toEqual([9, 32, reason]);
  });
});

describe('opticalLineNeedRedirect: a Spanish caller\'s scheduling goes to the OCS Hub', () => {
  it.each([
    'Quiere confirmar la cita del lunes',
    'Wants to verify the appointment details',
    'Necesita cambiar su cita',
    'Wants a new appointment',
  ])('%s, Spanish -> 15/57/299', text => {
    const r = opticalLineNeedRedirect(text, 'Spanish');
    expect([r?.departmentId, r?.requestTypeId, r?.requestReasonId]).toEqual([15, 57, 299]);
    expect(dept(text, 'English')).toBe(9);
  });
});

describe('opticalLineNeedFor: other needs go to their departments', () => {
  it('results -> Technicians 3/72/542 (English and Spanish)', () => {
    expect(pair('Quiere ver los resultados de su examen')).toEqual([3, 72, 542]);
    expect(pair('Calling about her test results')).toEqual([3, 72, 542]);
  });
  it('medication -> Technicians 3/72/542', () => {
    expect(pair('Needs a refill of her eye drops')).toEqual([3, 72, 542]);
  });
  it('billing -> Billing (4)', () => {
    expect(opticalLineNeedFor('Calling regarding the bill she received')?.departmentId).toBe(4);
  });
  it('records -> Medical Records 16/58/504', () => {
    expect(pair('Needs the office to fax a form to her employer')).toEqual([16, 58, 504]);
  });
  it('surgery -> Surgery 2/65/535, a lens named with a surgery included', () => {
    expect(pair('Has questions before her cataract surgery next week')).toEqual([2, 65, 535]);
    expect(pair('Has a surgery appointment and wants to talk again about which lens to choose')).toEqual([2, 65, 535]);
    expect(pair('Wants new lenses for her glasses after surgery')).toBeNull();
  });
});

describe('opticalLineNeedFor: optical work and bare callbacks stay in Optical', () => {
  it.each([
    'Wants to know if her glasses are ready for pickup',
    'Needs to order more contact lenses before her appointment',
    'Asking for a copy of her glasses prescription',
    'Frames broke and needs a repair, has an appointment next week',
    'Callback request',
    'Wants to know the schedule for opening today',
  ])('%s -> stays', text => {
    expect(opticalLineNeedFor(text)).toBeNull();
  });
});

describe('generic order / pick-up words do not hide a records, results or medication ask (Codex P2 on #579)', () => {
  it('picks up a copy of her medical records -> Medical Records', () => {
    expect(opticalLineNeedFor('Wants to pick up a copy of her medical records')?.departmentId).toBe(16);
    expect(opticalLineNeedFor('Ordered a copy of her records, wants them faxed')?.departmentId).toBe(16);
  });
  it('a prescription refill -> Technicians; eyewear itself still stays', () => {
    expect(opticalLineNeedFor('Needs a prescription refill for her drops')?.departmentId).toBe(3);
    expect(opticalLineNeedFor('Glasses order is ready for pick up')).toBeNull();
    expect(opticalLineNeedFor('Wants to pick up his order')).toBeNull();
    expect(opticalLineNeedFor('Contact lens prescription for the records')).toBeNull();
  });
});

describe('an office cancellation is a rebook, not a caller cancel (Codex P2 on #579)', () => {
  it('"the clinic canceled her appointment and she wants to rebook" -> 147; "wants to cancel" -> 148', () => {
    expect(opticalLineNeedFor('The clinic canceled her appointment and she wants to rebook')?.requestReasonId).toBe(147);
    expect(opticalLineNeedFor('The office canceled her appointment')?.requestReasonId).toBe(147);
    expect(opticalLineNeedFor('Wants to cancel her appointment')?.requestReasonId).toBe(148);
  });
});

describe('a visit already done is not a booking (Codex P2 on #579)', () => {
  it('"had an eye exam yesterday and wants a callback" stays; a real ask still files', () => {
    expect(opticalLineNeedFor('She had an eye exam yesterday and wants a callback')).toBeNull();
    expect(opticalLineNeedFor('She had an eye exam yesterday and wants to schedule a follow-up appointment')?.departmentId).toBe(9);
    expect(opticalLineNeedFor('Wants to confirm her appointment')?.requestReasonId).toBe(149);
  });
});

describe('a denied surgery is not a surgery ask (Codex P2 on #579)', () => {
  it('"not about surgery" + a visit confirm -> HVA; "surgery" alone -> Surgery', () => {
    expect(opticalLineNeedFor('This is not about surgery. She wants to confirm her appointment')?.departmentId).toBe(9);
    expect(opticalLineNeedFor('Question about her surgery')?.departmentId).toBe(2);
  });
});

describe('a request that carries a symptom is never moved on a guess (Codex P2 on #579)', () => {
  it.each([
    'Has an appointment next week and reports mild eye pain',
    'Wants to confirm the appointment, her eye is red and she sees flashes',
    'Quiere cambiar su cita, tiene dolor en el ojo',
  ])('%s -> stays', text => {
    expect(opticalLineNeedRedirect(text, undefined)).toBeNull();
    expect(opticalLineNeedRedirect(text, 'Spanish')).toBeNull();
  });
});

describe('filingLanguageFor: the caller\'s own Spanish routes a filing', () => {
  afterEach(() => resetCallLanguagesForTests());

  it('two Spanish caller lines with no switch -> Spanish (VA-95809, VA-95830, VA-95957 shape)', () => {
    noteCallerLine(SID, 'Hola, buenas tardes');
    expect(filingLanguageFor(SID)).toBeUndefined();
    noteCallerLine(SID, 'Necesito cambiar mi cita, por favor');
    expect(filingLanguageFor(SID)).toBe('Spanish');
    const moved = routeSpanishSchedulingToOcs({ departmentId: 9, requestTypeId: 32, requestReasonId: 147, callData: { callSid: SID } });
    expect(moved.params.departmentId).toBe(15);
  });

  it('English lines do not count, and a switch always wins', () => {
    noteCallerLine(SID, 'I need to change my appointment');
    noteCallerLine(SID, 'Yes that works for me thank you');
    expect(filingLanguageFor(SID)).toBeUndefined();
    noteCallerLine(SID, '¿Me puede ayudar?');
    noteCallerLine(SID, '¡Gracias!');
    noteCallLanguage(SID, 'English');
    expect(filingLanguageFor(SID)).toBe('English');
  });

  it('teardown forgets it', () => {
    noteCallerLine(SID, '¿Me puede ayudar?');
    noteCallerLine(SID, '¡Gracias!');
    releaseCallLanguage(SID);
    expect(filingLanguageFor(SID)).toBeUndefined();
  });
});

describe('sweptOpticalLineNeed: the teardown sweep on the optical lane', () => {
  it('a swept visit ask files by need (VA-95042, VA-95884 shape)', () => {
    expect(sweptOpticalLineNeed('optical', 'Wants to confirm her appointment', undefined, 536, 'Spanish')?.departmentId).toBe(15);
    expect(sweptOpticalLineNeed('optical', 'Wants to confirm her appointment', undefined, 536, undefined)?.departmentId).toBe(9);
  });
  it('a classified optical reason, another lane, a symptom, or optical work stays', () => {
    expect(sweptOpticalLineNeed('optical', 'Wants to confirm her appointment', undefined, 20, undefined)).toBeNull();
    expect(sweptOpticalLineNeed('tech', 'Wants to confirm her appointment', undefined, 536, undefined)).toBeNull();
    expect(sweptOpticalLineNeed('optical', 'Appointment request, her eye is red and painful', undefined, 536, undefined)).toBeNull();
    expect(sweptOpticalLineNeed('optical', 'Glasses ready for pickup', undefined, 536, undefined)).toBeNull();
  });
  it('never sweeps to Surgery: there is no surgeon to give (Codex P1 on #579)', () => {
    expect(sweptOpticalLineNeed('optical', 'Question about her surgery', undefined, 536, undefined)).toBeNull();
    expect(sweptOpticalLineNeed('optical', 'Wants her results', undefined, 536, undefined)?.departmentId).toBe(3);
  });
});

describe('the live optical fallback never files to Surgery (no surgeon ask; Codex P1 on #579)', () => {
  it('file_optical_ticket drops a need-based Surgery redirect', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'opticalTools.ts'), 'utf8') as string;
    expect(src).toMatch(/redirect = opticalLineNeedRedirect\([^\n]*\n(?:[^\n]*\n){0,3}\s*if \(redirect\?\.departmentId === 2\) redirect = null;/);
  });
});

describe('a weekday is not a past visit (Codex P2 on #579)', () => {
  it('"her appointment on Monday" is still an appointment ask', () => {
    expect(opticalLineNeedFor('She needs the time of her appointment on Monday')).toMatchObject({ departmentId: 9, requestReasonId: 149 });
  });
});
