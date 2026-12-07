/**
 * AN OFFICE-CANCELLED VISIT IS A RESCHEDULE: TYPE 32, NOT 69.
 *
 * The ticketing app's HVA rule 15 fires only on type 32 "Appointment
 * Request". A reschedule filed as 69 / 539 ("General / Other - See
 * Description") misses it. Probed 2026-12-06 with the phrasings below:
 * "cancelled by the office ... set a new date" and "you canceled my visit,
 * please rebook" matched no SCHEDULING cue, so the surgery line's routine-visit
 * rule fell to 69, the Hub's own classifier fell to its catch-all, and every
 * other line kept the request home. Synthetic phrasing throughout.
 */
import { describe, it, expect } from 'vitest';
import { detectCrossQueue } from './queueRouting';
import { classifyHubRequest } from './hubTaxonomy';
import { schedulingHintFor } from '../services/afterHoursRouting';

const OPTICAL = 1;
const SURGERY = 2;
const TECH = 3;
const PCP = 18;

const OFFICE_CANCELLED = [
  'the office cancelled my appointment and I need to reschedule',
  'my appointment was cancelled by the office, can someone call me to set a new date',
  'you canceled my visit, please rebook',
  'need to reschedule',
  'was rescheduled by the clinic, the new date does not work',
  'la oficina cancelo mi cita, necesito reprogramar',
];

describe('office-cancelled reschedule phrasing resolves to 32 / 147', () => {
  for (const text of OFFICE_CANCELLED) {
    it(`the Hub's own classifier: "${text}"`, () => {
      const { classification, isCatchAll } = classifyHubRequest(text);
      expect(isCatchAll).toBe(false);
      expect(classification.requestTypeId).toBe(32);
      expect(classification.requestReasonId).toBe(147);
    });

    for (const home of [OPTICAL, SURGERY, TECH, PCP]) {
      it(`detectCrossQueue from department ${home}: "${text}"`, () => {
        const r = detectCrossQueue(text, home);
        expect(r?.departmentId).toBe(9);
        expect(r?.requestTypeId).toBe(32);
        expect(r?.requestReasonId).toBe(147);
      });
    }
  }

  it('more office-cancel phrasing, EN and ES, is a reschedule', () => {
    for (const text of [
      'the clinic canceled my appointment, please call me',
      'my exam was canceled by your office',
      'me cancelaron la cita y necesito otra',
    ]) {
      expect(classifyHubRequest(text).classification.requestReasonId, text).toBe(147);
    }
  });
});

describe('the surgery line keeps its exceptions', () => {
  it('an operation named stays with Surgery, office-cancelled or not', () => {
    expect(detectCrossQueue('the office cancelled my cataract surgery, I need a new date', SURGERY)).toBeNull();
    expect(detectCrossQueue('my surgery was cancelled by the office, please rebook', SURGERY)).toBeNull();
  });

  it('a routine visit with a cancel word but no cue files 32, not 69', () => {
    // "the clinic cancelled the" names no cue; the office is the subject.
    const office = detectCrossQueue('the clinic cancelled the follow-up visit for my eyes', SURGERY);
    expect(office).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 147 });
    // The caller cancelling is a cancel.
    const caller = detectCrossQueue('wants to cancel her follow-up visit next month', SURGERY);
    expect(caller).toMatchObject({ departmentId: 9, requestTypeId: 32, requestReasonId: 148 });
  });

  it('a routine-visit question with no cancel or reschedule word keeps 69', () => {
    const r = detectCrossQueue('question about what to bring to the visit', SURGERY);
    expect(r).toMatchObject({ departmentId: 9, requestTypeId: 69, requestReasonId: 539 });
  });
});

describe('the new cues do not take what is not a booking', () => {
  it('a doctor cancelling a prescription is not a reschedule', () => {
    expect(classifyHubRequest('the doctor cancelled my eye drop prescription').isCatchAll).toBe(true);
  });

  // Review E #9: the office as subject is not enough; it must have cancelled a visit.
  for (const text of [
    'the office cancelled my prescription',
    'the clinic canceled my medication, the pharmacy says there is nothing to fill',
    'you cancelled my eye drop order',
  ]) {
    it(`an office cancelling a medication is not a reschedule: "${text}"`, () => {
      expect(classifyHubRequest(text).isCatchAll, text).toBe(true);
      for (const home of [OPTICAL, SURGERY, TECH, PCP]) {
        const r = detectCrossQueue(text, home);
        expect(r?.requestReasonId, `${home}: ${text}`).not.toBe(147);
        expect(r?.requestTypeId, `${home}: ${text}`).not.toBe(32);
      }
    });
  }

  it('the caller reporting their own cancellation beside a drug is not routed to the Hub', () => {
    expect(detectCrossQueue('I cancelled my appointment, I need a refill of my latanoprost', TECH)).toBeNull();
  });
});

describe('the after-hours scheduling route names its type-32 pair', () => {
  it.each([
    ['cancel_appointment', 148],
    ['reschedule_appointment', 147],
    ['confirm_appointment', 149],
    ['new_appointment', 146],
  ])('%s -> 32 / %i', (category, reasonId) => {
    expect(schedulingHintFor(category, 'about the appointment')).toMatchObject({ requestTypeId: 32, requestReasonId: reasonId });
  });

  it('a generic appointment_request takes the reason from the cues', () => {
    expect(schedulingHintFor('appointment_request', 'the office cancelled my appointment, please rebook'))
      .toMatchObject({ requestTypeId: 32, requestReasonId: 147 });
    expect(schedulingHintFor('appointment_request', 'wants to make an appointment'))
      .toMatchObject({ requestTypeId: 32, requestReasonId: 146 });
  });

  it('a generic appointment_request with no cue sends no hint, never a guessed 146', () => {
    expect(schedulingHintFor('appointment_request', 'about her visit with the doctor')).toBeNull();
  });

  it('a category outside the appointment family names nothing', () => {
    expect(schedulingHintFor('general_question', 'please rebook')).toBeNull();
  });
});
