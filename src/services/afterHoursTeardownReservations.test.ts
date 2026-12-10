import { describe, expect, it, vi } from 'vitest';

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: {} }));
vi.mock('./syncAgentService', () => ({ SyncAgentService: {} }));
vi.mock('./scheduleLookupService', () => ({ scheduleLookupService: {} }));

const { afterHoursFilingIsPending, registerAfterHoursFloor, reserveAfterHoursTicketFiling } = await import('./afterHoursTeardownFloor');

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe('overlapping reservations (two live writes in flight)', () => {
  it('stay pending until the LAST one to finish has, whichever order they finish in', async () => {
    registerAfterHoursFloor({ callId: 'res-1', callSid: 'CAres1', callerPhone: '+12025550100', dialedNumber: '+12025550199' }, 'no-ivr');
    const first = reserveAfterHoursTicketFiling('res-1');
    const second = reserveAfterHoursTicketFiling('res-1');
    expect(afterHoursFilingIsPending('res-1')).toBe(true);
    second(false); // the newest finishes first
    await flush();
    expect(afterHoursFilingIsPending('res-1')).toBe(true); // the earlier write still runs
    first(false);
    await flush();
    expect(afterHoursFilingIsPending('res-1')).toBe(false);
  });
  it('a single reservation settles cleanly', async () => {
    registerAfterHoursFloor({ callId: 'res-2', callSid: 'CAres2', callerPhone: '+12025550100', dialedNumber: '+12025550199' }, 'no-ivr');
    const only = reserveAfterHoursTicketFiling('res-2');
    expect(afterHoursFilingIsPending('res-2')).toBe(true);
    only(false);
    await flush();
    expect(afterHoursFilingIsPending('res-2')).toBe(false);
  });
});
