/**
 * EVERY PCP-LINE RECORDS REQUEST REACHES MEDICAL RECORDS — routing table
 * R-008 (ticketing-app #478): "records go to Medical Records whoever calls".
 *
 * Support Desk audit, 2026-12-08: records requests on /voice/pcp were split.
 * Over 2026-11-08..12-08, 142 PCP-line records requests reached Medical
 * Records (dept 16) and 130 stayed in PCP Support (dept 18), e.g. PCP-95198
 * and PCP-95222.
 *
 * WHY THEY STAYED. The agent had already classified the call
 * `patient_medical_records_request`, but `fileToMedicalRecords` re-decided it
 * and declined on two grounds, falling back to a plain PCP ticket:
 *   - 100 of the 126 replayed: the professional route could not name the
 *     requester type (no facility enum, and neither the role nor the
 *     organisation held a cue word: "Community Health Center", "My Place
 *     Health"), so it declined rather than guess;
 *   - 26: the narrative held none of the narrow records cue words
 *     ("ophthalmology notes", "medical notes"), so the intent or reason
 *     check returned null.
 *
 * THE FIX keeps both checks for every OTHER purpose (a referral question that
 * names a primary care office must not become a records case), and for a call
 * already classified as a records request:
 *   - an unclassifiable professional requester is filed off the clock as
 *     `provider` when the organisation reads as a care organisation, else
 *     `other` (third_party_other) — never `patient`, so no stranger's request
 *     starts a patient's statutory clock;
 *   - a narrative with no cue files under Medical Records' own catch-all
 *     reason instead of falling back to PCP Support.
 *
 * Fixtures are redacted copies of the real calls (src/pcp/fixtures). No new
 * pcp-ticket field: the records filing uses the existing file_records_ticket
 * path and ids (dept 16, types 58/77).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../server/db', () => ({ db: {} }));

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async () => ({ success: true, ticketNumber: 'PCP-58400' })),
  createTicket: vi.fn(async () => ({ success: true, ticketNumber: 'VA-58500' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');

type Fixture = {
  ticket: string; liveDepartment: number; callerOrganization: string; callerRole?: string;
  narrative: string; delivery: 'fax';
};
const FIXTURES: Fixture[] = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'r008RecordsReplay.redacted.json'), 'utf8'),
).calls;
const fixture = (t: string) => FIXTURES.find((f) => f.ticket === t)!;

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

let n = 0;
function freshCall() {
  const callId = `CAr008rec${++n}`;
  return createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
    callId,
    callerPhone: '+19095550123',
  } as never);
}

const PATIENT = { patientFirstName: 'A', patientLastName: 'B', patientDob: '1950-01-01', callbackNumber: '9095550123' };
const DELIVERY = { recordsDeliveryMethod: 'fax' as const, recordsDeliveryDestination: '9095550199' };

/** The call as it happened: intake, then the records tool, answering what it asks. */
async function replay(f: Fixture, opts: { withDelivery?: boolean } = {}) {
  const agent = freshCall();
  const withDelivery = opts.withDelivery ?? true;
  await call(agent, 'record_pcp_intake', {
    callerName: 'Caller',
    callerOrganization: f.callerOrganization,
    ...(f.callerRole ? { callerRole: f.callerRole } : {}),
    callPurpose: 'patient_medical_records_request',
    ...PATIENT,
  });
  const args = {
    narrative: f.narrative,
    callerName: 'Caller',
    callerOrganization: f.callerOrganization,
    callerIsThePatient: false,
    ...PATIENT,
    ...(withDelivery ? DELIVERY : {}),
  };
  const asks: string[] = [];
  let res: any;
  for (let i = 0; i < 6; i++) {
    res = await call(agent, 'handle_patient_medical_records_request', args);
    if (res?.success !== false) break;
    asks.push(String(res.error ?? ''));
    // The caller answers the question that was asked, once.
    if (/recordsDeliveryMethod/.test(asks[asks.length - 1])) Object.assign(args, { recordsDeliveryMethod: 'fax' });
    if (/recordsDeliveryDestination/.test(asks[asks.length - 1])) Object.assign(args, { recordsDeliveryDestination: '9095550199' });
  }
  return { res, asks };
}

const recordsPayload = () => (ticketing.createTicket.mock.calls as any[])[0]?.[0];

