/**
 * The after-hours route: which calls the operator routed himself on 2026-10-02.
 *
 * "1, no, it should record an urgent ticket in after hours" — a post-op
 * medication problem is not a reason to ring the on-call provider.
 * "same day tickets are worked in the after hours department."
 *
 * Synthetic wording throughout; the shapes are the 2026-10-01/02 corpus calls
 * named in afterHoursRouting.ts.
 */
import { describe, it, expect } from 'vitest';
import {
  afterHoursRouteNote,
  mentionsPostOpMedication,
  minutesOf,
  pacificNow,
  recordHasAppointmentLaterToday,
  routeAfterHoursTicket,
  soundsSameDay,
} from './afterHoursRouting';

/** 2026-10-02 06:30 Pacific (PDT, UTC-7) — the morning window. */
const MORNING = new Date('2026-10-02T13:30:00Z');
/** 2026-10-01 20:00 Pacific — after the office day ended. */
const EVENING = new Date('2026-10-02T03:00:00Z');

describe('post-op medication', () => {
  it('reads the corpus shape: a procedure today and drops not at the pharmacy', () => {
    // CAb475175ff010615e82b9f6799c0fb114, in synthetic words.
    expect(
      mentionsPostOpMedication(
        'I had a surgical procedure today and my steroid eye drop prescription is not at the pharmacy',
      ),
    ).toBe(true);
    expect(mentionsPostOpMedication('Post-op patient ran out of drops')).toBe(true);
    expect(mentionsPostOpMedication('después de la cirugía no tengo las gotas en la farmacia')).toBe(true);
  });

  it('needs BOTH halves: surgery alone or a refill alone is not it', () => {
    expect(mentionsPostOpMedication('I had surgery last week and want to book my follow-up')).toBe(false);
    expect(mentionsPostOpMedication('I need a refill of my glaucoma drops at the pharmacy')).toBe(false);
  });

  it('a FUTURE operation is not post-op', () => {
    expect(mentionsPostOpMedication('My surgery is tomorrow and the pharmacy has not got my drops')).toBe(false);
  });

  it('"had surgery scheduled" is still a future operation (Codex P2, #345)', () => {
    expect(
      mentionsPostOpMedication('I had surgery scheduled for tomorrow and my drops are not at the pharmacy'),
    ).toBe(false);
    expect(mentionsPostOpMedication('After my surgery next week I will need the drops from the pharmacy')).toBe(false);
    expect(mentionsPostOpMedication('Had a procedure booked for Monday, pharmacy has no prescription')).toBe(false);
  });

  it('a completed operation still counts when a follow-up is scheduled later in the sentence', () => {
    expect(
      mentionsPostOpMedication(
        'I had surgery today, my follow-up is scheduled for tomorrow, and the drops are not at the pharmacy',
      ),
    ).toBe(true);
  });

  it('routes URGENT to After Hours on the model flag or the words, at any hour', () => {
    for (const now of [MORNING, EVENING]) {
      expect(routeAfterHoursTicket({ postOpMedication: true, text: 'prescription problem', now })).toEqual({
        kind: 'post_op_medication',
        departmentId: 8,
        priority: 'urgent',
      });
      expect(
        routeAfterHoursTicket({ text: 'post op drops never reached the pharmacy', now }).kind,
      ).toBe('post_op_medication');
    }
  });

  it('outranks same-day', () => {
    expect(
      routeAfterHoursTicket({
        postOpMedication: true,
        appointmentToday: true,
        text: 'x',
        now: MORNING,
      }).kind,
    ).toBe('post_op_medication');
  });
});

