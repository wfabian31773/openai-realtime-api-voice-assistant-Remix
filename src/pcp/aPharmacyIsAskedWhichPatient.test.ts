/**
 * v291 — A PHARMACY IS ASKED WHICH PATIENT BEFORE IT FILES.
 *
 * v235 asks the patient's name and date of birth on a request about a patient,
 * and on a purpose whose policy row asks no patient it relies on the model's
 * `requestIsAboutAPatient`. On pharmacy calls the model rarely sets it: a
 * pharmacist asking to clarify directions, verify a prescription or check a
 * refill was filed with no patient on it.
 *
 * MEASURED, Support Center, PCP agent tickets 2026-11-21 01:00 to 12-05 01:00
 * UTC with `caller_facility_type = pharmacy`: 38, 24 of them with no patient
 * name (about 1.7 a day). Read one by one, 22 of the 24 were about one
 * patient's prescription (clarification, verification, refill, an alternative
 * medication, a quantity); 2 were a caller who only asked for a person. The
 * Daybooks of 12-03 and 12-04 scored three of them "no patient identified,
 * never asked": PCP-93360, PCP-93579, PCP-93660.
 *
 * THE CHANGE (`requestConcernsAPatient`): a pharmacy caller's request is about
 * a patient unless the model says it is not (`requestIsAboutAPatient: false`).
 * Pharmacies that name themselves still file (ruling 2026-12-04); this only
 * asks the patient before filing, once, like every other v235 ask.
 *
 * The SIDs and ticket numbers are real; every word below is synthetic.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

// Not the lunch hour: transfers are off 12:00-12:59 Pacific.
const NOT_LUNCH = new Date('2026-11-13T17:00:00Z');
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOT_LUNCH);
});
afterAll(() => {
  vi.useRealTimers();
});

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../server/db', () => ({ db: {} }));

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'PCP-90000' })),
  createTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'VA-90100' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { pcpDirector, requestConcernsAPatient } = await import('./director');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

let n = 0;
function agentFor(sid: string) {
  // A SID is used once per test: the director keys on the call id.
  const callId = `${sid}-${++n}`;
  return {
    callId,
    agent: createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
      callId,
      callSid: sid,
      callerPhone: '+15005550006',
    } as never),
  };
}

/** A synthetic office and patient. */
const OFFICE = { callerName: 'Test Assistant', callerOrganization: 'Example Family Practice' };
const PATIENT = { patientFirstName: 'Test', patientLastName: 'Patient' };

beforeEach(() => {
  ticketing.createPcpTicket.mockClear();
  ticketing.createPcpTicket.mockResolvedValue({ success: true, ticketNumber: 'PCP-90000' });
  ticketing.createTicket.mockClear();
  ticketing.createTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-90100' });
});


const PHARMACY: Array<[ticket: string, sid: string, purpose: string]> = [
  ['PCP-93360', 'CA18da0181ecfe66e22304d7ba036923ba', 'pharmaceutical_representative'],
  ['PCP-93579', 'CA186efc7cb679f27b91dc79b612d4b11d', 'pharmaceutical_representative'],
  ['PCP-93660', 'CA251f0cff401b5ec11953a059ea1e8019', 'service_inquiry'],
  ['PCP-92064', 'CA048a17182a078329af894a80031abdb9', 'service_inquiry'],
  ['PCP-92397', 'CAd56829396991da26315644b7214490dc', 'service_inquiry'],
  ['PCP-89913', 'CAb176353975e0da2cba442725e6c315b7', 'service_inquiry'],
  ['PCP-89828', 'CA7584b13c77780ebaab4aa8437270244f', 'service_inquiry'],
  ['PCP-89982', 'CA644e541ff06dcdf3d13dc292fc7ae1c0', 'service_inquiry'],
];
const PHARMACIST = { callerName: 'Test Pharmacist', callerOrganization: 'Example Pharmacy', callerFacilityType: 'pharmacy' };

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('a pharmacy is asked which patient, then the date of birth, before filing', () => {
  it.each(PHARMACY)('%s (%s, %s)', async (_ticket, sid, purpose) => {
    const { agent, callId } = agentFor(sid);
    const first = await call(agent, 'record_pcp_intake', { ...PHARMACIST, callPurpose: purpose });
    expect(first.nextQuestion?.field).toBe('patientFirstName');
    const second = await call(agent, 'record_pcp_intake', PATIENT);
    expect(second.nextQuestion?.field).toBe('patientDob');
    pcpDirector.clear(callId);
  });
});

describe('what is not asked', () => {
  it.each(PHARMACY.slice(0, 3))('%s: the model saying the request is not about a patient wins', async (_ticket, sid, purpose) => {
    const { agent, callId } = agentFor(sid);
    const first = await call(agent, 'record_pcp_intake', { ...PHARMACIST, callPurpose: purpose, requestIsAboutAPatient: false });
    expect(first.nextQuestion?.field).not.toBe('patientFirstName');
    expect(first.intakeMissing ?? []).not.toContain('patientDob');
    pcpDirector.clear(callId);
  });

  it('an office that is not a pharmacy, on the same purpose, is asked about no patient (main unchanged)', async () => {
    const { agent, callId } = agentFor('CAv291office00000000000000000000000');
    const first = await call(agent, 'record_pcp_intake', { ...OFFICE, callPurpose: 'service_inquiry' });
    expect(first.nextQuestion?.field).not.toBe('patientFirstName');
    expect(requestConcernsAPatient(pcpDirector.get(callId))).toBe(false);
    pcpDirector.clear(callId);
  });

  it.each(['pcp_office', 'referring_provider', 'health_plan', 'ipa_medical_group', 'hospital_medical_facility', 'pharmaceutical_representative', 'other_healthcare_organization'])(
    'a %s caller on a service inquiry is asked about no patient (only a pharmacy is)',
    async (facility) => {
      const { agent, callId } = agentFor(`CAv291${facility}`.padEnd(34, '0').slice(0, 34));
      const first = await call(agent, 'record_pcp_intake', { ...OFFICE, callerFacilityType: facility, callPurpose: 'service_inquiry' });
      expect(first.nextQuestion?.field).not.toBe('patientFirstName');
      pcpDirector.clear(callId);
    },
  );

  it('the model is told to send false for a pharmacy not calling about a patient (Codex P2 on #553)', () => {
    const { agent } = agentFor('CAv291wire000000000000000000000000');
    const intake = agent.tools.find((t: any) => t.name === 'record_pcp_intake') as any;
    const d = intake.parameters.properties.requestIsAboutAPatient.description as string;
    expect(d).toMatch(/FALSE when it concerns no specific patient/);
    expect(d).toMatch(/send FALSE for a pharmacy that is not calling about a patient/);
  });

  it('the rule reads the facility type, not the purpose', () => {
    const { callId } = agentFor('CAv291unit0000000000000000000000000');
    pcpDirector.update(callId, { ...OFFICE, callPurpose: 'service_inquiry' });
    expect(requestConcernsAPatient(pcpDirector.get(callId))).toBe(false);
    pcpDirector.update(callId, { callerFacilityType: 'pharmacy' } as never);
    expect(requestConcernsAPatient(pcpDirector.get(callId))).toBe(true);
    pcpDirector.update(callId, { requestIsAboutAPatient: false } as never);
    expect(requestConcernsAPatient(pcpDirector.get(callId))).toBe(false);
    pcpDirector.clear(callId);
  });
});
