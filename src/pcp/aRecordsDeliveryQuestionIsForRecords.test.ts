/**
 * v286 — THE RECORDS DELIVERY QUESTION IS FOR A RECORDS REQUEST, AND IT IS
 * ASKED ONCE.
 *
 * `create_pcp_task`'s professional path asked "How would you like to receive
 * the records — by fax, by email, or by mail?" whenever the model's narrative
 * contained the word "records" (`mentionsRecordsIntent`). The model writes that
 * word into ordinary notes ("no appointment records were found", "Medical
 * Records Department", "records fax", even "not a records request"), so the
 * question reached callers who had not asked for records, and it was bounded
 * only by the call's shared strike budget, three.
 *
 * THE CORPUS, 2026-11-18 01:00 to 2026-12-02 01:00 UTC: 16 PCP calls, 26
 * `missing_required_field:recordsDeliveryMethod` refusals, up to 3 on one
 * call. 2 were real records requests; 14 were not, and 4 of those hung up with
 * no ticket of any provenance.
 *
 * The SIDs are the real calls. The narratives are synthetic stand-ins in the
 * shapes the model wrote that fortnight (the 14 non-records shapes and the 2
 * records shapes); nothing a caller said is in this file.
 *
 * NOT COVERED: the professional Medical Records route still reads the word
 * "records" (`mentionsRecordsIntent` in `fileToMedicalRecords`), so the
 * preOp and notRecords shapes are still filed in Medical Records. They are no
 * longer asked the delivery question; the route itself is unchanged here.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

// Not the lunch hour: transfers are off 12:00-12:59 Pacific.
const NOT_LUNCH = new Date('2026-11-25T17:00:00Z');
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOT_LUNCH);
});
afterAll(() => {
  vi.useRealTimers();
});

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});

const ticketing = vi.hoisted(() => ({
  createPcpTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'PCP-91000' })),
  createTicket: vi.fn(async (): Promise<any> => ({ success: true, ticketNumber: 'VA-91100' })),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: ticketing,
  lookupWasUnavailable: () => false,
}));

const { createPcpAgent } = await import('../agents/pcpAgent');
const { pcpDirector } = await import('./director');
const { asksForRecords, DELIVERY_ASK_BATCH_MS } = await import('./recordsDelivery');

async function call(agent: any, name: string, args: Record<string, unknown> = {}) {
  const t = agent.tools.find((x: any) => x.name === name);
  expect(t, `${name} is not on the agent`).toBeTruthy();
  const raw = await t.invoke({}, JSON.stringify(args));
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

const OFFICE = {
  callerName: 'Test Coordinator',
  callerOrganization: 'Example Family Practice',
  callerFacilityType: 'pcp_office' as const,
  callbackNumber: '5005550006',
};
const PATIENT = { patientFirstName: 'Test', patientLastName: 'Patient', patientDob: '1950-02-03' };

/** The 14 shapes that were NOT records requests. */
const NOT_RECORDS = {
  noneFound:
    'Case manager from Example Community Health called to schedule an appointment for the patient. No existing appointment records were found in an authoritative source.',
  recordSilent:
    'Coordinator asked whether the patient was seen at a recent appointment. Lookup shows a past appointment; the record does not indicate attendance. Requesting the team confirm it.',
  duplicates:
    "Coordinator from Dr. Example's office called to schedule an appointment for the patient. No existing appointment records were available to review for duplicates.",
  keptNone:
    'Coordinator asked whether the patient kept a recent appointment. Lookup returned no past appointments; no booking for that date appears in the record.',
  surgery:
    'Coordinator from Example Community Health Center is requesting surgery scheduling for the patient. No appointment records were found in an authoritative source.',
  eyesChecked:
    'Coordinator asked whether the patient had her eyes checked here. The patient is in the system but no past or upcoming appointments appear in the records.',
  faxOffice:
    'Coordinator from Example Family Clinic called requesting the fax number for an Example Valley office. No Example Valley location appears in available records.',
  approved:
    'Coordinator from Example Clinic called to schedule an appointment for the patient. No existing appointment records were found in an approved source.',
  retrieved:
    'Coordinator called to schedule an appointment for the patient. No existing appointment records could be retrieved from an authoritative source.',
  retinaFax:
    'Caller is a retina specialist asking for a fax number. Unclear which fax number they need (office fax, records fax, or another).',
  verify:
    'Coordinator requested verification of the last time the patient was seen. Lookup did not find a matching patient record under that name and date of birth.',
  review:
    'Social worker from Example Post Acute called to schedule an appointment for the patient. No existing appointment records were available to review.',
  preOp:
    'Coordinator from the Example Community Health Center Medical Records Department called regarding pre-op clearance for the patient.',
  notRecords:
    'Coordinator called to schedule an appointment for the patient. No existing appointment records were available to review. Caller clarified this is an appointment request, not a records request.',
} as const;