describe('same-day', () => {
  it('reads today-plus-a-visit, and the running-late shape that never says today', () => {
    expect(soundsSameDay('Confirming an appointment for today at 2 PM')).toBe(true);
    expect(soundsSameDay('needs to be seen today for an appointment, eye pain')).toBe(true);
    expect(soundsSameDay('running about ten minutes late for the 8 o clock')).toBe(true);
    expect(soundsSameDay('estoy afuera del edificio para mi cirugía')).toBe(true);
    expect(soundsSameDay('tiene una cita hoy a las 9')).toBe(true);
  });

  it('today without a visit, or a visit without today, is not it', () => {
    expect(soundsSameDay('I called today about my glasses')).toBe(false);
    expect(soundsSameDay('I want to reschedule my appointment next week')).toBe(false);
  });

  it('routes to After Hours in the morning, with NO priority of its own', () => {
    const r = routeAfterHoursTicket({ appointmentToday: true, text: 'confirm', now: MORNING });
    expect(r).toEqual({ kind: 'same_day', departmentId: 8 });
    expect('priority' in r).toBe(false);
  });

  it('never after the office day has ended — "today" is then a day that is over', () => {
    expect(routeAfterHoursTicket({ appointmentToday: true, text: 'confirm', now: EVENING }).kind).toBe('default');
    expect(
      routeAfterHoursTicket({ text: 'question about my appointment today', now: EVENING }).kind,
    ).toBe('default');
  });

  it('the confirmed record backstops the model: an appointment LATER today', () => {
    const later = [{ isoDate: '2026-10-02', startTime: '8:00 AM' }];
    const earlier = [{ isoDate: '2026-10-02', startTime: '6:00 AM' }];
    const tomorrow = [{ isoDate: '2026-10-03', startTime: '8:00 AM' }];
    expect(recordHasAppointmentLaterToday(later, MORNING)).toBe(true);
    expect(recordHasAppointmentLaterToday(earlier, MORNING)).toBe(false);
    expect(recordHasAppointmentLaterToday(tomorrow, MORNING)).toBe(false);
    expect(recordHasAppointmentLaterToday([{ isoDate: '2026-10-02' }], MORNING)).toBe(true);
    expect(
      routeAfterHoursTicket({ text: 'a question', appointmentIntent: true, confirmedUpcoming: later, now: MORNING })
        .kind,
    ).toBe('same_day');
    expect(
      routeAfterHoursTicket({ text: 'question about my appointment', confirmedUpcoming: later, now: MORNING }).kind,
    ).toBe('same_day');
  });

  it('the record says WHEN they are due, not WHAT they are calling about (Codex P2, #345)', () => {
    const later = [{ isoDate: '2026-10-02', startTime: '2:00 PM' }];
    for (const text of ['refill of my glaucoma drops', 'question about my bill']) {
      expect(routeAfterHoursTicket({ text, confirmedUpcoming: later, now: MORNING }), text).toEqual({
        kind: 'default',
      });
    }
  });

  it('everything else is the app\'s to decide, as before', () => {
    expect(routeAfterHoursTicket({ text: 'refill of my glaucoma drops', now: MORNING })).toEqual({ kind: 'default' });
  });
});

describe('optical — the model names it, the words do not', () => {
  it('files to Optical only when the model set optical_request', () => {
    expect(routeAfterHoursTicket({ opticalRequest: true, text: 'When will they be ready?', now: EVENING })).toEqual({
      kind: 'optical',
      departmentId: 1,
    });
  });

  it('does not infer Optical from glasses or contacts in the summary', () => {
    for (const text of [
      'When will my glasses be ready for pickup?',
      'Caller stated that their glasses broke at the hinge',
      'Are my contacts ready?',
      'I need to order new frames',
    ]) {
      expect(routeAfterHoursTicket({ text, now: EVENING }), text).toEqual({ kind: 'default' });
      expect(routeAfterHoursTicket({ text, now: MORNING }), text).toEqual({ kind: 'default' });
    }
  });

  it('a pickup today is still Optical, not same-day After Hours', () => {
    expect(
      routeAfterHoursTicket({
        opticalRequest: true,
        appointmentToday: true,
        text: 'Picking up glasses today',
        now: MORNING,
      }).kind,
    ).toBe('optical');
  });

  it('post-op medication still outranks Optical', () => {
    expect(
      routeAfterHoursTicket({
        opticalRequest: true,
        postOpMedication: true,
        text: 'x',
        now: EVENING,
      }).kind,
    ).toBe('post_op_medication');
  });
});

describe('the clock is the practice\'s', () => {
  it('reads Pacific whatever the server runs', () => {
    expect(pacificNow(MORNING)).toEqual({ isoDate: '2026-10-02', minutes: 6 * 60 + 30 });
    expect(pacificNow(EVENING)).toEqual({ isoDate: '2026-10-01', minutes: 20 * 60 });
    // PST in December: UTC-8.
    expect(pacificNow(new Date('2026-12-15T14:00:00Z'))).toEqual({ isoDate: '2026-12-15', minutes: 6 * 60 });
  });

  it('reads the schedule\'s own time format', () => {
    expect(minutesOf('8:00 AM')).toBe(480);
    expect(minutesOf('12:30 PM')).toBe(750);
    expect(minutesOf('12:15 AM')).toBe(15);
    expect(minutesOf('soon')).toBeUndefined();
  });
});

