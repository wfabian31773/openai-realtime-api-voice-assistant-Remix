import type { CreateTicketParams } from '../../server/services/ticketingApiClient';
import type { DurableCreateResult, DurableFilingOptions } from './durableTicketFiling';
import { refileWithoutSurgeon } from './noSurgeonConsult';

/**
 * THE TEARDOWN FILERS' ENTRY (the request sweep and the setup-failure floor).
 *
 * The caller is gone, so a refusal for a routing field has nobody to be put to.
 * Optical (department 1) takes the app's unassigned exit up front, as before.
 * Surgery (department 2) does NOT: Wayne's 2026-12-07 rule is that a Surgery
 * ticket needs a surgeon tie. Surgery is sent to the app as it is, so the app
 * can still derive the surgeon from the verified patient; if the app refuses it
 * for the surgeon, the request is filed once more as an HVA Hub appointment
 * request (type 32) under the same key, which reopens the dead letter the
 * refusal left (`writeToOutbox`).
 *
 * Replayed 2026-12-08: of 8 real calls filed into Surgery with no surgeon, 7 were
 * live filings and 1 (a dropped call) was filed here.
 */
export async function createTeardownTicket(
  params: CreateTicketParams,
  options: DurableFilingOptions = {},
): Promise<DurableCreateResult> {
  // Imported lazily: the outbox behind it pulls in the database, and a test
  // that never files must not need one. Also what lets a test mock the export.
  const { createTicketDurable } = await import('./durableTicketFiling');
  const res = await createTicketDurable(params, options);
  if (params.departmentId !== 2 || res.success) return res;
  const refused = res as { terminal?: boolean; missingField?: string };
  if (!refused.terminal || refused.missingField !== 'surgeon') return res;
  const said = params.callData?.transcript?.split('What the caller said:')[1] ?? params.description;
  console.warn('[TEARDOWN] surgery request refused for want of a surgeon - filing it as an HVA appointment request (Wayne 2026-12-07)');
  return createTicketDurable(refileWithoutSurgeon(params, said), options);
}
