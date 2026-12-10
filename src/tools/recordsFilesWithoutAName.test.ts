/**
 * THE RECORDS LINE ASKS ONCE — AND, SINCE 2026-12-04, FILES NOTHING WITHOUT A NAME.
 *
 * Wayne, 2026-12-04, after reading the 23 nameless records tickets of
 * 11-30..12-04 (21 were callers who hung up or were not asking about a
 * patient): "same rule applies, if the agent is asking and a name is not
 * provided, no ticket or case". The name half of the 2026-09-27 change
 * below (file nameless after the one ask, v73) is reversed; the ask-once
 * shape and the on-clock half stand.
 *
 * Operator, 2026-09-27, approving points 2 and 3 of the records-line review
 * (docs/observatory/RECORDS-LINE-REVIEW-20260927.md): *"go ahead and flip
 * records to the runtime and the other 5 points."*
 *
 * Measured over 09-08..09-25 on the records line: 21 real conversations were
 * refused by `file_records_ticket` and never filed — eleven for a NAME, five
 * for the on-clock destination/date-range gate, one for a date of birth.
 * Twenty of the twenty-one lasted ninety seconds or more. The department is
 * under a Corrective Action Plan whose first rule is that every request is
 * LOGGED; a request refused for a name is not logged anywhere.
 *
 * These tests drive the REAL tool through `runTool`, the entry point the model
 * calls, on an invented caller. Each test uses its own canonical CallSid
 * because the ask budget is keyed on the call (`gateAttempts`), and the
 * fixture resets both stores so no test inherits another's spent ask.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});
import { runTool } from './registry';
import './sharedPatientTools';
import './medicalRecordsTools';
import { RECORDS_ASK_LIMIT } from './medicalRecordsTools';
import { callFactNoted, PATIENT_NAME_ASKED_FACT, resetGateAttempts } from './gateAttempts';
import { rememberVerifiedIdentity, resetVerifiedIdentities } from './verifiedIdentity';

let sidCounter = 0x100;
function freshSid(): string {
  sidCounter += 1;
  return `CA${sidCounter.toString(16).padStart(32, '0')}`;
}

// A complete on-the-clock patient request with NO name. The DOB and clinic
// are present so the live identity gate is not what these tests measure.
const NAMELESS = {
  requester: 'I am the patient',
  // v79 asks a patient the form-channel question first; "declined" keeps
  // every path these tests measure exactly as it was.
  form_channel: 'declined',
  deliver_to: 'to me',
  date_range: 'everything',
  date_of_birth: '01/02/1950',
  location: 'Synthetic Clinic', // Complete live intake before testing this lane.
  // v188 asks how they want the records. A method is answered here so the
  // description carries no NOT CAPTURED line the name note could hide behind.
  delivery_method: 'mail',
  callback_number: '845-531-7471',
  request_description: 'I need a copy of my records',
};

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

function ok(n: string) {
  return { success: true, ticketNumber: n } as never;
}

type Out = Record<string, unknown>;

/**
 * Each invocation here is a separate caller turn, never a batched sibling
 * (ASK_BATCH_WINDOW_MS, which the name ask honours since Codex P2 on #551):
 * the clock moves 5 s every time it is read.
 */
let turnClock = 1_790_000_000_000;

beforeEach(() => {
  vi.restoreAllMocks();
  resetGateAttempts();
  resetVerifiedIdentities();
  vi.spyOn(Date, 'now').mockImplementation(() => (turnClock += 5_000));
});