describe('an appointment request that is not about today', () => {
  it('files to the HVA Hub when it names no operation', () => {
    expect(
      routeAfterHoursTicket({ appointmentIntent: true, text: 'reschedule my eye exam next week', now: MORNING }),
    ).toEqual({ kind: 'scheduling', departmentId: 9 });
  });
  // Codex on #450 (38890aea): a spaced "post op" or "pre op" is an operation,
  // so the surgery-date exception keeps it out of the Hub.
  for (const text of [
    'reschedule my post op appointment',
    'reschedule my pre op appointment',
    'move my post operative visit',
    // Codex on #450 (5302a5bc): a named procedure is an operation too.
    'reschedule my vitrectomy next week',
    'move my blepharoplasty appointment',
  ]) {
    it(`leaves "${text}" to the app`, () => {
      expect(routeAfterHoursTicket({ appointmentIntent: true, text, now: MORNING }).kind).not.toBe('scheduling');
    });
  }
});

describe('the staff note', () => {
  it('says what was routed and why, and never carries the caller\'s words', () => {
    expect(afterHoursRouteNote('post_op_medication')).toMatch(/URGENT/);
    expect(afterHoursRouteNote('post_op_medication')).toMatch(/not a reason to ring/);
    expect(afterHoursRouteNote('same_day')).toMatch(/SAME-DAY/);
    expect(afterHoursRouteNote('optical')).toMatch(/OPTICAL/);
    expect(afterHoursRouteNote('optical')).toMatch(/Optical Support/);
    expect(afterHoursRouteNote('default')).toBeNull();
  });
});

