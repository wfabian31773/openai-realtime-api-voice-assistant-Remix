/**
 * Teardown waits for the Azul sweep up to a deadline. A sweep that finishes
 * first is flushed once, by the teardown chain that awaited it. Only a sweep
 * that outlives the deadline (retries) gets this extra flush when it does
 * finish, so its ticket outcomes still reach the stored timeline.
 */
export function raceSweepWithDeadline(sweep: Promise<unknown>, flushLate: () => Promise<unknown>, deadlineMs: number): Promise<void> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, deadlineMs);
  });
  void sweep
    .finally(() => clearTimeout(timer))
    .then(() => (timedOut ? flushLate() : undefined))
    .catch(() => {});
  return Promise.race([sweep.then(() => undefined), deadline]);
}
