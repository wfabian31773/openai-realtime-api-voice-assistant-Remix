/**
 * v288: THE REQUEST READER'S VERDICT ON A SWEPT CALL, COUNTABLE IN SQL.
 *
 * The teardown sweep asks the request reader (v201, v241) what the caller
 * asked when the agent drafted nothing. Until v288 the reader's verdict was a
 * console line only, so how often it read "no request", and how often it could
 * not run, could not be counted. One PHI-free `call_events` row per reading
 * (`category = 'tool'`, `message = 'request_sweep_reading'`): the lane, the
 * verdict (never the sentence) and whether the sweep filed.
 *
 * Fired and forgotten, never throws: the sweep has filed or skipped already,
 * and telemetry must not hold teardown or lose a request. The same
 * emit-then-flush-then-release discipline as the ticket-tool summary; a flush
 * that does not land is left for the reaper.
 */
export const SWEEP_READING_EVENT = "request_sweep_reading";

export interface SweepReading {
  /** v290: `answered` is a request the reader says the agent answered on the call. */
  verdict: "request" | "none" | "unavailable" | "answered";
  filed: boolean;
}

export type SweepReadingNote = (call: { callSid: string; slug: string }, reading: SweepReading) => void;

/** The row's data: counts and names only. */
export function sweepReadingEventData(call: { slug: string }, reading: SweepReading): Record<string, unknown> {
  return {
    lane: call.slug,
    verdict: reading.verdict,
    filed: reading.filed,
  };
}

export const logSweepRequestReading: SweepReadingNote = (call, reading) => {
  void (async () => {
    try {
      // Lazy: callEventLog pulls in server/db, which validates DATABASE_URL at load.
      const { emitCallEvent, flushCallEvents, releaseCallEvents } = await import("../services/callEventLog");
      emitCallEvent(call.callSid, "info", "tool", SWEEP_READING_EVENT, sweepReadingEventData(call, reading), {
        callSid: call.callSid,
        agentSlug: call.slug,
      });
      if (await flushCallEvents(call.callSid)) releaseCallEvents(call.callSid);
    } catch {
      // Never into the sweep. The message would say nothing a count needs.
    }
  })();
};