describe('the patient name: one ask, then nothing files without it (2026-12-04)', () => {
  it('the limit is one — the tool asks, the caller answers or does not, the next call decides', () => {
    expect(RECORDS_ASK_LIMIT).toBe(1);
  });

  it('asks for the FIRST name first — one field per question, RULE ZERO 2b', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    const r = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: freshSid() })) as Out;

    expect(r.success).toBe(false);
    expect(r.missingFields).toEqual(['first_name', 'last_name']);
    expect(r.message).toMatch(/patient's first name/i);
    expect(r.message).not.toMatch(/last name/i);
    expect(String(r.fix)).toMatch(/once/i);
    expect(create).not.toHaveBeenCalled();
  });

  it('asks for the last name alone when the first is already in hand', async () => {
    const r = (await runTool('file_records_ticket', {
      ...NAMELESS,
      first_name: 'Testpatient',
      call_sid: freshSid(),
    })) as Out;
    expect(r.success).toBe(false);
    expect(r.missingFields).toEqual(['last_name']);
    expect(r.message).toMatch(/last name/i);
  });

  it('files NOTHING on the second invocation with no name — no ticket, no case (Wayne, 2026-12-04)', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValue(ok('VA-MUST-NOT-FILE'));
    const sid = freshSid();

    const first = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    expect(first.success).toBe(false);
    expect(String(first.fix)).toMatch(/nothing is filed/i);
    // Asked: a hang-up now cannot be filed under the calling number's patient.
    expect(callFactNoted(sid, PATIENT_NAME_ASKED_FACT)).toBe(true);

    const second = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    expect(second.success).toBe(false);
    expect(second.error).toBe('patient_name_not_given');
    expect(create).not.toHaveBeenCalled();
    // The caller is told the truth: nothing was taken, and how to fix it.
    expect(String(second.message)).toMatch(/can't put in a records request without the patient's name/i);
    expect(String(second.message)).not.toMatch(/ticket number|logged|will call you/i);
    expect(String(second.fix)).toMatch(/Nothing was filed/);
    expect(String(second.fix)).toMatch(/do not promise a callback/i);
    // The teardown sweep reads this, so caller ID cannot name the patient instead.
    expect(callFactNoted(sid, PATIENT_NAME_ASKED_FACT)).toBe(true);
  });

  it('a batched sibling of the name ask gets the same question, not the final refusal (Codex P2 on #551)', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValue(ok('VA-MUST-NOT-FILE'));
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const sid = freshSid();

    const first = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    now += 40; // the runtime's gap between two dispatches of one response
    const sibling = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    expect(first.missingFields).toEqual(['first_name', 'last_name']);
    expect(sibling.missingFields, 'the sibling asks again').toEqual(['first_name', 'last_name']);
    expect(sibling.error).not.toBe('patient_name_not_given');

    now += 5_000; // a genuine later turn, still no name
    const later = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    expect(later.error).toBe('patient_name_not_given');
    expect(create).not.toHaveBeenCalled();
  });

  it('a half name after the ask files nothing either — a half name is not a name', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValue(ok('VA-MUST-NOT-FILE'));
    const sid = freshSid();
    await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid });
    // The first name was asked for and the caller gave only the surname: the
    // first-name question is spent, so nothing files (budget per field asked).
    const r = (await runTool('file_records_ticket', { ...NAMELESS, last_name: 'Example', call_sid: sid })) as Out;
    expect(r.success).toBe(false);
    expect(r.error).toBe('patient_name_not_given');
    expect(create).not.toHaveBeenCalled();
  });

  it('first name given, surname never given: the surname is asked once, then nothing files', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValue(ok('VA-MUST-NOT-FILE'));
    const sid = freshSid();
    await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid });
    const surname = (await runTool('file_records_ticket', { ...NAMELESS, first_name: 'Testpatient', call_sid: sid })) as Out;
    expect(surname.missingFields).toEqual(['last_name']);
    const r = (await runTool('file_records_ticket', { ...NAMELESS, first_name: 'Testpatient', call_sid: sid })) as Out;
    expect(r.error).toBe('patient_name_not_given');
    expect(create).not.toHaveBeenCalled();
  });

  it('first name asked, first name given: the surname is then asked, and the whole name files (Codex P2 on #551)', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-HALVES-1'));
    const sid = freshSid();
    const ask = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    expect(ask.message).toMatch(/first name/i);
    const surname = (await runTool('file_records_ticket', { ...NAMELESS, first_name: 'Testpatient', call_sid: sid })) as Out;
    expect(surname.error).not.toBe('patient_name_not_given');
    expect(surname.missingFields).toEqual(['last_name']);
    const r = (await runTool('file_records_ticket', { ...NAMELESS, last_name: 'Example', call_sid: sid })) as Out;
    expect(r.success, JSON.stringify(r)).toBe(true);
    const params = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(params.patientFirstName).toBe('Testpatient');
    expect(params.patientLastName).toBe('Example');
  });

  it('the name given AFTER the spent ask still files — the rule refuses no name, not a late one', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-LATE-1'));
    const sid = freshSid();
    await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid });
    await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid });
    const r = (await runTool('file_records_ticket', {
      ...NAMELESS,
      first_name: 'Testpatient',
      last_name: 'Example',
      call_sid: sid,
    })) as Out;
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    const params = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(params.patientFirstName).toBe('Testpatient');
    expect(params.patientLastName).toBe('Example');
    expect(params.patientPhone).toBe('8455317471');
    expect(params.capClockApplies).toBe(true);
  });

  it('does not spend one patient’s ask on another patient of the same call (PCP patient_scope, Codex P2 on #551)', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    const sid = freshSid();
    await runTool('file_records_ticket', { ...NAMELESS, patient_scope: '-p1', call_sid: sid });
    const second = (await runTool('file_records_ticket', { ...NAMELESS, patient_scope: '-p2', call_sid: sid })) as Out;
    expect(second.error).not.toBe('patient_name_not_given');
    expect(second.missingFields).toEqual(['first_name', 'last_name']);
    const again = (await runTool('file_records_ticket', { ...NAMELESS, patient_scope: '-p1', call_sid: sid })) as Out;
    expect(again.error).toBe('patient_name_not_given');
    expect(create).not.toHaveBeenCalled();
  });

  it('does not spend one call’s ask on another call', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    const a = freshSid();
    const b = freshSid();
    await runTool('file_records_ticket', { ...NAMELESS, call_sid: a });
    const other = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: b })) as Out;
    expect(other.success).toBe(false);
    expect(other.missingFields).toEqual(['first_name', 'last_name']);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps asking every time when the CallSid is a sentinel — a shared counter is worse than a re-ask', async () => {
    // gateAttempts refuses to count against "unknown", "latest", or no SID at
    // all, so a retry landing on someone else's key can never spend their ask.
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    for (const sid of ['unknown', undefined, 'latest']) {
      const r1 = (await runTool('file_records_ticket', { ...NAMELESS, ...(sid ? { call_sid: sid } : {}) })) as Out;
      const r2 = (await runTool('file_records_ticket', { ...NAMELESS, ...(sid ? { call_sid: sid } : {}) })) as Out;
      expect(r1.success, `first call, sid=${sid}`).toBe(false);
      expect(r2.success, `second call, sid=${sid}`).toBe(false);
    }
    expect(create).not.toHaveBeenCalled();
  });
});

