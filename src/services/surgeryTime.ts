/**
 * A SURGERY'S TIME ON OUR SCHEDULE IS A PLACEHOLDER. NEVER SAY IT.
 *
 * Wayne, 2026-12-17: "times are set by the surgery center, not what's on our
 * schedule. That's just a filler. The actual surgery time is set by the
 * surgery center, and it's done 48 hours prior to the date of surgery." A
 * patient complained that the voice agent read a surgery time out.
 *
 * So the date is the patient's to hear; the clock time is not. Every reader
 * that hands an appointment to a model drops the time of a surgery and gives
 * this note instead. The test is `src/services/surgeryTimeIsNeverRead.test.ts`.
 *
 * What counts as a surgery: the post-op check's own visit types
 * (`SURGERY_EVENTS`) except LASIK, which is done in our own offices at the
 * time on the schedule (Wayne, 2026-12-18; blephs are at the surgery center),
 * any visit type that says surgery, or a booking at a surgery center or
 * hospital (the Hub's `ASC - Prof`).
 */
import { SURGERY_EVENTS } from '../runtime/onCall/postOp';

export const SURGERY_TIME_NOTE =
  'surgery time is set by the surgery center, which calls about 48 hours before the surgery';

/** What the model is told whenever it is shown a surgery. */
export const SURGERY_TIME_INSTRUCTION =
  'An appointment shown with no time and the surgery-center note is date-only: its time on our schedule is a placeholder, so never say ' +
  'or write a time or arrival time for it. If asked, say the surgery center sets the time and calls about 48 hours before the surgery date. ' +
  'Every other appointment, LASIK included, keeps its listed time.';

const AROUND_THE_OPERATION = /\b(?:consult\w*|evaluat\w*|eval|pre[- ]?op\w*|post[- ]?op\w*|clearance|counsel\w*|h\s*&\s*p)\b/i;

/** LASIK is booked in our own offices at a real time. */
const LASIK = /\blasik\b/i;

export function isSurgeryAppointment(a: {
  eventName?: string | null;
  officeLocationType?: string | null;
}): boolean {
  const event = (a.eventName ?? '').trim();
  // Wayne, 2026-12-18: "LASIK is accurate because it's done at our facilities
  // but blephs are done at the surgery center so those don't get times."
  const atSurgeryCenter = /^asc\b/i.test((a.officeLocationType ?? '').trim());
  if (LASIK.test(event)) return atSurgeryCenter;
  if (event && SURGERY_EVENTS.some((e) => e.toLowerCase() === event.toLowerCase())) return true;
  // "Surgery Consultation", "Surgical Evaluation", "Pre-Op Surgery Visit" are
  // clinic visits with real times, not the operation (Codex on #623).
  if (/\bsurg(?:ery|ical)\b/i.test(event) && !AROUND_THE_OPERATION.test(event)) return true;
  return atSurgeryCenter;
}
