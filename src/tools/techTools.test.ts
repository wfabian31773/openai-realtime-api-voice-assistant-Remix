/**
 * What file_tech_ticket must never do.
 *
 * This is the largest queue in the practice — 103 tickets a day — and it is the
 * medication queue. The failure modes are the ones that make a technician ring
 * a patient back: a reason nobody can route on, a refill with no drug named, a
 * prescription with no prescriber.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/ticketOutboxService', async () => {
  const { queueTicketOutboxMock } = await import('../testUtils/queueTicketOutbox');
  return queueTicketOutboxMock();
});
import { runTool } from './registry';
import './sharedPatientTools';
import './techTools';

const BASE = {
  location: 'Testville',
  first_name: 'Alex',
  last_name: 'Synthetic',
  date_of_birth: '01/02/1970',
  callback_number: '555-555-0100',
};

async function client() {
  return (await import('../../server/services/ticketingApiClient')).ticketingApiClient;
}

function ok(n: string) {
  return { success: true, ticketNumber: n } as never;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(await client(), 'lookupProviderAndLocation').mockResolvedValue({ success: true, locationId: 31 } as never);
});

describe('patientPhone is the digits, not the raw string', () => {
  // 3 calls / 32 POSTs over 14 days filed nothing: patientPhone carried the
  // raw callback_number string, unbounded, against a receiving schema capped
  // at 20 chars. digits was already extracted and validated (>=10) two lines
  // above the old send — traced 2026-08-21.
  it('sends the stripped digits, not the caller-formatted string', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-TEST-PHONE'));

    await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'I need a refill of my Latanoprost',
    });

    expect(create.mock.calls[0][0].patientPhone).toBe('5555550100');
  });

  it('drops a leading 1, not the area code', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-TEST-PHONE-11'));

    await runTool('file_tech_ticket', {
      ...BASE,
      callback_number: '1-555-555-0100',
      request_description: 'I need a refill of my Latanoprost',
    });

    expect(create.mock.calls[0][0].patientPhone).toBe('5555550100');
  });

  it('refuses 11 digits that do not start with 1, rather than dropping the first one', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      callback_number: '2-555-555-0100',
      request_description: 'I need a refill of my Latanoprost',
    })) as Record<string, unknown>;

    expect(create).not.toHaveBeenCalled();
    expect(out.success).toBe(false);
    expect((out as { missingFields?: string[] }).missingFields).toContain('callback_number');
  });

  it('refuses a second number instead of filing a wrong one', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket');

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      callback_number: '202-555-0101 / 303-555-0102',
      request_description: 'I need a refill of my Latanoprost',
    })) as Record<string, unknown>;

    expect(create).not.toHaveBeenCalled();
    expect(out.success).toBe(false);
    expect((out as { missingFields?: string[] }).missingFields).toContain('callback_number');
  });
});

describe('the department is never guessed', () => {
  it('uses create-ticket and never submit-ticket', async () => {
    // VA-50811: submit-ticket re-derives the DEPARTMENT and defaults to 8.
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T1'));
    const submit = vi.spyOn(api, 'submitTicket');

    await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'I need a refill of my Latanoprost',
    });

    expect(submit).not.toHaveBeenCalled();
    expect(create.mock.calls[0][0].departmentId).toBe(3);
  });
});

describe('the reason is the one the words earned', () => {
  const cases: Array<[string, number, string]> = [
    ['I need a refill of my Latanoprost', 155, 'a named glaucoma drug'],
    ['refill on the prednisolone from my surgery', 156, 'a post-surgery drop'],
    ['insurance denied my Lumigan', 210, 'an insurance block, not a refill'],
    ['my new drops are burning my eyes', 209, 'a symptom, not a refill'],
    ['I need a refill on my eye drops', 154, 'drops with no drug named'],
    ['I need to transfer my prescription to a different pharmacy', 158, 'a real transfer'],
  ];

  for (const [text, reasonId, why] of cases) {
    it(`${why}: → ${reasonId}`, async () => {
      const api = await client();
      const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T2'));
      await runTool('file_tech_ticket', { ...BASE, request_description: text });
      expect(create.mock.calls[0][0].requestReasonId).toBe(reasonId);
    });
  }

  it('v313: a records ask on the medication line files to Medical Records, not Technicians 216', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T2'));
    await runTool('file_tech_ticket', { ...BASE, request_description: 'I need a copy of my medical records' });
    expect(create.mock.calls[0][0].departmentId).toBe(16);
    expect(create.mock.calls[0][0].requestReasonId).not.toBe(216);
  });

  it('cannot be handed a reason from another department', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T3'));

    await runTool('file_tech_ticket', {
      ...BASE,
      request_reason_id: '42', // Surgery, New Cataract Consult
      request_description: 'I need a refill of my Latanoprost',
    });

    expect(create.mock.calls[0][0].requestReasonId).not.toBe(42);
    expect(create.mock.calls[0][0].requestReasonId).toBe(155);
  });

  it('falls to department 3 own catch-all, never to 153', async () => {
    // 153 currently carries 6,905 tickets it did not earn. It is a real reason
    // for a real request, and it is never the fallback.
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T4'));
    await runTool('file_tech_ticket', { ...BASE, request_description: 'zzz qqq nothing at all' });
    expect(create.mock.calls[0][0].requestReasonId).toBe(542);
  });
});

describe('what a technician needs in front of them', () => {
  it('puts the medication and pharmacy on their own lines', async () => {
    // Both are routinely lost between the call and the ticket, and both are
    // what the refill cannot be worked without.
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T5'));

    await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'I need a refill',
      medication: 'Latanoprost 0.005%',
      pharmacy: 'CVS on Foothill',
    });

    const sent = create.mock.calls[0][0].description;
    expect(sent).toMatch(/Medication: Latanoprost 0\.005%/);
    expect(sent).toMatch(/Pharmacy: CVS on Foothill/);
  });

  it('says so when no prescriber was captured', async () => {
    const api = await client();
    vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T6'));

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'refill my drops',
    })) as Record<string, unknown>;

    expect(String(out.note)).toMatch(/no prescriber/i);
  });

  it('attaches the prescriber when one was given', async () => {
    const api = await client();
    const lookup = vi
      .spyOn(api, 'lookupProviderAndLocation')
      .mockResolvedValueOnce({ success: true, providerId: 49 } as never);
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T7'));

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'refill my drops',
      provider: 'Dwayne Logan, MD',
    })) as Record<string, unknown>;

    expect(lookup).toHaveBeenCalled();
    expect(create.mock.calls[0][0].providerId).toBe(49);
    expect(out.provider_id).toBe(49);
    expect(out.note).toBeUndefined();
  });
});

describe('priority', () => {
  it('files a glaucoma refill high — pressure rises within days', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T8'));
    await runTool('file_tech_ticket', { ...BASE, request_description: 'refill my Combigan' });
    expect(create.mock.calls[0][0].priority).toBe('high');
  });

  it('files everything else medium', async () => {
    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T9'));
    await runTool('file_tech_ticket', { ...BASE, request_description: 'I need a DMV form signed' });
    expect(create.mock.calls[0][0].priority).toBe('medium');
  });
});

describe('what it refuses, and what it does not', () => {
  it('refuses a partial callback number', async () => {
    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      callback_number: '555-555',
      request_description: 'refill',
    })) as Record<string, unknown>;

    expect(out.success).toBe(false);
    expect(out.missingFields).toContain('callback_number');
  });

  it('files without a prescriber rather than turning the caller away', async () => {
    // A refill that reaches the queue needing a callback is recoverable. A
    // caller sent away because they cannot name their doctor is not.
    const api = await client();
    vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-T10'));

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'refill my glaucoma drops',
    })) as Record<string, unknown>;

    expect(out.success).toBe(true);
    expect(out.ticket_number).toBe('VA-T10');
  });

  it('reports a failed create rather than claiming success', async () => {
    const api = await client();
    vi.spyOn(api, 'createTicket').mockResolvedValueOnce({
      success: false,
      statusCode: 422,
      error: 'Validation failed',
    } as never);

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'refill',
    })) as Record<string, unknown>;

    expect(out.success).toBe(false);
    // A failure is reported, never the app's own text (v116, thread
    // PRRT_kwDORVukLs6vzltO on #371: that text can name the record's office).
    expect(String(out.error)).toMatch(/withheld/);
    expect(String(out.error)).not.toMatch(/Validation failed/);
  });
});

/**
 * THE 2026-08-31 OUTAGE, ON DEPARTMENT 3.
 *
 * `lookupProviderAndLocation` caught its own error and returned
 * `{success:false}` — the same shape it returns for a name that matched
 * nobody. Optical read only `locationId`, collapsed the two, and told 43
 * callers their real office did not exist. Tech never told anyone anything,
 * which is its own failure: a prescriber the caller named correctly was
 * dropped on the floor with no signal at all, on the queue that files 103
 * tickets a day and cannot work a refill without somebody to sign it.
 *
 * This queue does not gate on the prescriber — the module header says so in
 * capitals, and a caller turned away because they cannot name their doctor is
 * not recoverable. So the outage handling is optical's, minus the refusal:
 * take the request, keep the caller's words in `lastProviderSeen`, omit the
 * id rather than sending null, log loudly, and raise the priority so a
 * technician sees a ticket that needs a name resolved. Never the description —
 * that becomes the body of a patient-facing SMS.
 */
