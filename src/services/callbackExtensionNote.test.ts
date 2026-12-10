import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const where = vi.hoisted(() => vi.fn(async (_condition: unknown) => []));
vi.mock('../../server/db', () => ({ db: { select: () => ({ from: () => ({ where }) }) } }));
const { callbackExtensionFilings } = await import('./callbackExtensionNote');
const dialect = new PgDialect();

it('loads the base and patient-scoped filing keys for the call', async () => {
  const sid = 'CA0123456789abcdef0123456789abcdef';
  await callbackExtensionFilings(sid);
  const query = dialect.sqlToQuery(where.mock.lastCall![0] as any);
  expect(query.sql).toContain('idempotency_key');
  expect(query.params).toEqual([`call-${sid}`, `call-${sid}-p%`, `call-${sid}-add-%`]);
});

it('can load the saved filing by ticket number when the call SID is absent', async () => {
  await callbackExtensionFilings(undefined, 'VA-TEST');
  const query = dialect.sqlToQuery(where.mock.lastCall![0] as any);
  expect(query.sql).toContain('ticket_number');
  expect(query.params).toEqual(['VA-TEST']);
});

describe('v313 (VA-96098): a records destination given after filing reaches the ticket note', async () => {
  const { syncWithCallbackExtensions } = await import('./callbackExtensionNote');
  const sid = 'CA0123456789abcdef0123456789abcd13';
  const row = (key: string, status: string, transcript?: string) => ({
    idempotencyKey: key, status, ticketNumber: 'VA-SYN-1', refusalStatusCode: null,
    payload: { kind: 'create_ticket_v1', params: { callData: { callSid: sid, transcript } } },
  });
  const run = async (rows: any[]) => {
    const sent: any[] = [];
    const res = await syncWithCallbackExtensions(
      { callSid: sid, transcript: 'AGENT: Hello\nCALLER: Hi' },
      async () => rows,
      async (p: any) => { sent.push(p); return { success: true, ticketNumber: p.ticketNumber }; },
    );
    return { res, sent };
  };
  const line = 'Records send to (given after filing): by email';

  it('v309 dropped it: the sent addition row now adds its line to the ticket the call opened', async () => {
    const { res, sent } = await run([
      row(`call-${sid}`, 'sent', 'AGENT: Hello'),
      row(`call-${sid}-add-0123456789ab`, 'sent', `AGENT: Hello\n${line}`),
    ]);
    expect(res.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].ticketNumber).toBe('VA-SYN-1');
    expect(sent[0].transcript.endsWith(line)).toBe(true);
  });

  it('an addition still queued neither holds the sync back nor adds its line', async () => {
    const { res, sent } = await run([
      row(`call-${sid}`, 'sent', 'AGENT: Hello'),
      row(`call-${sid}-add-0123456789ab`, 'pending', `AGENT: Hello\n${line}`),
    ]);
    expect(res.success).toBe(true);
    expect(sent[0].transcript).not.toContain(line);
  });

  it('other note lines of an addition are not carried', async () => {
    const { sent } = await run([
      row(`call-${sid}`, 'sent', 'AGENT: Hello'),
      row(`call-${sid}-add-0123456789ab`, 'sent', 'Some other staff line'),
    ]);
    expect(sent[0].transcript).not.toContain('Some other staff line');
  });
});
