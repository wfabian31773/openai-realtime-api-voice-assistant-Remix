/**
 * v313 ROW 4 — a lookup that matches nobody files the request; it never
 * invents an identifier question.
 *
 * CA8d64a2770445775a6ee2b7981b4df389, 2026-12-09 (v309): the intake said
 * "file", two appointment lookups on the caller's name and date of birth
 * matched nobody, the agent asked for a record number no PCP field asks for,
 * and the caller hung up with nothing filed. Invented fixtures; the SID is the
 * only real id.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const lookupPatient = vi.fn();
const lookupByNameAndDOB = vi.fn();
vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../shared/schema', () => ({ callLogs: {} }));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: { lookupPatient, lookupByNameAndDOB },
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { pcpDirector } = await import('./director');

let n = 0;
const freshCall = () => `pcp-miss-${++n}`;
const call = async (agent: any, name: string, args: unknown) => {
  const t = agent.tools.find((tool: any) => tool.name === name);
  const raw = await t.invoke({} as any, JSON.stringify(args));
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return parsed?.result ?? parsed;
};
const build = (callId: string) =>
  createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }), {
    callId, callSid: `CA${callId}`, callerPhone: '+17605550100',
  });
const PATIENT = { patientFirstName: 'Testname', patientLastName: 'Example', patientDob: '1948-02-11' };
const miss = {
  patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0,
  scheduleReadStatus: 'available',
};
const unavailable = { ...miss, scheduleReadStatus: 'unavailable' };
const INVENTED_ID = /record number|MRN|account number|ID number/i;

beforeEach(() => {
  lookupPatient.mockReset().mockResolvedValue(miss);
  lookupByNameAndDOB.mockReset().mockResolvedValue(miss);
});

async function ready(callId: string) {
  pcpDirector.update(callId, {
    callPurpose: 'check_patient_scheduled', callerName: 'A Caller', callerRole: 'Coordinator',
    callerOrganization: 'An Organization', callerFacilityType: 'pcp_office', callbackNumber: '+17605550100',
  });
}

describe('replay: CA8d64 (two misses)', () => {
  it('first miss: no identifier is asked; spell the last name once, or file', async () => {
    const id = freshCall(); const agent = build(id); await ready(id);
    const r = await call(agent, 'lookup_patient_appointments', PATIENT);
    expect(r.patientFound).toBe(false);
    expect(r.next_step).toBe('spell_once_or_file');
    expect(String(r.guidance)).toMatch(/Do NOT ask for a record number/);
    expect(String(r.guidance)).toMatch(/create_pcp_task/);
  });

  it('second miss: file now, nothing more about who the patient is', async () => {
    const id = freshCall(); const agent = build(id); await ready(id);
    await call(agent, 'lookup_patient_appointments', PATIENT);
    const r = await call(agent, 'lookup_patient_appointments', { ...PATIENT, patientLastName: 'Exampel' });
    expect(r.next_step).toBe('file');
    expect(String(r.appointment_instruction)).toMatch(/File the request now with create_pcp_task/);
  });

  it('a new patient on the call starts the count again', async () => {
    const id = freshCall(); const agent = build(id); await ready(id);
    await call(agent, 'lookup_patient_appointments', PATIENT);
    await call(agent, 'lookup_patient_appointments', PATIENT);
    pcpDirector.update(id, { patientFirstName: 'Other', patientLastName: 'Person', patientDob: '1960-01-01' });
    const r = await call(agent, 'lookup_patient_appointments', { patientFirstName: 'Other', patientLastName: 'Person', patientDob: '1960-01-01' });
    expect(r.next_step).toBe('spell_once_or_file');
  });
});

describe('what this must not move', () => {
  it('a schedule that could not be read is not a miss: no file-now guidance', async () => {
    lookupPatient.mockResolvedValue(unavailable);
    const id = freshCall(); const agent = build(id); await ready(id);
    const r = await call(agent, 'lookup_patient_appointments', PATIENT);
    expect(r.next_step).toBeUndefined();
  });

  it('nothing in the miss copy tells the model to ask for an identifier', async () => {
    const id = freshCall(); const agent = build(id); await ready(id);
    const r = await call(agent, 'lookup_patient_appointments', PATIENT);
    const told = String(r.guidance).replace(/Do NOT ask for a record number, MRN, account number, address or any other identifier/, '');
    expect(told).not.toMatch(INVENTED_ID);
  });
});

describe('Codex review of #577: a name-only fallback is a miss too', () => {
  it('the second withheld name-only match files instead of offering the same step again', async () => {
    lookupPatient.mockResolvedValue({
      patientFound: true, matchedBy: 'name_only', identity: { unique: true, candidateCount: 1, candidates: [] },
      upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0, scheduleReadStatus: 'available',
    });
    const id = freshCall(); const agent = build(id); await ready(id);
    const first = await call(agent, 'lookup_patient_appointments', PATIENT);
    expect(first.suppressed).toBe('not_name_and_dob');
    expect(first.next_step).toBeUndefined();
    const second = await call(agent, 'lookup_patient_appointments', PATIENT);
    expect(second.suppressed).toBe('not_name_and_dob');
    expect(second.next_step).toBe('file');
    expect(second.upcomingAppointments).toEqual([]);
  });
});