describe('a lookup that never ran is not a prescriber who does not exist', () => {
  it('takes the request and surfaces it when the lookup service is down', async () => {
    const api = await client();
    vi.spyOn(api, 'lookupProviderAndLocation').mockResolvedValue({
      success: false,
      outcome: 'unavailable',
      error: 'Invalid JSON response from ticketing API: 200',
    } as never);
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-TECH-OUTAGE'));
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    });

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'I need a DMV form signed',
      provider: 'Dwayne Logan, MD',
      location: 'Eastvale',
    })) as Record<string, unknown>;

    // The caller answered correctly, so nothing they said is questioned back.
    expect(out.success).toBe(true);
    expect((out.missingFields as string[] | undefined) ?? []).not.toContain('provider');
    expect(JSON.stringify(out)).not.toMatch(/not find|no such|not finding|do not have a/i);

    expect(create).toHaveBeenCalledTimes(1);
    const filed = create.mock.calls[0][0] as unknown as Record<string, unknown>;

    // The caller's words survive in the fields the queue already reads.
    expect(filed.lastProviderSeen).toBe('Dwayne Logan'); // sanitizeProviderName drops the credential suffix
    expect(filed.locationOfLastVisit).toBe('Eastvale');
    // OMITTED, never null.
    expect(filed).not.toHaveProperty('providerId');
    expect(filed).not.toHaveProperty('locationId');
    // Raised, so the ticket that lost its prescriber id is visible as one.
    expect(filed.priority).toBe('high');
    // The instruction to staff does not go in patient-readable free text.
    expect(String(filed.description)).not.toMatch(/unavailable|unrouted|assign|lookup/i);

    expect(errors.join('\n')).toMatch(/PROVIDER LOOKUP UNAVAILABLE/);
  });

  /**
   * THE CONTROL, and the behaviour that must NOT regress.
   *
   * The lookup RAN and matched nobody. Tech files anyway, at its ordinary
   * priority, with no outage marker — turning this into a refusal would send
   * away a caller whose only fault is a doctor's name we do not hold, which is
   * exactly what this queue exists not to do.
   */
  it('files a prescriber the lookup ran and matched to nothing exactly as before', async () => {
    const api = await client();
    vi.spyOn(api, 'lookupProviderAndLocation').mockResolvedValue({
      success: true,
      outcome: 'no_match',
      providerId: undefined,
      locationMatches: [],
    } as never);
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-TECH-NOMATCH'));
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    });

    const out = (await runTool('file_tech_ticket', {
      ...BASE,
      request_description: 'I need a DMV form signed',
      provider: 'Doctor Nobody',
    })) as Record<string, unknown>;

    expect(out.success).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    const filed = create.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(filed).not.toHaveProperty('providerId');
    // NOT raised, and NOT marked as an outage.
    expect(filed.priority).toBe('medium');
    expect(errors.join('\n')).not.toMatch(/PROVIDER LOOKUP UNAVAILABLE/);
  });
});