describe('v300: an existing-appointment action goes to the HVA Hub, today too', async () => {
  const { routeAfterHoursTicket: route, existingAppointmentAction, confirmAnsweredFromRecord } = await import('./afterHoursRouting');
  // Tuesday 2026-10-06 07:15 Pacific: inside the same-day window.
  const MORNING_TODAY = new Date('2026-10-06T14:15:00Z');

  it('reads the action from the category, and from the shared cues for the legacy category', () => {
    expect(existingAppointmentAction('cancel_appointment', 'x')).toBe('cancel');
    expect(existingAppointmentAction('confirm_appointment', 'x')).toBe('confirm');
    expect(existingAppointmentAction('reschedule_appointment', 'x')).toBe('reschedule');
    expect(existingAppointmentAction('new_appointment', 'x')).toBeNull();
    expect(existingAppointmentAction('general_question', 'cancel my appointment')).toBeNull();
    expect(existingAppointmentAction('appointment_request', 'needs to reschedule the appointment')).toBe('reschedule');
  });

  for (const action of ['cancel', 'confirm', 'reschedule'] as const) {
    it(`a ${action} about today files to department 9, not the same-day department 8`, () => {
      const r = route({
        text: `Wants to ${action} the appointment this morning`,
        appointmentToday: true,
        appointmentIntent: true,
        existingAppointmentAction: action,
        now: MORNING_TODAY,
      });
      expect(r).toEqual({ kind: 'existing_appointment', departmentId: 9 });
    });
  }

  it('urgent (taxonomy) or a listed urgent symptom keeps today\'s same-day route', () => {
    const base = { text: 'Wants to cancel the appointment this morning', appointmentToday: true, appointmentIntent: true, existingAppointmentAction: 'cancel' as const, now: MORNING_TODAY };
    expect(route({ ...base, urgent: true }).kind).toBe('same_day');
    expect(route({ ...base, urgentListed: true }).kind).toBe('same_day');
  });

  it('a listed urgent symptom on a later-day request never gets the Hub either (Codex P2 round 5 on #564)', () => {
    const later = new Date('2026-10-07T03:00:00Z'); // 20:00 Pacific, after the office day
    const r = route({ text: 'Wants to cancel next week\'s appointment', appointmentIntent: true, existingAppointmentAction: 'cancel', urgentListed: true, now: later });
    expect(r.kind).toBe('default');
  });

  it('a NEW booking with a listed symptom keeps main\'s Hub route (VA-88341 shape; staff kept it there)', () => {
    const later = new Date('2026-10-07T03:00:00Z');
    const r = route({ text: 'Wants a new appointment next week', appointmentIntent: true, existingAppointmentAction: null, urgentListed: true, now: later });
    expect(r.kind).toBe('scheduling');
  });

  it('a named operation keeps the surgery-date exception', () => {
    const r = route({ text: 'Needs to move her cataract surgery this morning', appointmentToday: true, appointmentIntent: true, existingAppointmentAction: 'reschedule', now: MORNING_TODAY });
    expect(r.kind).not.toBe('existing_appointment');
  });

  it('records, post-op medication, optical and billing still win first', () => {
    const base = { text: 'Wants to cancel the appointment this morning', existingAppointmentAction: 'cancel' as const, now: MORNING_TODAY };
    expect(route({ ...base, recordsRequest: true }).kind).toBe('medical_records');
    expect(route({ ...base, postOpMedication: true }).kind).toBe('post_op_medication');
    expect(route({ ...base, opticalRequest: true }).kind).toBe('optical');
    expect(route({ ...base, billingQuestion: true }).kind).toBe('billing');
  });

  it('no action: a running-late call this morning is still same-day', () => {
    expect(route({ text: 'Running late for the appointment this morning', appointmentIntent: true, now: MORNING_TODAY }).kind).toBe('same_day');
  });

  describe('confirmAnsweredFromRecord', () => {
    const apt = { isoDate: '2026-10-06', startTime: '1:10 PM' };
    const ok = { action: 'confirm' as const, recordConfirmed: true, confirmedUpcoming: [apt], timeConflict: false, callbackRequired: false, urgent: false, urgentListed: false, text: 'Confirms her appointment today', callerTime: '1:10 PM', appointmentToday: true, now: MORNING_TODAY };
    it('answers a confirm of today\'s visit the confirmed record holds', () => expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirms her appointment today', now: MORNING_TODAY })).toEqual(apt));
    const later = { isoDate: '2026-10-09', startTime: '9:00 AM' };
    it('"today" picks the one visit today out of several', () => {
      expect(confirmAnsweredFromRecord({ ...ok, confirmedUpcoming: [later, apt], text: 'Confirms her appointment today', now: MORNING_TODAY })).toEqual(apt);
    });
    it('files when the record holds several visits and no day is named (Codex P1 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, confirmedUpcoming: [apt, later], text: 'Confirms her appointment', now: MORNING_TODAY })).toBeNull();
    });
    it('files when the caller names another day, even with one visit on the record', () => {
      expect(confirmAnsweredFromRecord({ ...ok, confirmedUpcoming: [later], text: 'Confirms her appointment on Friday', now: MORNING_TODAY })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, confirmedUpcoming: [apt, later], text: 'Confirms her appointment on Friday', now: MORNING_TODAY })).toBeNull();
    });
    it('files when "today" is said and the only visit is another day', () => {
      expect(confirmAnsweredFromRecord({ ...ok, confirmedUpcoming: [later], text: 'Confirms her appointment today', now: MORNING_TODAY })).toBeNull();
    });
    it('a time stated only in the summary must equal the visit\'s (Codex P1 round 2 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Wants to confirm her 2:30 PM appointment today', now: MORNING_TODAY })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Wants to confirm her 1:10 PM appointment today', now: MORNING_TODAY })).toEqual(apt);
    });
    it('"next <today\'s weekday>" is not today (Codex P1 round 2 on #564)', () => {
      // MORNING_TODAY is a Tuesday.
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment next Tuesday', now: MORNING_TODAY })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment next week', now: MORNING_TODAY })).toBeNull();
    });
    it('a numeric date or no day named files; only "today" is answered (Codex P1 round 3 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment on 12/10/2026', now: MORNING_TODAY })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment today, 10/6', now: MORNING_TODAY })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment', now: MORNING_TODAY })).toBeNull();
    });
    it('a bare hour in the summary must equal the visit\'s (Codex P1 round 3 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment today at 2', now: MORNING_TODAY })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: "Confirm my 3 o'clock today", now: MORNING_TODAY })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment today at 1:10', now: MORNING_TODAY })).toEqual(apt);
    });
    it('needs the model\'s today reading and a stated time (Codex P1 round 4 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, appointmentToday: false })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, callerTime: undefined })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, callerTime: 'today' })).toBeNull();
    });
    it('a part of the day must be the visit\'s (Codex P1 round 4 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment this morning, today' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment this afternoon, today' })).toEqual(apt);
    });
    it('every part of the day said must agree, not only the first (Codex P1 round 5 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm today at 1:10 PM this afternoon, though I was told this morning' })).toBeNull();
    });
    it('a named clock time (noon, midnight) must equal the visit\'s (Codex P1 round 6 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment today at noon' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment today at midnight' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirmar mi cita de hoy al mediodia' })).toBeNull();
    });
    it('another day or a different time the caller said files, whatever the summary says (Codex P1 round 11 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirms her appointment today at 1:10 PM', callerWords: 'I want to confirm my appointment tomorrow at 1:10' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirms her appointment today at 1:10 PM', callerWords: 'confirming today at 3:30 pm' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirms her appointment today at 1:10 PM', callerWords: 'yes I am confirming my appointment today at 1:10' })).not.toBeNull();
    });
    it('a noon, spelled time or numeric date the caller said files, whatever the summary says (Codex P1 round 12 on #564)', () => {
      const base = { ...ok, text: 'Confirms her appointment today at 1:10 PM' };
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'confirming today at noon' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'confirming today at two thirty' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'the one on 12/10' })).toBeNull();
    });
    it('a compact 24-hour time (1430) files; a year does not (Codex P1 round 14 on #564)', () => {
      const base = { ...ok, text: 'Confirms her appointment today at 1:10 PM' };
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'confirming today at 1430' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...base, text: 'Confirms her appointment today at 1:10 PM, October 6, 2026' })).not.toBeNull();
    });
    it('an evening 24-hour time files and every time in the field is checked (Codex P1 round 15 on #564)', () => {
      const base = { ...ok, text: 'Confirms her appointment today at 1:10 PM' };
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'confirming today at 2030' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...base, callerTime: '1:10 PM or 3:30 PM' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...base, callerTime: 'Tuesday, October 6, 2026 at 1:10 PM America/Los_Angeles' })).not.toBeNull();
    });
    it('a part of day or a bare hour the caller said files (Codex P1 round 13 on #564)', () => {
      const base = { ...ok, text: 'Confirms her appointment today at 1:10 PM' };
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'confirming for this morning' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'confirming today at about 3' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...base, callerWords: 'confirming today at 1:10 this afternoon' })).not.toBeNull();
    });
    it('a bare hour with a part of day files (Codex P1 round 10 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: "Wants to confirm today's appointment, which she has down for 2 in the afternoon" })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: "Wants to confirm today's appointment, she has it down as 2 in the afternoon" })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Wants to confirm her appointment today, October 6, at 1:10 PM' })).not.toBeNull();
    });
    it('a time said in words files (Codex P1 round 9 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment today at two thirty' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm my appointment today at half past one' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirmar mi cita de hoy a las dos y media' })).toBeNull();
    });
    it('a zero-padded 24-hour time (01:10) is not the 1:10 PM visit (Codex P1 round 8 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm today at 01:10' })).toBeNull();
      expect(confirmAnsweredFromRecord({ ...ok, callerTime: '01:10' })).toBeNull();
    });
    it('a stated time it cannot read (00:30) files instead of being skipped (Codex P1 round 7 on #564)', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirm today at 00:30' })).toBeNull();
    });
    it('a stated time must equal the visit\'s', () => {
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirms today', callerTime: '1:10 PM', now: MORNING_TODAY })).toEqual(apt);
      expect(confirmAnsweredFromRecord({ ...ok, text: 'Confirms today', callerTime: '2:30 PM', now: MORNING_TODAY })).toBeNull();
    });
    for (const [label, change] of [
      ['not a confirm', { action: 'cancel' as const }],
      ['an unconfirmed record', { recordConfirmed: false }],
      ['no upcoming appointment', { confirmedUpcoming: [] }],
      ['a time conflict', { timeConflict: true }],
      ['a callback asked for', { callbackRequired: true }],
      ['urgent', { urgent: true }],
      ['a listed urgent symptom', { urgentListed: true }],
    ] as const) {
      it(`files on ${label}`, () => expect(confirmAnsweredFromRecord({ ...ok, ...change })).toBeNull());
    }
  });
});
