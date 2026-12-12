/**
 * THE TECH, OPTICAL AND RECORDS LINES NEED A DATE OF BIRTH, LIKE SURGERY.
 *
 * Wayne, 2026-12-07 (Rule 1: not enough information to complete the ticket, do
 * not file it) and 2026-12-08 ("Yes, tighten the tech, optical and records lines
 * the same way"). Surgery's tool was tightened in #562 and #563. The other three
 * used to ask once for a missing date and then file without it ("ask once, then
 * file", the 2026-09-04 ruling). They now refuse in the same words every time,
 * and an urgent symptom is exempt and files to After Hours.
 *
 * A date the caller said anywhere on the call counts as given (v303, Wayne
 * 2026-12-08: "sometimes a caller says their DOB on the call but the agent never
 * puts it on the ticket"). Every case here is synthetic.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

const createTicketDurable = vi.fn(async (_payload: Record<string, unknown>) => ({
  success: true as const,
  ticketNumber: 'VA-90001',
}));
vi.mock('../services/durableTicketFiling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/durableTicketFiling')>();
  return { ...actual, createTicketDurable };
});

const { runTool } = await import('./registry');
await import('./opticalTools');
await import('./surgeryTools');
await import('./techTools');
await import('./medicalRecordsTools');
const { resetGateAttempts } = await import('./gateAttempts');
const { noteSpokenDob, resetSpokenDobs } = await import('./spokenDob');
const rules = await import('../config/surgeryIntakeRules');

const LANES = ['file_tech_ticket', 'file_optical_ticket', 'file_records_ticket', 'file_surgery_ticket'] as const;

let n = 0;
const freshSid = () => `CA${(++n + 0xdef000).toString(16).padStart(32, '0')}`;

const file = (tool: string, sid: string, extra: Record<string, unknown> = {}) =>
  runTool(tool, {
    first_name: 'Testpatient', last_name: 'Example',
    callback_number: '5555550100', request_description: 'my timolol drops ran out, CVS on Main',
    requester: 'patient', location: 'Northridge', call_sid: sid,
    ...extra,
  }) as Promise<Record<string, any>>;

beforeEach(() => {
  createTicketDurable.mockClear();
  resetGateAttempts();
  resetSpokenDobs();
});

describe('the levers', () => {
  it('are all off: no ticket without a date of birth on any of the four lines, in the sweep too', () => {
    expect(rules.SURGERY_FILES_WITHOUT_DOB).toBe(false);
    expect(rules.TECH_FILES_WITHOUT_DOB).toBe(false);
    expect(rules.OPTICAL_FILES_WITHOUT_DOB).toBe(false);
    expect(rules.RECORDS_FILES_WITHOUT_DOB).toBe(false);
    expect(rules.SWEEP_FILES_WITHOUT_DOB).toEqual({ surgery: false, tech: false, optical: false, records: false, billing: false, research: true });
    expect(rules.BILLING_FILES_WITHOUT_DOB).toBe(false);
    expect(rules.RESEARCH_FILES_WITHOUT_DOB).toBe(false);
  });
});

describe('no date of birth: refused, in the same words, however many times', () => {
  for (const tool of LANES) {
    it(`${tool} files nothing and says the same thing three times`, async () => {
      const sid = freshSid();
      const said: string[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await file(tool, sid);
        expect(res.success).toBe(false);
        expect(res.missingFields).toEqual(['date_of_birth']);
        said.push(String(res.message));
      }
      expect(new Set(said).size).toBe(1);
      expect(createTicketDurable).not.toHaveBeenCalled();
    });
  }

  it('a date that will not read is refused the same way', async () => {
    for (const tool of LANES) {
      const sid = freshSid();
      for (let i = 0; i < 2; i++) {
        const res = await file(tool, sid, { date_of_birth: 'sometime in the seventies' });
        expect(res.success, tool).toBe(false);
        expect(res.missingFields, tool).toEqual(['date_of_birth']);
      }
    }
    expect(createTicketDurable).not.toHaveBeenCalled();
  });
});

describe('a date of birth files as before', () => {
  for (const tool of LANES) {
    it(`${tool} files on the first try`, async () => {
      const res = await file(tool, freshSid(), { date_of_birth: 'March 17, 1973' });
      expect(res.success).toBe(true);
      const sent = createTicketDurable.mock.calls[0][0] as any;
      expect([sent.patientBirthYear, sent.patientBirthMonth, sent.patientBirthDay]).toEqual(['1973', '03', '17']);
    });
  }
});

describe('an urgent symptom is asked for the date once, then filed without it', () => {
  for (const tool of ['file_tech_ticket', 'file_optical_ticket', 'file_surgery_ticket'] as const) {
    it(`${tool} files to After Hours with no date`, async () => {
      const sid = freshSid();
      const urgent = { request_description: 'I had surgery last week and suddenly I cannot see out of that eye' };
      // Surgery's behaviour, mirrored: the date is asked for once (the shared ask-once step),
      // and an urgent symptom then files to After Hours however the caller answers.
      const first = await file(tool, sid, urgent);
      expect(first.success).toBe(false);
      expect(first.missingFields).toEqual(['date_of_birth']);
      expect(createTicketDurable).not.toHaveBeenCalled();
      const res = await file(tool, sid, urgent);
      expect(res.success).toBe(true);
      const sent = createTicketDurable.mock.calls[0][0] as any;
      expect(sent.departmentId).toBe(8);
      expect(sent.patientBirthYear).toBeUndefined();
    });
  }
});

describe('a date the caller said anywhere on the call counts as given', () => {
  const lines = (said: string) => [
    'AGENT: Thank you for calling Azul Vision. How can I help you today?',
    `CALLER: ${said}`,
    'AGENT: Thank you. Let me take a look at that for you.',
  ];

  for (const tool of LANES) {
    it(`${tool}: a labelled date in the opening request goes on the ticket with no argument`, async () => {
      const sid = freshSid();
      noteSpokenDob(sid, lines('Hi, this is a refill request for Testpatient Example, date of birth February 18, 1943, for my drops.'));
      const res = await file(tool, sid);
      expect(res.success, tool).toBe(true);
      const sent = createTicketDurable.mock.calls[0][0] as any;
      expect([sent.patientBirthYear, sent.patientBirthMonth, sent.patientBirthDay]).toEqual(['1943', '02', '18']);
    });
  }

  it('a date that is not a birthday does not count (an appointment, a surgery date, a phone number)', async () => {
    for (const said of [
      'My appointment is on February 18, 2027, can you move it?',
      'The surgery was on March 3, 2026 and the drops burn.',
      'You can call me back at 5 5 5 0 1 0 0 1 9 4 3.',
    ]) {
      const sid = freshSid();
      noteSpokenDob(sid, lines(said));
      const res = await file('file_tech_ticket', sid);
      expect(res.success, said).toBe(false);
    }
    expect(createTicketDurable).not.toHaveBeenCalled();
  });
});
