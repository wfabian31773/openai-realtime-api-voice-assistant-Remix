/**
 * OFFLINE REPLAY HARNESS — PCP-line records requests vs R-008 (v296).
 *
 * Wayne, 2026-12-08: voice fixes are proven on real calls, old code vs new.
 * This drives the REAL PCP agent tools (record_pcp_intake, then
 * handle_patient_medical_records_request or create_pcp_task) for every call in
 * a corpus and records which ticketing door each one leaves through:
 * `createPcpTicket` is PCP Support (dept 18), `createTicket` carries its own
 * departmentId (16 = Medical Records).
 *
 * The corpus is real call data and holds PHI, so it never enters the repo. It
 * is read from PCP_REPLAY_CORPUS (box only) and the output written to
 * PCP_REPLAY_OUT carries ticket numbers and department ids only. Without the
 * env var this file skips, so CI never needs the data. The committed,
 * redacted proof for the three audit calls is pcpRecordsReachMedicalRecordsR008.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../../server/db', () => ({ db: {} }));
const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async () => ({ success: true, ticketNumber: 'PCP-1' })),
  createTicket: vi.fn(async () => ({ success: true, ticketNumber: 'VA-1' })),
}));
vi.mock('../../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

type Row = {
  ticket: string; actualDept: number; purpose: string; org: string | null; role: string | null; desc: string;
};

const CORPUS = process.env.PCP_REPLAY_CORPUS;

function delivery(desc: string): Record<string, string> {
  const m = /deliver(?:ed)?\s+by\s+(fax|e-?mail|mail)/i.exec(desc) ?? /delivery(?: method)?:\s*(?:by\s+)?(fax|e-?mail|mail)/i.exec(desc);
  const method = m ? m[1].toLowerCase().replace('-', '') : 'unspecified';
  if (method === 'fax') return { recordsDeliveryMethod: 'fax', recordsDeliveryDestination: '9095550199' };
  if (method === 'email') return { recordsDeliveryMethod: 'email', recordsDeliveryDestination: 'records@example.com' };
  if (method === 'mail') return { recordsDeliveryMethod: 'mail', recordsDeliveryDestination: '1 Main St, Ontario CA' };
  return { recordsDeliveryMethod: 'unspecified' };
}

/** The notes the agent appends itself are stripped, so they are not doubled. */
function narrativeOf(desc: string): string {
  return desc
    .replace(/\n\s*Deliver by [^\n]*/gi, '')
    .replace(/\n\s*\[Intake incomplete[^\]]*\]/gi, '')
    .trim() || 'Caller request.';
}

describe.skipIf(!CORPUS)('PCP records replay (box-only corpus)', () => {
  it('replays every call through the current code', async () => {
    const { createPcpAgent } = await import('../../agents/pcpAgent');
    const rows: Row[] = JSON.parse(readFileSync(CORPUS!, 'utf8'));
    const out: Array<Record<string, unknown>> = [];
    let n = 0;
    for (const r of rows) {
      ticketing.createPcpTicket.mockClear();
      ticketing.createTicket.mockClear();
      const callId = `CAreplay${++n}`;
      const agent: any = createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
        callId, callerPhone: '+19095550123',
      } as never);
      const tool = (name: string) => agent.tools.find((x: any) => x.name === name);
      const call = async (name: string, args: Record<string, unknown>) => {
        const raw = await tool(name).invoke({}, JSON.stringify(args));
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      };
      const isRecords = r.purpose === 'patient_medical_records_request';
      const intake: Record<string, unknown> = {
        callerName: 'Replay Caller',
        ...(r.org ? { callerOrganization: r.org } : {}),
        ...(r.role ? { callerRole: r.role } : {}),
        callPurpose: r.purpose,
        patientFirstName: 'A', patientLastName: 'B', patientDob: '1950-01-01',
        callbackNumber: '9095550123',
        ...(isRecords ? delivery(r.desc) : {}),
      };
      let err: string | null = null;
      try {
        await call('record_pcp_intake', intake);
        const narrative = narrativeOf(r.desc);
        for (let i = 0; i < 8; i++) {
          const res = isRecords
            ? await call('handle_patient_medical_records_request', {
                narrative, callerName: 'Replay Caller',
                ...(r.org ? { callerOrganization: r.org } : {}),
                callerIsThePatient: false,
                patientFirstName: 'A', patientLastName: 'B', patientDob: '1950-01-01',
                callbackNumber: '9095550123', ...delivery(r.desc),
              })
            : await call('create_pcp_task', { narrative });
          if (res?.success !== false) break;
        }
      } catch (e) {
        err = e instanceof Error ? e.message.slice(0, 80) : 'error';
      }
      const tk = (ticketing.createTicket.mock.calls as any[]).map((c) => c[0]?.departmentId ?? null);
      const pcp = ticketing.createPcpTicket.mock.calls.length;
      const dept = tk.length ? tk[tk.length - 1] : pcp ? 18 : null;
      const last = (ticketing.createTicket.mock.calls as any[]).slice(-1)[0]?.[0];
      out.push({
        ticket: r.ticket, actualDept: r.actualDept, purpose: r.purpose, replayDept: dept, tickets: tk.length + pcp,
        requestorType: last?.requestorType ?? null, capClockApplies: last?.capClockApplies ?? null,
        requestTypeId: last?.requestTypeId ?? null, err,
      });
    }
    writeFileSync(process.env.PCP_REPLAY_OUT ?? '/tmp/pcp-replay-out.json', JSON.stringify(out));
    expect(out.length).toBe(rows.length);
  }, 1_800_000);
});