beforeEach(() => {
  ticketing.createPcpTicket.mockClear();
  ticketing.createTicket.mockClear();
});

describe('R-008: the audit calls replayed (live: PCP Support, dept 18)', () => {
  for (const t of ['PCP-95198', 'PCP-95222', 'PCP-94489']) {
    it(`${t} now files to Medical Records (dept 16), not PCP Support`, async () => {
      const f = fixture(t);
      expect(f.liveDepartment).toBe(18);
      const { res } = await replay(f);
      expect(res.success, JSON.stringify(res)).toBe(true);
      expect(res.routed_to).toBe('Medical Records');
      expect(recordsPayload()?.departmentId).toBe(16);
      expect(ticketing.createPcpTicket, 'and not also in PCP Support').not.toHaveBeenCalled();
      expect(String(res.message), 'the route is read back, as the PCP door did').toMatch(/send them by fax to 9095550199/i);
    });
  }

  it('files a clinic it cannot name exactly OFF the patient clock', async () => {
    await replay(fixture('PCP-95198'));
    const p = recordsPayload();
    expect(['provider', 'other']).toContain(p.requestorType);
    expect(p.capClockApplies, 'a health center is not the patient').toBe(false);
  });

  it('reads a care organisation as a provider, on the treatment pathway', async () => {
    await replay(fixture('PCP-95222'));
    const p = recordsPayload();
    expect(p.requestorType).toBe('provider');
    expect(p.requestPathway).toBe('third_party_treatment');
  });

  it('files a records request with no cue word under the records catch-all, in dept 16', async () => {
    await replay(fixture('PCP-94489'));
    const p = recordsPayload();
    expect(p.departmentId).toBe(16);
    expect([58, 77]).toContain(p.requestTypeId);
  });

  it("asks where the records go ONCE per call (Wayne's rule) and then files to dept 16", async () => {
    const { res, asks } = await replay(fixture('PCP-95198'), { withDelivery: false });
    expect(res.success, JSON.stringify(res)).toBe(true);
    expect(asks.filter((a) => /recordsDeliveryMethod/.test(a)).length).toBe(1);
    expect(asks.filter((a) => /recordsDeliveryDestination/.test(a)).length).toBeLessThanOrEqual(1);
    expect(recordsPayload()?.departmentId).toBe(16);
    expect(recordsPayload()?.deliveryMethodRequested ?? 'fax').toBe('fax');
  });
});

describe('R-008 does not reach past records requests', () => {
  it('a non-records professional call with an unnameable caller still files to PCP Support', async () => {
    const agent = freshCall();
    await call(agent, 'record_pcp_intake', {
      callerName: 'Caller', callerOrganization: 'My Place Health', callPurpose: 'service_inquiry', ...PATIENT,
    });
    const filed = await call(agent, 'create_pcp_task', { narrative: 'Asking what hours the office is open.' });
    expect(filed.success, JSON.stringify(filed)).toBe(true);
    expect(ticketing.createTicket).not.toHaveBeenCalled();
    expect(ticketing.createPcpTicket).toHaveBeenCalled();
  });

  it('a referral question naming a primary care office is still not a records case', async () => {
    const agent = freshCall();
    await call(agent, 'record_pcp_intake', {
      callerName: 'Caller', callerOrganization: 'My Place Health', callPurpose: 'outside_referral_status', ...PATIENT,
    });
    await call(agent, 'create_pcp_task', { narrative: 'The primary care office is checking the status of an outside referral.' });
    expect(ticketing.createTicket).not.toHaveBeenCalled();
  });

  it('a pharmaceutical representative asking for a chart still goes to PCP Support', async () => {
    const agent = freshCall();
    await call(agent, 'record_pcp_intake', {
      callerName: 'Caller', callerOrganization: 'Acme Pharma', callerFacilityType: 'pharmaceutical_representative',
      callPurpose: 'patient_medical_records_request', ...PATIENT, ...DELIVERY,
    });
    await call(agent, 'handle_patient_medical_records_request', {
      narrative: 'Requesting a copy of the medical records for a patient.', callerOrganization: 'Acme Pharma',
      callerIsThePatient: false, ...PATIENT, ...DELIVERY,
    });
    expect(ticketing.createTicket).not.toHaveBeenCalled();
    expect(ticketing.createPcpTicket).toHaveBeenCalled();
  });
});