/** The 2 shapes that were real records requests. */
const RECORDS = {
  obtaining:
    'Coordinator from Example Medical Group wants to check whether the patient has an appointment scheduled and is inquiring about obtaining medical records.',
  requesting: 'Coordinator from Example Health is requesting medical records for the patient.',
} as const;

type Shape = keyof typeof NOT_RECORDS;
/** [call SID, shape, purpose, lost with no ticket]. */
const NOT_RECORDS_CORPUS: Array<[string, Shape, string, boolean]> = [
  ['CAb550e5240f202ebb0c6a948b6b344c76', 'noneFound', 'schedule_appointment', true],
  ['CAf6cb80d70aef6b4f77402b451941e256', 'duplicates', 'schedule_appointment', true],
  ['CA06002d58cb86ff29b45e10701f5ee1b8', 'faxOffice', 'provider_information', true],
  ['CA459864999a76fce4023eb2e3bbca4141', 'retinaFax', 'provider_information', true],
  ['CA07f57a46a33020e19b4bdd5105c5290b', 'recordSilent', 'check_patient_kept_appointment', false],
  ['CA41ae00aa9c2fd051e9704c7b651d9027', 'keptNone', 'check_patient_kept_appointment', false],
  ['CAd3a79d733d98509a9a92fcead04552f4', 'surgery', 'schedule_appointment', false],
  ['CA86fa225256fbb1017ff19801a9aea940', 'eyesChecked', 'check_patient_kept_appointment', false],
  ['CAc22ba4db87c21c07e3d57db6d93667ec', 'approved', 'schedule_appointment', false],
  ['CAfd3da038a039ecc83add483e5a27fc22', 'retrieved', 'schedule_appointment', false],
  ['CA9d9eede08da4cca909828f99aeb56cb2', 'verify', 'check_patient_kept_appointment', false],
  ['CA56d7b506e5f4b06dd9e8f9c767ad70b1', 'review', 'schedule_appointment', false],
  ['CA8299b2cfb5af145eb3eb1b96695294ee', 'preOp', 'service_inquiry', false],
  ['CA80686cb479efb96fb9b8658cf327d06f', 'notRecords', 'schedule_appointment', false],
];
const RECORDS_CORPUS: Array<[string, keyof typeof RECORDS, string]> = [
  ['CA1903e321bdaad6d15e5f144a33e85be0', 'obtaining', 'check_patient_scheduled'],
  ['CA65b281845421eb778b363a3ae91c210f', 'requesting', 'check_patient_kept_appointment'],
];

beforeEach(() => {
  vi.setSystemTime(NOT_LUNCH);
  ticketing.createPcpTicket.mockClear();
  ticketing.createTicket.mockClear();
});

let n = 0;
function agentFor(sid: string) {
  const callId = `${sid}-${++n}`;
  const agent = createPcpAgent(async () => ({ ok: false, status: 'NO_ANSWER' as const }) as never, {
    callId,
    callSid: sid,
    callerPhone: '+15005550006',
  } as never);
  return { agent, callId };
}

const isDeliveryRefusal = (r: any) => JSON.stringify(r).includes('recordsDeliveryMethod');
const sentNarratives = () =>
  [...ticketing.createPcpTicket.mock.calls, ...ticketing.createTicket.mock.calls]
    .map((c: any[]) => JSON.stringify(c[0]))
    .join('\n');

describe('the corpus is the fortnight', () => {
  it('16 calls: 14 not records, 4 of them lost, and 2 records requests', () => {
    expect(NOT_RECORDS_CORPUS).toHaveLength(14);
    expect(NOT_RECORDS_CORPUS.filter((c) => c[3])).toHaveLength(4);
    expect(RECORDS_CORPUS).toHaveLength(2);
    expect(new Set([...NOT_RECORDS_CORPUS, ...RECORDS_CORPUS].map((c) => c[0])).size).toBe(16);
  });
});

describe('a call that is not a records request is never asked how to receive records', () => {
  it.each(NOT_RECORDS_CORPUS)('%s (%s) files on its first attempt', async (sid, shape, purpose) => {
    const { agent, callId } = agentFor(sid);
    await call(agent, 'record_pcp_intake', { ...OFFICE, callPurpose: purpose, ...PATIENT });
    const filed = await call(agent, 'create_pcp_task', {
      narrative: NOT_RECORDS[shape],
      callerStatedARequest: true,
    });
    expect(isDeliveryRefusal(filed), `asked the delivery question: ${JSON.stringify(filed)}`).toBe(false);
    expect(filed.success, `must file: ${JSON.stringify(filed)}`).toBe(true);
    expect(sentNarratives(), 'no delivery gap written on a request that is not for records').not.toMatch(
      /Delivery method NOT captured/,
    );
    pcpDirector.clear(callId);
  });

  it.each(Object.entries(NOT_RECORDS))('the reader does not read %s as a records request', (_k, text) => {
    expect(asksForRecords(text)).toBe(false);
  });
});

