/**
 * v296 regression: replay after-hours (/voice/no-ivr) tickets through the
 * after-hours routing decision and print what changes. Ids and counts only.
 *
 *   tsx scripts/replay-afterhours-appointments.ts <corpus.json> [--out result.json]
 *
 * The corpus is built OUTSIDE git from Support Desk ticket rows (it carries
 * the filed request summaries, which are PHI). Each row:
 *   { ticket, createdAt, header, text, hasNextAppt, timeConflict, departmentNow, priority }
 * `header` is the filed "Request Type:" line ("Appointment Request" for the
 * five appointment categories). The model's category is not on the ticket,
 * so for an Appointment Request it is read from the filed summary with the
 * repo's own appointment intent patterns (src/shadow/reasoning.ts: cancel,
 * reschedule, confirm; anything else is the legacy `appointment_request`,
 * read by the shared SCHEDULING cues), on the old and the new code alike. `appointment_today` is read as the words naming
 * today. A "(from next appointment)" office stands in for a confirmed record
 * with an upcoming appointment; the record's appointment time is not on the
 * row, so the record-only same-day arm is not replayed (identical inputs on
 * both sides, so it cannot create a difference). The caller asking for a
 * callback, a second visit on the record, and the stated time are not on the
 * row either, so the no-ticket confirm count is an upper bound.
 *
 * Run it once on main and once on the branch; the module is imported as a
 * namespace so exports the old code lacks are simply absent.
 */
import * as fs from 'fs';
import * as routing from '../src/services/afterHoursRouting';
import { classifyAfterHoursRequest } from '../src/tools/afterHoursTaxonomy';
import { matchUrgentCategories, visionTiming } from '../src/config/urgentSymptomList';
import { mentionsProcedure } from '../src/services/afterHoursEscalationGate';

interface Row {
  ticket: string;
  createdAt: string;
  header: string | null;
  text: string;
  hasNextAppt: boolean;
  timeConflict: boolean;
  departmentNow: number;
  priority: string;
}

const ACTION_BY_REASON: Record<number, 'reschedule' | 'cancel' | 'confirm'> = { 147: 'reschedule', 148: 'cancel', 149: 'confirm' };

/** src/shadow/reasoning.ts's appointment intents, first match wins; confirm widened to any "confirm". */
function appointmentCategory(text: string): string {
  if (/cancel(?!.*resched)/i.test(text)) return 'cancel_appointment';
  if (/reschedul|move (my|the|his|her) appointment|change (my|the|his|her) appointment|different (day|time)/i.test(text)) return 'reschedule_appointment';
  if (/\bconfirm/i.test(text)) return 'confirm_appointment';
  if (/\bnew (patient|appointment)\b/i.test(text)) return 'new_appointment';
  return 'appointment_request';
}

/** The same read as noIvrAgent's `urgentRefusalFiling(text) !== null`. */
function urgentListed(text: string): boolean {
  const gradual = visionTiming(text) === 'gradual';
  return matchUrgentCategories(text, { procedureContext: mentionsProcedure(text) })
    .some((m) => !(gradual && m.categoryId === 'sudden_vision_loss_or_drop'));
}

export interface Decision { ticket: string; outcome: string; departmentId: number | null; reasonId: number | null; urgent: boolean }

export function decide(row: Row): Decision {
  const now = new Date(row.createdAt);
  const isAppointment = row.header === 'Appointment Request';
  const category = isAppointment ? appointmentCategory(row.text) : row.header === null ? 'general_question' : 'other';
  const finalSummary = row.header ? `Request Type: ${row.header}\n${row.text}` : row.text;
  const ah = classifyAfterHoursRequest(finalSummary);
  const urgent = Boolean(ah.classification.urgent) || row.priority === 'urgent' || row.header === 'Urgent/Emergency Transfer';
  const listed = urgentListed(row.text);
  const hint = isAppointment ? routing.schedulingHintFor(category, row.text) : null;
  const action = hint ? ACTION_BY_REASON[hint.requestReasonId] ?? null : null;
  const today = routing.daysNamed(row.text, now).today;
  const route = routing.routeAfterHoursTicket({
    text: row.text,
    appointmentToday: today,
    appointmentIntent: isAppointment,
    urgent: Boolean(ah.classification.urgent),
    now,
    // Ignored by the old code (no such field).
    ...({ existingAppointmentAction: action, urgentListed: listed } as Record<string, unknown>),
  } as Parameters<typeof routing.routeAfterHoursTicket>[0]);
  const answer = (routing as Record<string, unknown>).confirmAnsweredFromRecord as
    | ((i: Record<string, unknown>) => unknown)
    | undefined;
  const answered = route.kind !== ('existing_appointment' as string) ? null : answer?.({
    text: row.text,
    now,
    appointmentToday: today,
    // The filed "Appointment:" time is past the row's 500-character cut, so
    // no time: the answer needs one, and these replay as filed (conservative).
    callerTime: undefined,
    action,
    recordConfirmed: row.hasNextAppt,
    // One upcoming visit: today when the words say today, else a later day.
    confirmedUpcoming: row.hasNextAppt ? [{ isoDate: today ? routing.pacificNow(now).isoDate : '9999-12-31' }] : [],
    timeConflict: row.timeConflict,
    callbackRequired: false,
    urgent: Boolean(ah.classification.urgent),
    urgentListed: listed,
  });
  if (answered) return { ticket: row.ticket, outcome: 'not_filed (confirm read back)', departmentId: null, reasonId: null, urgent: urgent || listed };
  const departmentId = route.kind === 'default' ? null : route.departmentId;
  const reasonId = route.kind === 'scheduling' || route.kind === ('existing_appointment' as string)
    ? routing.schedulingHintFor(category, row.text)?.requestReasonId ?? null
    : null;
  return { ticket: row.ticket, outcome: route.kind, departmentId, reasonId, urgent: urgent || listed };
}

if (process.argv[1] && process.argv[1].endsWith('replay-afterhours-appointments.ts')) {
  const [corpusPath, ...rest] = process.argv.slice(2);
  if (!corpusPath) throw new Error('usage: replay-afterhours-appointments.ts <corpus.json> [--out result.json]');
  const rows = JSON.parse(fs.readFileSync(corpusPath, 'utf8')) as Row[];
  const decisions = rows.map(decide);
  const counts: Record<string, number> = {};
  for (const d of decisions) {
    const k = `${d.outcome} -> ${d.departmentId ?? 'app decides'}`;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  console.log(JSON.stringify({ rows: rows.length, counts }, null, 2));
  const out = rest[rest.indexOf('--out') + 1];
  if (rest.includes('--out') && out) fs.writeFileSync(out, JSON.stringify(decisions));
}
