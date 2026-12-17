/**
 * A cancelled ticket writeback must not UPDATE the call log, even from a DB
 * retry that was already waiting when the filing attempt was aborted.
 */
import { describe, it, expect, vi } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

const returning = vi.fn();
vi.mock('./db', () => ({
  db: { update: () => ({ set: () => ({ where: () => ({ returning: (...a: unknown[]) => returning(...a) }) }) }) },
}));
vi.mock('./services/systemAlertService', () => ({
  systemAlertService: { recordDatabaseSuccess: () => {}, recordDatabaseFailure: async () => {} },
}));

const { storage } = await import('./storage');

describe('updateCallLog with a caller signal', () => {
  it('a retry after the cancel makes no UPDATE', async () => {
    const abort = new AbortController();
    returning.mockImplementationOnce(async () => {
      setTimeout(() => abort.abort(), 0);
      throw new Error('socket hang up');
    });
    returning.mockImplementation(async () => [{ id: 'log-1' }]);
    await expect(storage.updateCallLog('log-1', { ticketNumber: 'VA-1' }, { signal: abort.signal })).rejects.toThrow();
    expect(returning).toHaveBeenCalledTimes(1);
  });

  it('without a signal it still retries as before', async () => {
    returning.mockReset();
    returning.mockImplementationOnce(async () => { throw new Error('socket hang up'); });
    returning.mockImplementation(async () => [{ id: 'log-2' }]);
    await expect(storage.updateCallLog('log-2', { ticketNumber: 'VA-2' })).resolves.toEqual({ id: 'log-2' });
    expect(returning).toHaveBeenCalledTimes(2);
  });
});
