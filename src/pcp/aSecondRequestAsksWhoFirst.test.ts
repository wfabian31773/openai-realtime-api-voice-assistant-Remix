/**
 * v313 ROW 4 — a second request on a PCP call asks who it is about before the
 * title and the email.
 *
 * CAe9cf1a57307578663c2d81a8066921d5, 2026-12-09 (v309): a clinic's first
 * patient was answered (`record_automated_resolution` at tool seq 5), the
 * caller started a second request at seq 6, and the director asked the
 * caller's title, then the email twice, before patient two's name at seq 10.
 * The lookup then missed and the caller hung up with nothing filed. Synthetic
 * values; the SID is the only real id.
 */
import { describe, it, expect } from 'vitest';
import { PcpDirector, NEXT_REQUEST_PATIENT_PROMPT, PROFESSIONAL_ENRICHMENT, type PcpConversationState } from './director';

const CALL = 'CAe9cf1a57307578663c2d81a8066921d5';
const director = () => new PcpDirector({ lunchClosure: () => false });

const firstRequest: Partial<PcpConversationState> = {
  callPurpose: 'outside_referral_status',
  callerName: 'A Caller',
  callerOrganization: 'An Organization',
  callbackNumber: '+19095551234',
  patientFirstName: 'First',
  patientLastName: 'Patient',
  patientDob: '1950-02-03',
};

function questionsUntilSilent(d: PcpDirector, id: string, max = 6): string[] {
  const asked: string[] = [];
  for (let i = 0; i < max; i++) {
    const next = d.askNext(id);
    if (!next.nextQuestion) break;
    asked.push(String(next.nextQuestion.field));
  }
  return asked;
}

describe('replay: CAe9cf', () => {
  it('v309 put the title and the email ahead of patient two; v313 asks who it is about first', () => {
    const d = director();
    d.update(CALL, firstRequest);
    d.recordDisposition(CALL, 'AUTOMATE');
    // seq 6: a second request, same purpose, about a patient.
    d.update(CALL, { callPurpose: 'outside_referral_status', requestIsAboutAPatient: true } as Partial<PcpConversationState>);
    const first = d.askNext(CALL);
    expect(first.nextQuestion?.field).toBe('patientFirstName');
    expect(first.nextQuestion?.prompt).toBe(NEXT_REQUEST_PATIENT_PROMPT);
    expect(PROFESSIONAL_ENRICHMENT).toContain('callerRole');
  });

  it('holds the title and the email while the new request has no patient, even after the one ask', () => {
    const d = director();
    d.update(CALL, firstRequest);
    d.recordDisposition(CALL, 'AUTOMATE');
    d.update(CALL, { callPurpose: 'outside_referral_status', requestIsAboutAPatient: true } as Partial<PcpConversationState>);
    const asked = questionsUntilSilent(d, CALL);
    for (const field of PROFESSIONAL_ENRICHMENT) expect(asked).not.toContain(field);
  });

  it('once patient two is named, the call carries on with patient two', () => {
    const d = director();
    d.update(CALL, firstRequest);
    d.recordDisposition(CALL, 'AUTOMATE');
    d.update(CALL, { callPurpose: 'outside_referral_status', requestIsAboutAPatient: true } as Partial<PcpConversationState>);
    d.askNext(CALL);
    d.update(CALL, { patientFirstName: 'Second', patientLastName: 'Patient' });
    const next = d.askNext(CALL);
    expect(next.nextQuestion?.field).toBe('patientDob');
  });
});

describe('with v310 (#575): the "about one patient?" read', () => {
  it('a read sent again about the patient already handled does not open a new request', () => {
    const d = director();
    d.update('CAsame', { ...firstRequest, requestIsAboutAPatient: true } as Partial<PcpConversationState>);
    d.recordDisposition('CAsame', 'CREATE_TASK');
    d.update('CAsame', { callPurpose: 'outside_referral_status', requestIsAboutAPatient: true } as Partial<PcpConversationState>);
    expect(d.next('CAsame').nextQuestion?.prompt).not.toBe(NEXT_REQUEST_PATIENT_PROMPT);
  });

  it('a different purpose after the filing opens it, whatever the read', () => {
    const d = director();
    d.update('CAdiff', { ...firstRequest, requestIsAboutAPatient: true } as Partial<PcpConversationState>);
    d.recordDisposition('CAdiff', 'CREATE_TASK');
    d.update('CAdiff', { callPurpose: 'check_patient_scheduled' } as Partial<PcpConversationState>);
    expect(d.next('CAdiff').nextQuestion?.field).toBe('patientFirstName');
  });
});

describe('what this must not move', () => {
  it('after a single request is recorded, the enrichment block is asked as before', () => {
    const d = director();
    d.update('CAsingle', firstRequest);
    d.recordDisposition('CAsingle', 'CREATE_TASK');
    const asked = questionsUntilSilent(d, 'CAsingle');
    expect(asked).toContain('callerRole');
  });
});