describe('a records request is asked the delivery method once, then files with the gap', () => {
  it.each(Object.entries(RECORDS))('the reader reads %s as a records request', (_k, text) => {
    expect(asksForRecords(text)).toBe(true);
  });

  it.each(RECORDS_CORPUS)('%s (%s)', async (sid, shape, purpose) => {
    const { agent, callId } = agentFor(sid);
    await call(agent, 'record_pcp_intake', { ...OFFICE, callPurpose: purpose, ...PATIENT });
    const args = { narrative: RECORDS[shape], callerStatedARequest: true };

    const first = await call(agent, 'create_pcp_task', args);
    expect(isDeliveryRefusal(first), `the first attempt asks: ${JSON.stringify(first)}`).toBe(true);
    expect(JSON.stringify(first)).toMatch(/fax/i);

    // The model's own batch, inside the window: the same question, nothing spent.
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + DELIVERY_ASK_BATCH_MS - 500));
    const sibling = await call(agent, 'create_pcp_task', args);
    expect(isDeliveryRefusal(sibling), 'a sibling inside 2 s gets the same question').toBe(true);

    // The caller did not answer: the next attempt files, and is never refused again.
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 10_000));
    const filed = await call(agent, 'create_pcp_task', args);
    expect(isDeliveryRefusal(filed), `asked a second time: ${JSON.stringify(filed)}`).toBe(false);
    expect(filed.success, `must file: ${JSON.stringify(filed)}`).toBe(true);
    expect(sentNarratives()).toMatch(/Delivery method NOT captured|Delivery: NOT CAPTURED|NOT CAPTURED/);
    pcpDirector.clear(callId);
  });

  it('a sibling inside 2 s does not restart the window: the next turn after it still files', async () => {
    const [sid, shape, purpose] = RECORDS_CORPUS[1];
    const { agent, callId } = agentFor(sid);
    await call(agent, 'record_pcp_intake', { ...OFFICE, callPurpose: purpose, ...PATIENT });
    const args = { narrative: RECORDS[shape], callerStatedARequest: true };
    expect(isDeliveryRefusal(await call(agent, 'create_pcp_task', args))).toBe(true);
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 1_500));
    expect(isDeliveryRefusal(await call(agent, 'create_pcp_task', args))).toBe(true);
    // 2.5 s after the ask, 1 s after the sibling: the ask is spent.
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 2_500));
    const filed = await call(agent, 'create_pcp_task', args);
    expect(isDeliveryRefusal(filed), `a sibling restarted the window: ${JSON.stringify(filed)}`).toBe(false);
    expect(filed.success).toBe(true);
    pcpDirector.clear(callId);
  });

  it('once the method is answered, the destination is still asked once', async () => {
    const [sid, shape, purpose] = RECORDS_CORPUS[0];
    const { agent, callId } = agentFor(sid);
    await call(agent, 'record_pcp_intake', { ...OFFICE, callPurpose: purpose, ...PATIENT });
    const args = { narrative: RECORDS[shape], callerStatedARequest: true };
    const first = await call(agent, 'create_pcp_task', args);
    expect(JSON.stringify(first)).toContain('recordsDeliveryMethod');
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 10_000));
    await call(agent, 'record_pcp_intake', { recordsDeliveryMethod: 'fax' });
    const second = await call(agent, 'create_pcp_task', args);
    expect(JSON.stringify(second), `the destination was not asked: ${JSON.stringify(second)}`).toContain(
      'recordsDeliveryDestination',
    );
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 20_000));
    const filed = await call(agent, 'create_pcp_task', args);
    expect(JSON.stringify(filed)).not.toContain('recordsDeliveryDestination');
    expect(filed.success).toBe(true);
    pcpDirector.clear(callId);
  });

  it('a delivery method the caller gave is not asked again and reaches the ticket', async () => {
    const [sid, shape, purpose] = RECORDS_CORPUS[0];
    const { agent, callId } = agentFor(sid);
    await call(agent, 'record_pcp_intake', {
      ...OFFICE,
      callPurpose: purpose,
      ...PATIENT,
      recordsDeliveryMethod: 'fax',
      recordsDeliveryDestination: '5005550199',
    });
    const filed = await call(agent, 'create_pcp_task', { narrative: RECORDS[shape], callerStatedARequest: true });
    expect(isDeliveryRefusal(filed)).toBe(false);
    expect(filed.success).toBe(true);
    pcpDirector.clear(callId);
  });

  // Review of #545: the strike budget is shared by every PCP gate. When the delivery ask
  // spends the LAST strike, the model's batched sibling call used to file at once, before
  // the caller had answered the question the first call had just handed back.
  it('a sibling of the ask that spent the last strike still gets the question, then the next turn files', async () => {
    const [sid, shape, purpose] = RECORDS_CORPUS[1];
    const { agent, callId } = agentFor(sid);
    // No caller name and no patient: the records tool has two questions of its own to ask.
    await call(agent, 'record_pcp_intake', {
      callerOrganization: OFFICE.callerOrganization,
      callerFacilityType: OFFICE.callerFacilityType,
      callbackNumber: OFFICE.callbackNumber,
      callPurpose: purpose,
    });
    // Two strikes spent by the records tool's own asks, more than 2 s apart.
    const one = await call(agent, 'handle_patient_medical_records_request', { narrative: RECORDS.requesting });
    expect(one.error, JSON.stringify(one)).toBe('missing_required_field:callerName');
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 5_000));
    const two = await call(agent, 'handle_patient_medical_records_request', { narrative: RECORDS.requesting });
    expect(two.error, JSON.stringify(two)).toBe('missing_required_field:patientName');

    // The third and last strike: create_pcp_task's delivery ask.
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 10_000));
    const args = { narrative: RECORDS[shape], callerStatedARequest: true };
    const ask = await call(agent, 'create_pcp_task', args);
    expect(isDeliveryRefusal(ask), `the last strike is the delivery ask: ${JSON.stringify(ask)}`).toBe(true);

    // The model's batched sibling, 1 s later: the same question, never a filing.
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 11_000));
    const sibling = await call(agent, 'create_pcp_task', args);
    expect(isDeliveryRefusal(sibling), `the sibling filed before the caller answered: ${JSON.stringify(sibling)}`).toBe(true);
    expect(ticketing.createPcpTicket).not.toHaveBeenCalled();
    expect(ticketing.createTicket).not.toHaveBeenCalled();

    // The caller did not answer: the next turn files with the gap written.
    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 13_000));
    const filed = await call(agent, 'create_pcp_task', args);
    expect(isDeliveryRefusal(filed), `asked again after the window: ${JSON.stringify(filed)}`).toBe(false);
    expect(filed.success, `must file: ${JSON.stringify(filed)}`).toBe(true);
    pcpDirector.clear(callId);
  });

  it('with every strike already spent, the delivery question is not asked: the request files with the gap', async () => {
    const [sid, shape, purpose] = RECORDS_CORPUS[1];
    const { agent, callId } = agentFor(sid);
    await call(agent, 'record_pcp_intake', {
      callerOrganization: OFFICE.callerOrganization,
      callerFacilityType: OFFICE.callerFacilityType,
      callbackNumber: OFFICE.callbackNumber,
      callPurpose: purpose,
    });
    // Three strikes spent by the records tool's own asks, each more than 2 s after the last.
    const asked: string[] = [];
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(new Date(NOT_LUNCH.getTime() + i * 5_000));
      const r = await call(agent, 'handle_patient_medical_records_request', { narrative: RECORDS.requesting });
      asked.push(String(r.error));
    }
    expect(asked.every((e) => e.startsWith('missing_required_field:')), asked.join(', ')).toBe(true);
    expect(new Set(asked).size, `three different questions: ${asked.join(', ')}`).toBe(3);
    expect(asked.join(' ')).not.toContain('recordsDelivery');

    vi.setSystemTime(new Date(NOT_LUNCH.getTime() + 20_000));
    const filed = await call(agent, 'create_pcp_task', { narrative: RECORDS[shape], callerStatedARequest: true });
    expect(isDeliveryRefusal(filed), `a fourth question was asked: ${JSON.stringify(filed)}`).toBe(false);
    expect(filed.success, `must file: ${JSON.stringify(filed)}`).toBe(true);
    pcpDirector.clear(callId);
  });
});

describe('the reader', () => {
  it.each([
    'Clinic is requesting the medical records for the patient.',
    'Office needs records faxed for the patient.',
    'Caller would like a copy of the patient records.',
    'Plan asked to send the records to their office.',
  ])('reads %s as a records request', (text) => {
    expect(asksForRecords(text)).toBe(true);
  });

  it.each([
    'Office does not need records, only the appointment date.',
    'Caller wants the records fax number.',
    'Coordinator asked for the Medical Records Department phone line.',
    'Office is not requesting records; they want to reschedule.',
  ])('does not read %s as a records request', (text) => {
    expect(asksForRecords(text)).toBe(false);
  });
});
