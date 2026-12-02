/**
 * A PCP FILING THAT FAILS IN TRANSIT IS HELD AND REPLAYED (v285).
 *
 * `/api/voice-agent/pcp-ticket` had no outbox. When the ticketing app timed
 * out or answered 500 or 503, `create_pcp_task`, the refused-transfer fallback,
 * the records tool's PCP fallback and the teardown floor each got
 * `{ success: false }` and nothing kept the request. On 2026-12-01 ten PCP
 * calls ended with no ticket of any provenance; eight of them had a filing
 * POST to this endpoint fail that way, and none was ever retried.
 *
 * POST FIRST, THEN PERSIST ON A TRANSIENT FAILURE. `createTicketDurable`
 * persists before it posts; this does not, on purpose. A PCP call files and
 * re-files (the enrichment re-files of v37) many times, every one a live tool
 * call with a caller waiting, and the loss measured on 2026-12-01 was the
 * transient failure, not a process dying mid-POST. What that leaves uncovered:
 * a process that dies between sending and hearing back loses the request, as
 * it did before this change.
 *
 * WHAT IS HELD: a failure with no HTTP status (a timeout, a network failure),
 * a 5xx, or a 429. Never a local refusal (`invalid_payload:`,
 * `disposition_not_allowed:`), which sent nothing, and never a 400 or 422,
 * which is the app reading the payload and saying no.
 *
 * ORDER. Once a call has a filing held, every later PCP filing on that call is
 * held behind it and not posted live, and the worker sends a call's held rows
 * oldest first. The app's enrichment replaces fields, so a later payload for
 * the same patient must land after the first.
 */
import { createHash } from 'node:crypto';
import { isTwilioCallSid } from '../tools/callSid';
import {
  preparePcpTicket,
  submitPcpWithdrawal,
  type PcpTicketClient,
  type PcpTicketPayload,
  type PcpTicketResponse,
  type PcpWithdrawReason,
  type PcpWithdrawResponse,
} from './pcpTicketing';

export type DurablePcpResult = PcpTicketResponse & { filed_pending?: true; outboxId?: string };

/** What the agent is told when the request is held: taken, followed up, no number. */
export function heldFilingMessage(team = 'our team'): string {
  return (
    `Their request has been recorded and ${team} will follow up. Say that. There is no ` +
    'ticket number yet — do not read one back, do not invent one, and do not ask them to call back. ' +
    'Do not promise a date.'
  );
}

/** A failure the app may answer differently next time. */
export function isTransientPcpFailure(response: PcpTicketResponse): boolean {
  if (response.success) return false;
  const code = response.statusCode;
  return code === undefined || code >= 500 || code === 429;
}

/** Calls this process has held a PCP filing for. Bounded; oldest dropped first. */
const HELD_CALLS_CAP = 500;
const heldCalls = new Set<string>();

function noteHeld(callSid: string): void {
  heldCalls.delete(callSid);
  heldCalls.add(callSid);
  while (heldCalls.size > HELD_CALLS_CAP) {
    const oldest = heldCalls.values().next().value as string;
    heldCalls.delete(oldest);
  }
}

/** For tests. */
export function forgetHeldPcpCalls(): void {
  heldCalls.clear();
}

export function pcpFilingHeldOn(callSid: string): boolean {
  return heldCalls.has(callSid);
}

function keyFor(payload: PcpTicketPayload): string {
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
  return `pcp-${payload.callSid}-${digest}`;
}

async function hold(payload: PcpTicketPayload, why: string): Promise<DurablePcpResult | undefined> {
  const { TicketOutboxService, PCP_TICKET_PAYLOAD_KIND } = await import('../services/ticketOutboxService');
  const written = await TicketOutboxService.writeToOutbox(
    { kind: PCP_TICKET_PAYLOAD_KIND, payload },
    payload.callSid,
    undefined,
    { idempotencyKey: keyFor(payload) },
  );
  noteHeld(payload.callSid);
  if (written.alreadyExists && written.status === 'sent' && written.ticketNumber) {
    // The same payload was held earlier on this call and has since landed.
    return { success: true, ticketNumber: written.ticketNumber, cached: true };
  }
  console.warn(
    `[PCP-TICKET] filing held in the outbox (${why}) — ${written.outboxId}` +
      `${written.alreadyExists ? ' (already held)' : ''}; the worker will send it (${payload.callSid})`,
  );
  return { success: true, filed_pending: true, outboxId: written.outboxId };
}

/**
 * `submitPcpTicket`, with a transient failure held in the outbox and reported
 * as `{ success: true, filed_pending: true }` with no ticket number.
 */
export async function submitPcpTicketDurable(
  payload: PcpTicketPayload,
  client?: PcpTicketClient,
): Promise<DurablePcpResult> {
  const prepared = preparePcpTicket(payload);
  if (!prepared.ok) return prepared.response;
  const ready = prepared.payload;
  const durable = isTwilioCallSid(ready.callSid);

  if (durable && heldCalls.has(ready.callSid)) {
    try {
      const { TicketOutboxService } = await import('../services/ticketOutboxService');
      if ((await TicketOutboxService.unsentPcpRowsFor(ready.callSid)).length > 0) {
        const held = await hold(ready, 'an earlier filing on this call is still held');
        if (held) return held;
      }
    } catch (e) {
      // Cannot tell whether an earlier filing is still held: post it live.
      console.warn(`[PCP-TICKET] could not read the held filings for ${ready.callSid} — posting live`);
    }
  }

  const effectiveClient = client ?? (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
  const response = await effectiveClient.createPcpTicket(ready);
  if (response.success || !durable || !isTransientPcpFailure(response)) return response;

  try {
    const held = await hold(ready, response.statusCode ? `HTTP ${response.statusCode}` : 'no response');
    if (held) return held;
  } catch (e) {
    console.error(`[PCP-TICKET] could not hold the failed filing for ${ready.callSid} — it is lost`);
  }
  return response;
}

/**
 * `submitPcpWithdrawal`, after marking any filing this process holds for the
 * call so the worker asks again once that filing lands. The ask made now
 * reaches an app with nothing to withdraw for a filing still held.
 */
export async function submitPcpWithdrawalMarkingHeld(
  callSid: string,
  reason: PcpWithdrawReason,
  client?: { withdrawPcpTickets(params: { callSid: string; reason: PcpWithdrawReason }): Promise<PcpWithdrawResponse> },
): Promise<PcpWithdrawResponse> {
  if (heldCalls.has(callSid)) {
    try {
      const { TicketOutboxService } = await import('../services/ticketOutboxService');
      const marked = await TicketOutboxService.markPcpWithdrawAfterSend(callSid, reason);
      if (marked > 0) {
        console.info(`[PCP-TICKET] ${reason}: ${marked} held filing(s) will be withdrawn once they land (${callSid})`);
      }
    } catch (e) {
      console.warn(`[PCP-TICKET] ${reason}: could not mark the held filings for ${callSid}`);
    }
  }
  return submitPcpWithdrawal(callSid, reason, client);
}
