/**
 * v313 — A RECORDS ASK FILES TO MEDICAL RECORDS, FROM EVERY LINE.
 *
 * VA-95120 (CAfa42f9eeaaff3eb8afc5f3f8641764d9, 2026-12-08): a provider
 * office's medical records request on the optical line filed to Optical
 * Support under "Other - See Description"; staff moved it to the HVA Hub, then
 * to Medical Records. The agent told the caller "the optical team will follow
 * up", and the ticket's call summary repeated it.
 *
 * Every request text below is synthetic or redacted: no patient's words, name
 * or number. Ticket and call ids are the real ones the replay read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const create = vi.fn();
const lookup = vi.fn();
vi.mock('../services/durableTicketFiling', () => ({
  createTicketDurable: (...args: unknown[]) => create(...args),
  postFailureToolResult: (r: unknown) => r,
  repeatFilingFields: () => ({}),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: { lookupProviderAndLocation: (...args: unknown[]) => lookup(...args) },
  lookupWasUnavailable: () => false,
}));
vi.mock('../services/scheduleLookupService', () => ({ scheduleLookupService: {} }));

import { detectCrossQueue } from './queueRouting';
import { assessUrgentSymptom } from '../services/urgentSymptomOnLine';
import { asksForRecords, recordsAskKind, recordsAskEvidence, withoutRecordsSubjects, recordsLineDestination, recordsWorkToLog, recordsRedirectFor, RECORDS_REDIRECT_NOTE } from './recordsAsk';
import { recordsLineRedirect } from '../../shared/records-request-intent';
import { homeFiledMessage } from './filedTeam';
import { runTool } from './registry';
import './surgeryTools';
import './opticalTools';
import './techTools';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';

const OPTICAL = 1;
const SURGERY = 2;
const TECH = 3;
const AFTER_HOURS = 8;
const HVA = 9;
const MEDICAL_RECORDS = 16;
const PCP = 18;

const filedIn = (text: string, home: number) => detectCrossQueue(text, home)?.departmentId ?? home;

const PATIENT = {
  first_name: 'Avery', last_name: 'Example', date_of_birth: '01/02/1980',
  callback_number: '2025550142',
};

beforeEach(() => {
  create.mockReset();
  lookup.mockReset();
  resetGateAttempts();
  resetVerifiedIdentities();
});

describe('VA-95120: the optical line files a records request to Medical Records', () => {
  const VA_95120 = 'Provider office calling about medical records for a patient.';

  it('the router reads it as a records ask', () => {
    expect(recordsAskKind(VA_95120)).toBe('records_copy');
    expect(filedIn(VA_95120, OPTICAL)).toBe(MEDICAL_RECORDS);
  });

  it('file_optical_ticket files it in Medical Records, says so, and never says "optical team" (CAfa42f9eeaaff3eb8afc5f3f8641764d9)', async () => {
    create.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST' });
    // The real call: the office could not be resolved. Medical Records needs none.
    lookup.mockResolvedValue({ success: true });
    const r = (await runTool('file_optical_ticket', {
      ...PATIENT,
      call_sid: 'CAfa42f9eeaaff3eb8afc5f3f8641764d9',
      request_description: VA_95120,
    })) as Record<string, unknown>;
    expect(r).toMatchObject({ success: true, routed_to: 'Medical Records', routed_department_id: MEDICAL_RECORDS });
    expect(create).toHaveBeenCalledTimes(1);
    const payload = create.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.departmentId).toBe(MEDICAL_RECORDS);
    expect(payload.requestReasonId).not.toBe(536); // not Optical's "Other - See Description"
    expect(String(payload.description)).toContain(RECORDS_REDIRECT_NOTE);
    expect(String(r.message)).toMatch(/Medical Records team/);
    expect(String(r.message)).not.toMatch(/optical/i);
  });
});

describe('a records ask reaches Medical Records from optical, surgery and tech', () => {
  // [ticket, line, redacted words]. Staff moved each one into Medical Records by hand.
  const STAFF_MOVED: Array<[string, number, string]> = [
    ['VA-83496', SURGERY, 'Send past medical records to another eye clinic.'],
    ['VA-83620', TECH, 'Caller asked the doctor to send medical records here and wants to know if they were received.'],
    ['VA-87073', SURGERY, 'Requesting verification that the medical file was received for a consultation.'],
    ['VA-89992', SURGERY, 'Patient wants access to their corneal topography records.'],
    ['VA-94062', SURGERY, 'I need to get a copy of my past eye vision test to give to the DMV.'],
    ['VA-94842', SURGERY, 'Patient needs a copy of her DMV visual acuity form from the doctor.'],
  ];
  it.each(STAFF_MOVED)('%s files to Medical Records', (_ticket, home, words) => {
    expect(filedIn(words, home)).toBe(MEDICAL_RECORDS);
  });

  it.each([
    ['chart_audit', 'Optum calling on behalf of a health plan for a Medicare risk adjustment review of five members.'],
    ['chart_audit', 'Health plan requesting a chart review for HEDIS.'],
    ['seen_verification', 'Health plan calling to validate whether a member was seen at the office.'],
    ['past_dates_or_history', 'Patient wants the dates of both of his laser surgeries and the names of the doctors who performed them.'],
    ['clearance_to_another_doctor', 'Caller wants the medical clearance sent to the primary care physician.'],
    ['records_fax_number', "Caller needs the records department's fax number."],
    ['records_copy', "Doctor's office needs the patient's last consult notes."],
    ['records_copy', 'Patient requests a copy of their medical record.'],
    ['records_copy', 'Her visit notes were never sent to her doctor.'],
  ])('reads %s: %s', (kind, words) => {
    expect(recordsAskKind(words)).toBe(kind);
    for (const home of [OPTICAL, SURGERY, TECH]) expect(filedIn(words, home)).toBe(MEDICAL_RECORDS);
  });

  it('the redirect carries Medical Records\' own pair and the routing note', () => {
    const r = recordsRedirectFor('Patient requests a copy of their medical record.')!;
    expect(r).toMatchObject({ departmentId: MEDICAL_RECORDS, departmentName: 'Medical Records', note: RECORDS_REDIRECT_NOTE });
    expect(r.requestTypeId).toBeGreaterThan(0);
    expect(r.requestReasonId).toBeGreaterThan(0);
  });
});

describe('what is NOT a records ask keeps its routing', () => {
  it.each([
    // A prescription copy is not decided by v313 (staff file them in Optical and Medical Records alike).
    ['Patient wants a copy of his glasses prescription.', OPTICAL, OPTICAL],
    ['Patient needs a copy of their eyeglass prescription to order glasses.', TECH, OPTICAL],
    // Test results: not decided by v313.
    ['Patient wants the results of a test she took at the office.', TECH, TECH],
    // An appointment, a date of birth, a future surgery date, a lookup sentence.
    ['Patient needs to reschedule her appointment next week.', OPTICAL, HVA],
    ['Wants to know the date of their surgery next month.', SURGERY, SURGERY],
    ['Caller wants to confirm her appointment Monday. No upcoming appointments appear on her record.', SURGERY, HVA],
    ['Date of birth did not match the record on file; caller wants a callback from the surgery coordinator.', SURGERY, SURGERY],
    ["I don't need records, I have a question about my glasses.", OPTICAL, OPTICAL],
    // "Who performed" from someone who does not know is not an ask for history.
    ['Patient does not know the doctor who performed the procedure; the pharmacy has no prescription for her drops.', TECH, TECH],
    // A records team named as who follows up is not a request for records.
    ['Patient wants to speak with a live representative and wants the records team to follow up by phone.', OPTICAL, OPTICAL],
  ])('%s (line %i) files to %i', (words, home, expected) => {
    expect(filedIn(words, home)).toBe(expected);
  });

  it('a records ask that names an urgent symptom is never redirected to Medical Records', () => {
    const words = 'Sudden curtain over the vision in her left eye since this morning; also wants a copy of her records.';
    expect(asksForRecords(words)).toBe(true);
    for (const home of [OPTICAL, SURGERY, TECH, AFTER_HOURS]) {
      expect(detectCrossQueue(words, home)?.departmentId ?? home).not.toBe(MEDICAL_RECORDS);
    }
  });

  it('the urgent filing on the optical line still goes to After Hours, not Medical Records', async () => {
    create.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST' });
    lookup.mockResolvedValue({ success: true, locationId: 7 });
    await runTool('file_optical_ticket', {
      ...PATIENT,
      call_sid: 'CA' + '9'.repeat(32),
      location: 'Testville',
      request_description: 'Sudden curtain over the vision in her left eye; also wants a copy of her records.',
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0][0] as Record<string, unknown>).departmentId).toBe(AFTER_HOURS);
  });

  it('PCP Support is not redirected here (it files records on its own R-008 path)', () => {
    expect(filedIn("Doctor's office needs the patient's last consult notes.", PCP)).not.toBe(MEDICAL_RECORDS);
  });
});

describe('the records line keeps a records ask in Medical Records; front-desk asks still reach the Hub', () => {
  it.each([
    // [ticket, redacted words]: the shared reader sent each away; staff moved most back.
    ['VA-94885', 'Patient wants the dates of both of his laser surgeries and the names of the doctors who performed them.'],
    ['VA-87055', 'Health plan calling to validate whether a member was seen.'],
    ['VA-94921', 'Needs the fax number for medical records at one of the offices.'],
    ['VA-85688', "A doctor's office is calling for the patient's last clinical notes."],
    ['VA-84563', "A doctor's office needs the patient's last consult records."],
    ['VA-95994', 'Medicare risk adjustment review for 49 patients, submitted by Optum.'],
  ])('%s stays in Medical Records', (_ticket, words) => {
    expect(recordsLineDestination(words)).toBeNull();
  });

  it.each([
    'Needs the address for the office in another city.',
    "I'm trying to create an account on the patient portal.",
    'Patient wants to reschedule her appointment.',
  ])('front desk or scheduling still goes where the shared reader sends it: %s', (words) => {
    const shared = recordsLineRedirect(words);
    expect(shared?.departmentId).toBe(HVA);
    expect(recordsLineDestination(words)).toEqual(shared);
  });
});

describe('the caller hears the team the ticket was filed with, or no team', () => {
  it('a ticket that stays on its line names no team', () => {
    const m = homeFiledMessage('VA-TEST');
    expect(m).toMatch(/Do not name a team/);
    expect(m).not.toMatch(/optical|clinical|records|surgery|technician/i);
  });

  it('file_tech_ticket kept on its line names no team', async () => {
    create.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST' });
    lookup.mockResolvedValue({ success: true, locationId: 7 });
    const r = (await runTool('file_tech_ticket', {
      ...PATIENT,
      call_sid: 'CA' + '8'.repeat(32),
      location: 'Testville',
      request_description: 'Refill my glaucoma drops at the pharmacy.',
      medication: 'latanoprost',
      pharmacy: 'Example Pharmacy',
    })) as Record<string, unknown>;
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect((create.mock.calls[0][0] as Record<string, unknown>).departmentId).toBe(TECH);
    expect(r.routed_to).toBeUndefined();
    expect(String(r.message)).toMatch(/Do not name a team/);
    expect(String(r.message)).not.toMatch(/clinical team|tech team|technician/i);
  });

  it.each([
    ['opticalAgent.ts', /the optical team will follow up/],
    ['techAgent.ts', /the clinical team will follow up/],
    ['recordsAgent.ts', /the records team will follow up/],
    ['surgeryAgent.ts', /the surgery coordinator\s+will follow up with you/],
  ])('%s no longer hardcodes its own team', (file, hardcode) => {
    const src = readFileSync(join(__dirname, '..', 'agents', file), 'utf8');
    expect(src).not.toMatch(hardcode);
    expect(src).toMatch(/routed_to/);
    expect(src).toMatch(/name no team/);
  });
});

describe('Codex P2s on #580: interpretation and a copy beside the fax number', () => {
  it.each([
    'Patient wants to know what her visit notes mean.',
    'Patient needs help understanding her latest exam report.',
    'Caller wants the doctor to explain the test results in her chart.',
  ])('help understanding a document is not a records ask: %s', (t) => {
    expect(asksForRecords(t)).toBe(false);
  });

  it('a copy asked for as well is still a records ask', () => {
    expect(asksForRecords('Patient wants to understand her exam report and needs a copy sent to her.')).toBe(true);
  });

  it('a chart copy beside the fax number is records work the sweep must log', () => {
    const both = 'Caller asked for the medical records fax number and also wants a copy of her chart.';
    expect(recordsAskKind(both)).toBe('records_copy');
    expect(recordsWorkToLog(both)).toBe(true);
    expect(recordsWorkToLog('Needs the fax number for medical records.')).toBe(false);
  });
});

describe('Codex P2 on #580 (c18e439): a fax number asked beside a copy is still a copy', () => {
  it.each([
    'Needs the fax number and a copy of her medical records.',
    'Wants the records fax number and a copy of her chart.',
  ])('is a records copy: %s', (t) => expect(recordsAskEvidence(t)?.kind).toBe('records_copy'));
  it('the fax number alone is still the fax number', () => {
    expect(recordsAskEvidence('Needs the medical records fax number.')?.kind).toBe('records_fax_number');
  });
});

describe('Codex P2 on #580 (5dc9ba4): an appointment named only as the purpose', () => {
  it.each([
    'Patient wants a copy of her chart to take to her next appointment.',
    'Please send my medical records before I schedule an appointment.',
    'Please send my last visit notes before I schedule an appointment.',
    'Please fax the report from her exam before she schedules an appointment.',
  ])('is still a records ask: %s', (t) => expect(asksForRecords(t)).toBe(true));
  it.each([
    'Do not send my records and please reschedule my appointment.',
    "Don't fax the chart, I just need to reschedule my appointment.",
  ])('a copy refused is not one: %s', (t) => expect(asksForRecords(t)).toBe(false));
});

describe("Wayne's decisions on #580 (2026-12-10): prescription copies, results and PCP checks", () => {
  it.each([
    'Wants a copy of her glasses prescription.',
    'Wants her test results from last week.',
    'Calling for the results of her visual field test.',
    'Needs a copy of her prescription emailed to her.',
    'Patient wants the findings and results from his last appointment.',
    'A clinic needs a patient\'s diabetic eye exam results.',
  ])('a prescription copy or test results stays in Medical Records (16) on the records line (Wayne, 2026-12-10): %s', (t) => {
    expect(recordsLineDestination(t)).toBeNull();
    expect(recordsWorkToLog(t)).toBe(true);
  });
  it.each([
    'Needs the records fax number and a copy of her glasses prescription.',
    'Wants the records fax number and his test results.',
  ])('a prescription copy or results beside the fax number is still work (Codex P2 on #580, 53c4a7a): %s', (t) => {
    expect(recordsWorkToLog(t)).toBe(true);
  });
  it.each(['I need my prescription refilled at Costco.', 'Please transfer my prescription to Rite Aid.'])(
    'a prescription to fill is not a copy and keeps its own route: %s', (t) => {
      expect(recordsLineDestination(t)).toMatchObject({ departmentId: 3 });
    });
  it.each([
    'A doctor office asking if the member was seen or scheduled with their PCP.',
    'Health plan checking whether the patient has been seen by a primary care doctor this year.',
  ])('a PCP seen-or-scheduled check stays with PCP: %s', (t) => {
    expect(recordsAskKind(t)).not.toBe('seen_verification');
    expect(recordsLineDestination(t)).toMatchObject({ departmentId: 18 });
  });
  it.each(['Wants a copy of her glasses prescription.', 'Wants her test results from last week.'])('still work, never dropped as answered: %s', (t) => {
    expect(recordsWorkToLog(t)).toBe(true);
  });
  it('a records copy beside test results is still records', () => {
    expect(asksForRecords('Wants a copy of her medical records, including her test results.')).toBe(true);
  });
  it.each([
    ['Needs medical records for her retinal detachment repair sent to a new doctor.', false],
    ['Records request for a flashes and floaters visit in 2023.', false],
    ['Wants a copy of her medical records because she suddenly has a curtain over her vision.', true],
    ['Needs records sent; she has severe eye pain since this morning.', true],
  ] as const)('urgency beside a records ask: %s', (t, urgent) => {
    expect(assessUrgentSymptom({ texts: [withoutRecordsSubjects(t)] }).status === 'urgent').toBe(urgent);
  });
});

describe('Codex P1 on #580 (246c2ac): a symptom joined on after a records subject is never erased', () => {
  it.each([
    'I need medical records for my appointment and suddenly lost vision',
    'I need my records from last year and I suddenly see a curtain over my vision',
    'records for my cataract surgery, also I have sudden vision loss in my right eye',
    'chart notes for my visit with sudden flashes and a curtain in my vision',
  ])('stays urgent: %s', (text) => {
    expect(assessUrgentSymptom({ texts: [text] }).status === 'urgent').toBe(true);
    expect(assessUrgentSymptom({ texts: [withoutRecordsSubjects(text)] }).status === 'urgent').toBe(true);
  });
  it.each([
    'records for her retinal detachment repair',
    'a records request for a flashes visit in 2023',
  ])('a past condition named as the subject is still not urgent: %s', (text) => {
    expect(assessUrgentSymptom({ texts: [withoutRecordsSubjects(text)] }).status === 'urgent').toBe(false);
  });
});

describe('Codex P1 on #580 (1b96aa5): a colon, dash or line break ends the records subject', () => {
  it.each([
    'I need records from last year: I see a curtain over my vision',
    'records for my cataract surgery - I see a curtain over my vision',
    'records for my cataract surgery\nI see a curtain over my vision',
  ])('stays urgent: %s', (text) => {
    expect(assessUrgentSymptom({ texts: [withoutRecordsSubjects(text)] }).status === 'urgent').toBe(true);
  });
});
