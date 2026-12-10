import { OCS_HUB_DEPARTMENT_ID } from '../services/spanishSchedulingToOcs';

/**
 * v313 — NAME THE TEAM IT WAS FILED WITH, OR NO TEAM.
 *
 * VA-95120 (2026-12-08): the optical line filed a medical records request and
 * the agent told the caller "the optical team will follow up". The prompt
 * hardcoded the line's own team, and a ticket that stayed on its line came back
 * with no team named, so the line's team was the only name the agent had. The
 * ticket's call summary is written from the call, so it repeated the wrong
 * team, and it is the first thing staff read on the ticket.
 *
 * A redirected ticket's result names the team it went to (`routed_to`). A
 * ticket that stays on its line names no team: where it finally lands is not
 * always this line's queue (a Spanish appointment moves to the OCS Hub at the
 * filing point, and the ticketing app re-reads records-line tickets), so a
 * name here would be a guess. "Our team will follow up" is never wrong.
 */
export const NO_TEAM_FOLLOW_UP = 'our team will follow up';

/** The message for a ticket filed on the line that took the call. */
export function homeFiledMessage(ticketNumber: string | undefined): string {
  return (
    `Filed as ${ticketNumber}. Read the ticket number back to the caller. ` +
    `Do not name a team: say "${NO_TEAM_FOLLOW_UP}".`
  );
}

/**
 * The team the caller is told will follow up: the department the ticket was
 * FILED to, not the one the tool asked for. `createTicketDurable` moves a
 * Spanish caller's appointment ask from the HVA Hub to the OCS Hub after the
 * tool has chosen, so a message built from the tool's own choice told those
 * callers "the HVA Hub will follow up" (Support Desk triage, Dec 10: VA-95897,
 * VA-95946, VA-96056, VA-96067, VA-96085).
 *
 * Only a department this module can name replaces the tool's own name; any
 * other id (or none) keeps it. Null when the filing cannot say where the
 * ticket is (a stored or cached ticket): the tool then names no team.
 */
const FILED_TEAM_NAMES: Record<number, string> = {
  [OCS_HUB_DEPARTMENT_ID]: 'OCS Hub',
};

export function filedTeam(
  res: { filedDepartmentId?: number; filedDepartmentUnknown?: boolean },
  asked: { departmentId: number; departmentName: string },
): { departmentId: number; departmentName: string } | null {
  // A stored payload or a cached ticket: the department is not this request's
  // to claim, so no team is named (the caller hears "our team will follow up").
  if (res.filedDepartmentUnknown) return null;
  const id = res.filedDepartmentId;
  if (id == null || id === asked.departmentId) return asked;
  const name = FILED_TEAM_NAMES[id];
  return name ? { departmentId: id, departmentName: name } : asked;
}