/**
 * THE CALLER'S OWN ANSWER, WHEN THE MODEL DID NOT RELAY IT.
 *
 * The 2026-09-08 date-of-birth gate refused 75 substantive queue calls across
 * surgery, tech and optical and 53 filed nothing, with `dobShape` reading
 * "(none)" on every one — the model sent no argument at all. Each lane carries
 * its own copy of the fallback chain, so each lane needs its own proof that
 * the third source is wired: "two paths through the same code, one working" is
 * how this repo has lost a week before.
 */
describe('the date of birth the caller said, when the model sent none', () => {
  const SID = 'CA0000000000000000000000000000ca11';

  beforeEach(async () => {
    (await import('./spokenDob')).resetSpokenDobs();
    (await import('./dobEscape')).resetDobHistory();
  });

  it('files, instead of refusing, when the transcript holds the answer', async () => {
    const { noteSpokenDob } = await import('./spokenDob');
    noteSpokenDob(SID, [
      'AGENT: May I have your date of birth?',
      'CALLER: January 2nd, 1970.',
    ]);

    const api = await client();
    const create = vi.spyOn(api, 'createTicket').mockResolvedValueOnce(ok('VA-TEST-TECHDOB'));

    const { date_of_birth: _omitted, ...noDob } = BASE;
    const out = (await runTool('file_tech_ticket', {
      ...noDob,
      call_sid: SID,
      request_description: 'I need my eye drop prescription refilled',
    })) as Record<string, unknown>;

    expect(out.success).toBe(true);
    expect(create.mock.calls[0][0].patientBirthYear).toBe('1970');
    expect(create.mock.calls[0][0].patientBirthMonth).toBe('01');
    expect(create.mock.calls[0][0].patientBirthDay).toBe('02');
  });

  it('still refuses when the caller never answered', async () => {
    const { noteSpokenDob } = await import('./spokenDob');
    noteSpokenDob(SID, [
      'AGENT: What can I help you with?',
      'CALLER: My appointment was January 2nd, 1970.',
    ]);

    const api = await client();
    const create = vi.spyOn(api, 'createTicket');

    const { date_of_birth: _omitted, ...noDob } = BASE;
    const out = (await runTool('file_tech_ticket', {
      ...noDob,
      call_sid: SID,
      request_description: 'I need my eye drop prescription refilled',
    })) as Record<string, unknown>;

    expect(out.success).toBe(false);
    expect(out.missingFields).toContain('date_of_birth');
    expect(create).not.toHaveBeenCalled();
  });
});