describe('RULE ZERO: a name the process already holds is never asked for', () => {
  it('takes the name from the CERTAIN identity lookup_patient established on this call', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-KNOWN-1'));
    const sid = freshSid();
    rememberVerifiedIdentity(sid, {
      firstName: 'Testpatient',
      lastName: 'Example',
      dateOfBirth: '1950-01-02',
      certain: true,
    });

    const r = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    expect(r.success).toBe(true);
    const params = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(params.patientFirstName).toBe('Testpatient');
    expect(params.patientLastName).toBe('Example');
    expect(params.requestorName).toBe('Testpatient Example');
  });

  it('does NOT take a name from a phone candidate — a match is a candidate to confirm, never an identity', async () => {
    // Standing instruction 6 / RULE ZERO step 2. `verifiedIdentityFor` refuses
    // an uncertain entry, so the tool asks instead of guessing.
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    const sid = freshSid();
    rememberVerifiedIdentity(sid, {
      firstName: 'Testpatient',
      lastName: 'Example',
      dateOfBirth: '1950-01-02',
      certain: false,
    });

    const r = (await runTool('file_records_ticket', { ...NAMELESS, call_sid: sid })) as Out;
    expect(r.success).toBe(false);
    expect(r.missingFields).toEqual(['first_name', 'last_name']);
    expect(create).not.toHaveBeenCalled();
  });

  it('a name the caller GAVE still wins over the record', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-GIVEN-1'));
    const sid = freshSid();
    rememberVerifiedIdentity(sid, {
      firstName: 'Testpatient',
      lastName: 'Example',
      dateOfBirth: '1950-01-02',
      certain: true,
    });
    await runTool('file_records_ticket', {
      ...NAMELESS,
      first_name: 'Othername',
      last_name: 'Given',
      call_sid: sid,
    });
    const params = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(params.patientFirstName).toBe('Othername');
    expect(params.patientLastName).toBe('Given');
  });
});

