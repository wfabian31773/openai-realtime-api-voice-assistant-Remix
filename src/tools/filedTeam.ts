import { OCS_HUB_DEPARTMENT_ID } from '../services/spanishSchedulingToOcs';

/**
 * The team the caller is told will follow up: the department the ticket was
 * FILED to, not the one the tool asked for. `createTicketDurable` moves a
 * Spanish caller's appointment ask from the HVA Hub to the OCS Hub after the
 * tool has chosen, so a message built from the tool's own choice told those
 * callers "the HVA Hub will follow up" (Support Desk triage, Dec 10: VA-95897,
 * VA-95946, VA-96056, VA-96067, VA-96085).
 *
 * Only a department this module can name replaces the tool's own name; any
 * other id (or none) keeps it.
 */
const FILED_TEAM_NAMES: Record<number, string> = {
  [OCS_HUB_DEPARTMENT_ID]: 'OCS Hub',
};

export function filedTeam(
  res: { filedDepartmentId?: number },
  asked: { departmentId: number; departmentName: string },
): { departmentId: number; departmentName: string } {
  const id = res.filedDepartmentId;
  if (id == null || id === asked.departmentId) return asked;
  const name = FILED_TEAM_NAMES[id];
  return name ? { departmentId: id, departmentName: name } : asked;
}
