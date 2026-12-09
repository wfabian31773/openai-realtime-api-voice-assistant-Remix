/**
 * v295 — A VISIT ASKED FOR IN THE THIRD PERSON, ON THE OPTICAL LINE, REACHES
 * THE HVA HUB.
 *
 * Corpus: Monday 2026-12-07, the Daybook's largest quality bucket ("scheduling
 * kept out of the HVA Hub", optical 13). 10 of the 13 were filed by
 * file_optical_ticket on the call, with a request the agent wrote in the
 * third person that no first-person SCHEDULING cue reads; staff moved them to
 * the HVA Hub, Locations or Technicians. The request text below is synthetic,
 * shaped like each call's request_description; SIDs and ticket numbers are
 * the real ones.
 */
import { describe, it, expect } from 'vitest';
import { detectCrossQueue, opticalLineAsksForAVisit } from './queueRouting';

const OPTICAL = 1;
const SURGERY = 2;
const TECH = 3;
const HVA_HUB = 9;

/** [call_sid, ticket, synthetic request, expected department 9 reason]. */
const MONDAY: Array<[string, string, string, number]> = [
  ['CA6967c4bc6a85ba61629b819f8231fa9d', 'VA-94561',
    'Cancel upcoming appointment on December 8th at 3:40 PM with Jane Doe OD at the Montebello West office. Patient called to cancel this appointment.', 148],
  ['CAc7a012fb9974393c3c6c0ea6cb587ca7', 'VA-94631',
    'Caller wants to confirm her upcoming appointment with Jane Doe, OD tomorrow at 3:10 PM at the Riverside office.', 149],
  ['CA18e0a5810035b865fa3a57d9d96aa6ab', 'VA-94490',
    'Patient wants to see an eye specialist, requesting an appointment at the Los Angeles DTLA office.', 146],
  ['CA01c2a4b3b65f9b8f410711018fed75a1', 'VA-94726',
    'Patient wants to change her upcoming appointment on December 11 at 3:20 PM with John Roe, OD from the Eastvale office to the Rancho Cucamonga office.', 147],
  ['CAe11bbbec4ab0ad7885cc9820689b839f', 'VA-94734',
    'New patient requesting an eye appointment. No office could be confirmed; caller agreed to the Downey office.', 146],
  ['CAbdd7340e4bbf56a2effbf0c2098b777e', 'VA-94925',
    'Patient wants a new appointment before two weeks from now because he is traveling for three months and his doctor told him to return before leaving.', 146],
];

describe('Monday 2026-12-07: optical-line third-person scheduling goes to the HVA Hub', () => {
  for (const [sid, ticket, text, reason] of MONDAY) {
    it(`${ticket} (${sid})`, () => {
      const r = detectCrossQueue(text, OPTICAL);
      expect(r?.departmentId).toBe(HVA_HUB);
      expect(r?.requestTypeId).toBe(32);
      expect(r?.requestReasonId).toBe(reason);
    });
  }
});

describe('what the optical line keeps, or another rule decides', () => {
  it.each([
    // Eyewear beside a visit is Optical's.
    'Wants to pick up her glasses at her appointment next week.',
    'Patient wants to confirm the appointment for the contact lens fitting.',
    // An operation: Surgery's rules decide (VA-94629 shape).
    'New patient wants an appointment to see a specialist; may need eye surgery.',
    // A clinical complaint keeps today's path.
    'Eye pain since yesterday, needs an appointment at the Santa Ana office.',
    // A visit that is where a document came from.
    'Wants a copy of the visit notes from her last appointment.',
    // No visit asked for.
    'Wants to know if her order is ready.',
    // A negated ask asks for nothing (Codex P2 on #559).
    'Patient does not want to cancel her appointment, only wants to know the address.',
    "Caller doesn't need to reschedule the appointment.",
    // A visit already cancelled names no ask (Codex r2 on #559).
    'Patient canceled her appointment last week and wants the address.',
    // Coordinated verbs share the negation (Codex r3 on #559).
    'Patient does not want to cancel or reschedule her appointment and only needs the office address.',
  ])('not this rule: %s', (text) => {
    expect(opticalLineAsksForAVisit(text)).toBe(false);
  });

  it('the eyewear request still files in Optical', () => {
    expect(detectCrossQueue('Wants to pick up her glasses at her appointment next week.', OPTICAL)).toBeNull();
  });

  it('a surgery-line or tech-line request reads its own rules, not this one', () => {
    const text = 'Patient wants an appointment with the doctor for a medication question about her drops.';
    expect(detectCrossQueue(text, TECH)?.departmentId).not.toBe(HVA_HUB);
    const surgery = 'Patient wants to schedule surgery with the surgeon, no date yet.';
    expect(detectCrossQueue(surgery, SURGERY)).toBeNull();
  });

  it.each([
    ['Wants to confirm the appointment with the doctor.', 149],
    ['Caller wants to cancel his appointment tomorrow at the Mission Hills office.', 148],
    ['Patient wants to move her appointment tomorrow to an earlier time.', 147],
    ['Patient wants to postpone their appointment on Wednesday.', 147],
    ['New patient wants an appointment with a retina specialist.', 152],
    ['Quiere cambiar su cita de mañana a otro día.', 147],
    ['Caller wants to check on her upcoming appointment.', 149],
    ['Patient does not want to cancel but wants to confirm her appointment.', 149],
  ])('reason for "%s"', (text, reason) => {
    const r = detectCrossQueue(text, OPTICAL);
    expect(r?.departmentId).toBe(HVA_HUB);
    expect(r?.requestReasonId).toBe(reason);
  });
});