describe('the on-clock gate asks once and then files with the gap written on the ticket', () => {
  const NAMED_BARE = {
    requester: 'I am the patient',
    form_channel: 'declined', // v79 — see NAMELESS
    first_name: 'Testpatient',
    last_name: 'Example',
    date_of_birth: '01/02/1950',
    location: 'Synthetic Clinic', // Complete live intake before testing this lane.
    // v188 asks how they want the records. A stated method keeps the
    // destination-and-dates gate as these tests measure it; "unspecified"
    // would end the destination ask (Codex P2, #438).
    delivery_method: 'mail',
    callback_number: '845-531-7471',
    request_description: 'I need my records',
  };

  it('still refuses the first time, in the same words', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    const r = (await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: freshSid() })) as Out;
    expect(r.success).toBe(false);
    expect(r.missingFields).toEqual(['deliver_to']); // v313: destination alone, then dates alone
    expect(r.message).toMatch(/what mailing address should we send them to/i); // v313: the destination alone, in the words of the method
    expect(String(r.fix)).toMatch(/once/i);
    expect(create).not.toHaveBeenCalled();
  });

  it('files after one destination ask and one dates ask, both gaps marked NOT CAPTURED — five requests died here', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-ONCLOCK-1'));
    const sid = freshSid();

    const a1 = (await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: sid })) as Out;
    expect(a1.missingFields).toEqual(['deliver_to']);
    const a2 = (await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: sid })) as Out;
    expect(a2.missingFields).toEqual(['date_range']);
    const r = (await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: sid })) as Out;

    expect(r.success).toBe(true);
    const params = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(params.capClockApplies).toBe(true);
    // The same wording the PCP exit uses, so a clerk sees one phrase whichever
    // path filed the case.
    expect(String(params.description)).toContain('Send to: NOT CAPTURED');
    expect(String(params.description)).toContain('Dates needed: NOT CAPTURED');
  });

  it('a gap the caller then FILLED is not marked — the exit files what it has', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-ONCLOCK-2'));
    const sid = freshSid();

    await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: sid });
    // v313: the destination arrives, and the dates are then asked on their own.
    const a2 = (await runTool('file_records_ticket', { ...NAMED_BARE, deliver_to: 'to me', call_sid: sid })) as Out;
    expect(a2.missingFields).toEqual(['date_range']);
    const r = (await runTool('file_records_ticket', {
      ...NAMED_BARE,
      deliver_to: 'to me',
      call_sid: sid,
    })) as Out;

    expect(r.success).toBe(true);
    const params = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(String(params.description)).toContain('Send to: to me');
    expect(String(params.description)).toContain('Dates needed: NOT CAPTURED');
  });

  it('keeps refusing on a sentinel CallSid — the PCP opt-in flag is still the only exit there', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    const r1 = (await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: 'unknown' })) as Out;
    const r2 = (await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: 'unknown' })) as Out;
    expect(r1.success).toBe(false);
    expect(r2.success).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it('the two asks are budgeted separately — spending the name ask does not spend the on-clock ask', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');
    const sid = freshSid();
    // Nameless AND bare: the name is asked first.
    const bare = { ...NAMED_BARE, first_name: undefined, last_name: undefined };
    const r1 = (await runTool('file_records_ticket', { ...bare, call_sid: sid })) as Out;
    expect(r1.missingFields).toEqual(['first_name', 'last_name']);
    // The name ask is spent; the caller now gives the name, and the on-clock
    // gate still gets ITS one ask (a nameless second call files nothing at
    // all since 2026-12-04, so the name arrives here).
    const r2 = (await runTool('file_records_ticket', { ...NAMED_BARE, call_sid: sid })) as Out;
    expect(r2.success).toBe(false);
    expect(r2.missingFields).toEqual(['deliver_to']); // v313: destination alone, then dates alone
    expect(create).not.toHaveBeenCalled();
  });
});
