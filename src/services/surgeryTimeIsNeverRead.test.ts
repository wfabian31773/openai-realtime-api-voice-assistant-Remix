import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
});

import { ScheduleLookupService } from './scheduleLookupService';
import { appointmentAccess } from './appointmentAccess';
import { pickTheAppointments, type ActionableAppointment } from './afterHoursAppointmentActions';
import { isSurgeryAppointment, SURGERY_TIME_NOTE } from './surgeryTime';
import { visitsTheAskCanMean } from '../tools/heldAppointmentAsk';
import { hubOfficeType } from './consoleScheduleFacts';

/**
 * Wayne, 2026-12-17: a patient complained the voice agent gave out a surgery
 * date AND time. The date is fine. The time on our schedule is a filler: the
 * surgery center sets the real time about 48 hours before the surgery. No
 * reader may hand a surgery's clock time to a model. Synthetic rows only.
 */

function isoDaysFromToday(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const SURGERY_DAY = isoDaysFromToday(20);
const EXAM_DAY = isoDaysFromToday(40);

const person = { personId: '00000000-0000-4000-8000-000000000001', patientFirstName: 'Test', patientLastName: 'Patient' };
const SURGERY_ROW = {
  ...person, appointmentDate: SURGERY_DAY, appointmentStart: '0730', appointmentEnd: '0830', appointmentStatus: 'Active',
  renderingPhysician: 'Ada Quill, MD', doctorType: 'MD', officeLocation: 'Montebello ASC', officeLocationType: 'ASC - Prof',
  serviceCategory1: 'Surgery',
};
const EXAM_ROW = {
  ...person, appointmentDate: EXAM_DAY, appointmentStart: '1015', appointmentEnd: '1045', appointmentStatus: 'Active',
  renderingPhysician: 'Ada Quill, MD', doctorType: 'MD', officeLocation: 'Whittier', officeLocationType: 'Clinic',
  serviceCategory1: 'Follow Up',
};

function build(rows: unknown[]) {
  const svc = new ScheduleLookupService();
  return (svc as unknown as { buildContext: (r: unknown[], m: string, o?: unknown) => any })
    .buildContext(rows, 'name_and_dob', { keyedByPerson: true });
}

describe('a surgery time is never read to a caller', () => {
  it('knows a surgery by its visit type or by a surgery center booking', () => {
    expect(isSurgeryAppointment({ eventName: 'Surgery' })).toBe(true);
    // Wayne 2026-12-18: LASIK is done in our offices, its time is real; blephs are at the surgery center.
    expect(isSurgeryAppointment({ eventName: 'Lasik Surgery' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Lasik Enhancement' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Lasik Surgery', officeLocationType: 'ASC - Prof' })).toBe(true);
    expect(isSurgeryAppointment({ eventName: 'Bleph Procedure' })).toBe(true);
    expect(isSurgeryAppointment({ eventName: 'Follow Up', officeLocationType: 'ASC - Prof' })).toBe(true);
    expect(isSurgeryAppointment({ eventName: 'Follow Up', officeLocationType: 'Clinic' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Dilated Exam' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Post Op' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Surgery Consultation' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Surgical Evaluation' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Pre-Op Surgery Visit' })).toBe(false);
    expect(isSurgeryAppointment({ eventName: 'Cataract Surgery' })).toBe(true);
  });

  it('the schedule read keeps the surgery date and drops its time; an exam keeps its time', () => {
    const ctx = build([SURGERY_ROW, EXAM_ROW]);
    const [surgery, exam] = ctx.upcomingAppointments;
    expect(surgery.isoDate).toBe(SURGERY_DAY);
    expect(surgery.startTime).toBeUndefined();
    expect(surgery.endTime).toBeUndefined();
    expect(surgery.timeOfDay).toBe(SURGERY_TIME_NOTE);
    expect(exam.startTime).toBe('10:15 AM');

    const text = new ScheduleLookupService().formatContextForAgent(ctx);
    expect(text).not.toMatch(/7:30|8:30/);
    expect(text).toMatch(/48 hours/);
    expect(text).toMatch(/10:15 AM/);
  });

  it('LASIK keeps its time beside a date-only bleph, and the instruction says so (Codex on #625)', () => {
    const bleph = { ...SURGERY_ROW, serviceCategory1: 'Bleph Procedure' };
    const lasik = { ...EXAM_ROW, serviceCategory1: 'Lasik Surgery', officeLocationType: 'Clinic' };
    const out = appointmentAccess(build([bleph, lasik]), true) as any;
    expect(out.upcoming_appointments[0].time).toBeNull();
    expect(out.upcoming_appointments[1].time).toBe('10:15 AM');
    expect(out.appointment_instruction).toMatch(/LASIK included, keeps its listed time/);
  });

  it('the appointment tool shows no surgery time and says who sets it', () => {
    const out = appointmentAccess(build([SURGERY_ROW]), true) as any;
    expect(out.next_appointment.date).toBe(SURGERY_DAY);
    expect(out.next_appointment.time).toBeNull();
    expect(out.next_appointment.time_note).toBe(SURGERY_TIME_NOTE);
    expect(JSON.stringify(out)).not.toMatch(/7:30|8:30/);
    expect(out.appointment_instruction).toMatch(/surgery center sets the time and calls about 48 hours before/);
  });

  it('the after-hours cancel/confirm never reads a lone surgery time back', () => {
    const fact: ActionableAppointment = {
      appointmentId: 'a1', personId: person.personId, isoDate: SURGERY_DAY, begin: '0730',
      cancelled: false, rescheduled: false, kept: false, eventName: 'Surgery',
    } as ActionableAppointment;
    const picked = pickTheAppointments('confirm', [fact], { day: SURGERY_DAY }) as any;
    expect(picked.readBackTime).toBeUndefined();
    expect(picked.refusal).toBe('procedure_appointment');
  });

  it('a surgery center or hospital booking with a plain visit type is a surgery too (Codex on #623)', () => {
    expect(isSurgeryAppointment({ eventName: 'Follow Up', officeLocationType: hubOfficeType('surgery_center') })).toBe(true);
    expect(isSurgeryAppointment({ eventName: 'Follow Up', officeLocationType: hubOfficeType('hospital') })).toBe(true);
    expect(isSurgeryAppointment({ eventName: 'Follow Up', officeLocationType: hubOfficeType('clinic') })).toBe(false);
    const fact = {
      appointmentId: 'a2', personId: person.personId, isoDate: SURGERY_DAY, begin: '0730',
      cancelled: false, rescheduled: false, kept: false, eventName: 'Follow Up', officeLocationType: hubOfficeType('hospital'),
    } as ActionableAppointment;
    const picked = pickTheAppointments('confirm', [fact], { day: SURGERY_DAY }) as any;
    expect(picked.readBackTime).toBeUndefined();
    expect(picked.refusal).toBe('procedure_appointment');
    // The same clinic visit is still read back with its real time.
    const clinic = pickTheAppointments('confirm', [{ ...fact, officeLocationType: hubOfficeType('clinic') }], { day: SURGERY_DAY }) as any;
    expect(clinic.readBackTime).toBe('7:30 AM');
  });

  it('a time said on a day with a surgery and a visit picks neither (Codex on #623)', () => {
    const base = { personId: person.personId, isoDate: SURGERY_DAY, cancelled: false, rescheduled: false, kept: false };
    const facts = [
      { ...base, appointmentId: 's', begin: '0730', eventName: 'Surgery', officeLocationType: 'ASC - Prof' },
      { ...base, appointmentId: 'v', begin: '1000', eventName: 'Follow Up', officeLocationType: 'Clinic' },
    ] as ActionableAppointment[];
    const picked = pickTheAppointments('cancel', facts, { day: SURGERY_DAY, time: '10:00 AM' }) as any;
    expect(picked.targets).toBeUndefined();
    expect(picked.refusal).toBe('appointment_ambiguous');
  });

  it('"what time is my surgery" is still answered on the call (by the note), not filed', () => {
    const held = [{ date: SURGERY_DAY, time: SURGERY_TIME_NOTE, office: 'Montebello ASC', kind: 'Surgery Surgery' }];
    expect(visitsTheAskCanMean('what time is my surgery', held)).toHaveLength(1);
  });
});
