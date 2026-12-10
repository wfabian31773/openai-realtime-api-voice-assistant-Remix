/**
 * v313 — VA-95375 (optical, 2026-12-08): the caller asked to confirm a visit,
 * the agent found it and read it out, the caller said yes, and the agent still
 * called `file_optical_ticket` and promised a callback. Wayne, 2026-12-10:
 * "when the agent read the appointment, the caller was satisfied and nothing
 * is left to do, don't file." The optical, surgery and records filing tools
 * now decline once, and say why; a second call files, so nothing is lost.
 * Every word below is synthetic.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: { releaseTicketCreationLock: async () => {} } }));
vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});

import { ticketingApiClient } from '../../server/services/ticketingApiClient';
import { runTool } from './registry';
import './sharedPatientTools';
import './surgeryTools';
import './medicalRecordsTools';
import './opticalTools';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from './verifiedIdentity';
import { resetGateAttempts } from './gateAttempts';
import {
  agentReadAHeldAppointment, asksOnlyAboutHeldAppointment, callerWillCallTheOffice, namedDatesAreHeld,
} from './heldAppointmentAsk';

const sid = 'CA' + '9'.repeat(32);
const HELD = '2026-12-08';
const CONFIRM = 'Patient wants to confirm her appointment today, December 8th at 3 PM with Dr Sample at the Sampleton office.';
const base = {
  call_sid: sid, first_name: 'Testa', last_name: 'Lake', date_of_birth: '1950-01-02', callback_number: '5555550100',
  location: 'Sampleton', requester: 'I am the patient', form_channel: 'declined', deliver_to: 'to me', date_range: 'everything',
};

beforeEach(() => {
  vi.restoreAllMocks();
  resetVerifiedIdentities();
  resetGateAttempts();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-08T20:00:00Z'));
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(ticketingApiClient, 'lookupProviderAndLocation').mockResolvedValue({ success: true, locationId: 31 });
  vi.spyOn(ticketingApiClient as any, 'warmUpIfStale').mockResolvedValue(true);
  rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
    nextAppointment: { date: HELD, location: 'Sampleton', provider: 'Dr Sample' } });
});

describe('the filing tools decline a question about a held visit, once', () => {
  it.each(['file_optical_ticket', 'file_surgery_ticket', 'file_records_ticket'])('%s: VA-95375 is not filed', async (tool) => {
    const send = vi.spyOn(ticketingApiClient as any, 'makeRequest').mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
    const first = await runTool(tool, { ...base, request_description: CONFIRM });
    expect(first).toMatchObject({ success: false, ticketCreated: false, answered_on_the_call: true });
    expect((first as unknown as { upcoming_appointments: Array<{ date: string }> }).upcoming_appointments[0].date).toBe(HELD);
    expect(String((first as unknown as { fix: string }).fix)).toMatch(/Do not file and do not give a ticket number/);
    expect(send).not.toHaveBeenCalled();
    // A second call on the same call files: the agent was told to call again only if something is left.
    const second = await runTool(tool, { ...base, request_description: CONFIRM });
    expect(second).not.toMatchObject({ answered_on_the_call: true });
  });

  it.each([
    ['no date named', 'Patient wants to confirm her appointment.'],
    ['a date not on the schedule', 'Patient wants to confirm her appointment on December 20th at 3 PM.'],
    ['a change asked for too', 'Patient wants to confirm, then reschedule, her appointment on December 8th.'],
    ['an urgent symptom', 'Patient wants to confirm her appointment on December 8th; sudden loss of vision since this morning.'],
  ])('files with %s', async (_label, request_description) => {
    vi.spyOn(ticketingApiClient as any, 'makeRequest').mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
    const out = await runTool('file_optical_ticket', { ...base, request_description });
    expect(out).not.toMatchObject({ answered_on_the_call: true });
  });

  it('files when nobody was identified for certain', async () => {
    resetVerifiedIdentities();
    rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', certain: false,
      nextAppointment: { date: HELD, location: 'Sampleton' } });
    vi.spyOn(ticketingApiClient as any, 'makeRequest').mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
    const out = await runTool('file_optical_ticket', { ...base, request_description: CONFIRM });
    expect(out).not.toMatchObject({ answered_on_the_call: true });
  });

  it('a surgery question needs a surgery on the schedule, not just the next visit', async () => {
    vi.spyOn(ticketingApiClient as any, 'makeRequest').mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
    const ask = 'Patient wants to confirm the time of her surgery on December 8th.';
    // The routing copy of the next visit has no type: it never answers a surgery question.
    expect(await runTool('file_surgery_ticket', { ...base, request_description: ask })).not.toMatchObject({ answered_on_the_call: true });
    resetVerifiedIdentities();
    resetGateAttempts();
    const row = (appointmentType: string) => ({ date: 'December 8, 2026', isoDate: HELD, dayOfWeek: 'Tuesday', timeOfDay: '3:00 PM',
      startTime: '15:00', location: 'Sampleton', provider: 'Dr Sample', status: 'Scheduled', appointmentType });
    rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
      nextAppointment: { date: HELD, location: 'Sampleton' },
      appointmentContext: { upcomingAppointments: [row('Post-Op Visit')], pastAppointments: [] } as any });
    expect(await runTool('file_surgery_ticket', { ...base, request_description: ask })).not.toMatchObject({ answered_on_the_call: true });
    resetVerifiedIdentities();
    resetGateAttempts();
    rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
      nextAppointment: { date: HELD, location: 'Sampleton' },
      appointmentContext: { upcomingAppointments: [row('Cataract Surgery')], pastAppointments: [] } as any });
    expect(await runTool('file_surgery_ticket', { ...base, request_description: ask })).toMatchObject({ answered_on_the_call: true });
  });

  it('a surgery and an exam on the same day are two visits: the surgery question files (Codex P2 on #580, 2b8bfa8)', async () => {
    resetVerifiedIdentities();
    const row = (appointmentType: string, startTime: string) => ({ date: '2026-12-15', isoDate: '2026-12-15', dayOfWeek: 'x', timeOfDay: startTime,
      startTime, location: 'Sampleton', provider: 'Dr Sample', status: 'Scheduled', appointmentType });
    rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
      nextAppointment: { date: '2026-12-15', location: 'Sampleton' },
      appointmentContext: { upcomingAppointments: [row('Cataract Surgery', '07:00'), row('Exam', '09:00')], pastAppointments: [] } as any });
    const out = await runTool('file_surgery_ticket', { ...base, request_description: 'Patient wants to confirm her surgery on December 15th.' });
    expect(out).not.toMatchObject({ answered_on_the_call: true });
  });

  it('"tomorrow" with a surgery and an exam on that day is not an answer either (Codex P2 on #580, 108eef3)', async () => {
    resetVerifiedIdentities();
    const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(Date.now() + 24 * 3600 * 1000));
    const row = (appointmentType: string, startTime: string) => ({ date: tomorrow, isoDate: tomorrow, dayOfWeek: 'x', timeOfDay: startTime,
      startTime, location: 'Sampleton', provider: 'Dr Sample', status: 'Scheduled', appointmentType });
    rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
      nextAppointment: { date: tomorrow, location: 'Sampleton' },
      appointmentContext: { upcomingAppointments: [row('Cataract Surgery', '07:00'), row('Exam', '09:00')], pastAppointments: [] } as any });
    const out = await runTool('file_surgery_ticket', { ...base, request_description: 'Patient wants to confirm her surgery tomorrow.' });
    expect(out).not.toMatchObject({ answered_on_the_call: true });
  });

  it('names the visit asked about, not just the first few (Codex P2 on #580)', async () => {
    resetVerifiedIdentities();
    const row = (isoDate: string) => ({ date: isoDate, isoDate, dayOfWeek: 'x', timeOfDay: '9:00 AM', startTime: '09:00',
      location: 'Sampleton', provider: 'Dr Sample', status: 'Scheduled', appointmentType: 'Exam' });
    rememberVerifiedIdentity(sid, { firstName: 'Testa', lastName: 'Lake', dateOfBirth: '1950-01-02', certain: true,
      nextAppointment: { date: '2026-12-09', location: 'Sampleton' },
      appointmentContext: { upcomingAppointments: ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-15'].map(row), pastAppointments: [] } as any });
    const out = await runTool('file_optical_ticket', { ...base, request_description: 'Patient wants to confirm her appointment on December 15th.' });
    expect(out).toMatchObject({ answered_on_the_call: true });
    expect((out as unknown as { upcoming_appointments: Array<{ date: string }> }).upcoming_appointments.map((a) => a.date)).toEqual(['2026-12-15']);
  });

  it('a records ask on the records tool is never declined', async () => {
    vi.spyOn(ticketingApiClient as any, 'makeRequest').mockResolvedValue({ success: true, ticketNumber: 'VA-SYNTHETIC' });
    const out = await runTool('file_records_ticket', { ...base,
      request_description: 'Patient wants a copy of her medical records from her December 8th visit.' });
    expect(out).not.toMatchObject({ answered_on_the_call: true });
  });
});

describe('the readers', () => {
  it.each([
    'Patient wants to confirm her appointment today, December 8th at 3 PM with Dr Sample at the Sampleton office.',
    'Asking when his next appointment is.',
    'Caller wants to know what time her surgery is tomorrow.',
    'Asking which office the appointment is at.',
    'Patient calling to verify the date of her cataract surgery.',
  ])('a question about a held visit: %s', (t) => expect(asksOnlyAboutHeldAppointment(t)).toBe(true));

  it.each([
    'Wants to reschedule her appointment.',
    'Wants to confirm appointment and asks about pre-op instructions.',
    'Confirm appointment; also needs a refill.',
    'Could not find an upcoming appointment; patient wants to confirm.',
    'Wants a callback to confirm surgery time.',
    'Wants to confirm the appointment and asks if she can drive.',
    'Facility wants to confirm surgery time to arrange transport.',
    'Patient is running late for her appointment.',
    'Wants records sent before the appointment.',
    'Asking when they are going to schedule the surgery.',
    'Wants to know when the surgery will be scheduled.',
    // The replay's near misses (2026-11-10..12-10), reworded: each had a real ask.
    'Patient asking about surgical options for upcoming surgery on November 19th.',
    'Patient wants the coordinator to confirm whether they will call before the surgery on December 7th.',
    'Caller wants the office to confirm what the appointment today is for.',
    'What time do we check in for the surgery on November 24th?',
    'Supposed to have surgery on the 7th but nobody called with what time.',
    'Needs confirmation of a surgery on December 11th; the system is not showing any upcoming appointments.',
    'Calling to confirm whether the December 15 appointment is surgery or just a doctor visit.',
    'When do I start the drops, before or after surgery on December 22?',
    'Wants the date and time of the procedure and any restrictions starting today.',
    'Has not heard anything about the surgery and wants to confirm the address.',
  ])('anything else, or no answer on file: %s', (t) => expect(asksOnlyAboutHeldAppointment(t)).toBe(false));

  it('dates named must be on the schedule', () => {
    const held = [{ date: '2026-12-08' }];
    expect(namedDatesAreHeld('confirm on December 8th', held)).toBe(true);
    expect(namedDatesAreHeld('confirm on 12/08', held)).toBe(true);
    expect(namedDatesAreHeld('confirm on December 9th', held)).toBe(false);
    expect(namedDatesAreHeld('confirm my appointment', held)).toBe(true);
  });

  it('the agent saying the date, spelled or spoken, not cut off', () => {
    const held = [{ date: '2026-12-08' }];
    const now = new Date('2026-12-01T20:00:00Z');
    expect(agentReadAHeldAppointment('AGENT: You have an appointment on December eighth at three PM.', held, now)).toBe(true);
    expect(agentReadAHeldAppointment('AGENT: Your appointment is Tuesday, December 8th at 3 PM.', held, now)).toBe(true);
    expect(agentReadAHeldAppointment('AGENT: You have an appointment on December eighth. [interrupted]', held, now)).toBe(false);
    expect(agentReadAHeldAppointment('CALLER: Is it December eighth?', held, now)).toBe(false);
    expect(agentReadAHeldAppointment('AGENT: Your appointment today is at 3:40 PM.', held, new Date('2026-12-08T20:00:00Z'))).toBe(true);
  });

  it('the caller saying they will call the office after the agent gave its number', () => {
    const handed = "AGENT: The Sampleton office number is five five five, and they can check directly.";
    expect(callerWillCallTheOffice(`${handed}\nCALLER: Okay, let me give 'em a call.`)).toBe(true);
    expect(callerWillCallTheOffice(`${handed}\nCALLER: I'll call them.`)).toBe(true);
    expect(callerWillCallTheOffice(`${handed}\nCALLER: No, have someone call me.`)).toBe(false);
    expect(callerWillCallTheOffice("CALLER: I'll call them.")).toBe(false);
  });
});
