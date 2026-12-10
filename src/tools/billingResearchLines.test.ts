/**
 * v305 — THE BILLING AND RESEARCH LINES (Wayne, 2026-12-09).
 *
 * Not new agents: two queue lines on the shared runtime and guards. One test per
 * rule Wayne gave. Every case is synthetic.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

const createTicketDurable = vi.fn(async (_payload: Record<string, unknown>) => ({
  success: true as const,
  ticketNumber: 'VA-90001',
  consolidated: false as boolean,
}));
vi.mock('../services/durableTicketFiling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/durableTicketFiling')>();
  return { ...actual, createTicketDurable };
});

const { runTool } = await import('./registry');
await import('./billingTools');
await import('./researchTools');
const { resetGateAttempts } = await import('./gateAttempts');
const { noteSpokenDob, resetSpokenDobs } = await import('./spokenDob');
const { classifyBillingRequest, redactCardNumbers, BILLING_REASONS } = await import('./billingTaxonomy');
const { classifyResearchRequest, RESEARCH_REASONS, RESEARCH_OTHER, RESEARCH_EMERGENCY_ADVICE } = await import('./researchTaxonomy');
const answering = await import('../config/answeringServiceTicketing');

let n = 0;
const sid = () => `CA${(++n + 0xb11000).toString(16).padStart(32, '0')}`;
const sent = (i = 0) => createTicketDurable.mock.calls[i][0] as Record<string, any>;

const DETAILS = { date_of_service: 'November 3', amount: '80 dollars', caller_belief: 'already_paid', has_receipt: 'yes' };
const bill = (callSid: string, extra: Record<string, unknown> = {}) =>
  runTool('file_billing_ticket', {
    first_name: 'Testpatient', last_name: 'Example', callback_number: '5555550100',
    request_description: 'I got a bill for my copay but I already paid it at the visit',
    date_of_birth: 'March 17, 1973', callback_confirmed: true, call_sid: callSid, ...DETAILS, ...extra,
  }) as Promise<Record<string, any>>;

const research = (callSid: string, extra: Record<string, unknown> = {}) =>
  runTool('file_research_ticket', {
    first_name: 'Testcaller', last_name: 'Example', caller_role: 'participant',
    request_description: 'I want to know if I am eligible for the glaucoma study',
    callback_number: '5555550100', callback_confirmed: true, study_or_condition: 'glaucoma',
    best_time: 'mornings', date_of_birth: 'March 17, 1973', call_sid: callSid, ...extra,
  }) as Promise<Record<string, any>>;

beforeEach(() => {
  createTicketDurable.mockClear();
  resetGateAttempts();
  resetSpokenDobs();
});

describe('billing: two kinds of call', () => {
  it('a bill files in Billing (4)', () => {
    const c = classifyBillingRequest('I got a statement saying I owe 80 dollars but I paid it');
    expect(c).toMatchObject({ kind: 'bill', departmentId: 4 });
  });
  it('a multifocal price goes to Surgery (2 / 65 / 533)', () => {
    expect(classifyBillingRequest('How much does a multifocal lens cost?')).toMatchObject({
      kind: 'price', departmentId: 2, requestTypeId: 65, requestReasonId: 533,
    });
  });
  it('a glasses price goes to Optical (1 / 66 / 536)', () => {
    expect(classifyBillingRequest('How much would a new pair of glasses cost?')).toMatchObject({
      kind: 'price', departmentId: 1, requestTypeId: 66, requestReasonId: 536,
    });
  });
  it('a price that names no product goes to the HVA Hub (9 / 37 / 179)', () => {
    expect(classifyBillingRequest('How much will it cost before I come in?')).toMatchObject({
      kind: 'price', departmentId: 9, requestReasonId: 179,
    });
  });
  it('"how much is my balance" is a bill, not a price', () => {
    expect(classifyBillingRequest('How much is my balance?').kind).toBe('bill');
  });
  it('a bill files to one of the nine Billing reasons', () => {
    const ids = BILLING_REASONS.map((r) => r.requestReasonId).sort((a, b) => a - b);
    expect(ids).toEqual([65, 66, 68, 69, 70, 72, 79, 82, 548]);
    for (const text of [
      'I want a refund', 'My claim was denied', 'I never got a bill', 'Can I set up a payment plan',
      'I got a collections letter', 'Can you send me a statement', 'What is my balance', 'billing question',
    ]) {
      expect(ids, text).toContain(classifyBillingRequest(text).requestReasonId);
    }
  });
});

describe('billing: file_billing_ticket', () => {
  it('files a bill in Billing at medium priority with the details', async () => {
    const res = await bill(sid());
    expect(res.success).toBe(true);
    expect(sent()).toMatchObject({ departmentId: 4, priority: 'medium' });
    expect(sent().callData.agentUsed).toBe('billing');
    expect(sent().description).toMatch(/Date of service: November 3/);
    expect(sent().description).toMatch(/Amount: 80 dollars/);
    expect(sent().description).toMatch(/already paid/);
    expect(sent().description).toMatch(/Receipt: Yes/);
  });

  it('a price question files with the product department and says no price was quoted', async () => {
    const res = await bill(sid(), { request_description: 'How much does a multifocal lens cost?', request_reason_id: 68 });
    expect(res.success).toBe(true);
    expect(sent()).toMatchObject({ departmentId: 2, requestReasonId: 533 });
    expect(sent().description).toMatch(/No price was quoted/);
    expect(String(res.routed_to)).toMatch(/Surgery/);
  });

  it('asks the bill details once, then files with what it has', async () => {
    const s = sid();
    const first = await bill(s, { date_of_service: '', amount: '', caller_belief: '', has_receipt: '' });
    expect(first.success).toBe(false);
    expect(first.missingFields).toEqual(['date_of_service', 'amount', 'caller_belief', 'has_receipt']);
    expect(createTicketDurable).not.toHaveBeenCalled();
    const second = await bill(s, { date_of_service: '', amount: '', caller_belief: '', has_receipt: '' });
    expect(second.success).toBe(true);
  });

  it('never files a card number', async () => {
    const res = await bill(sid(), { request_description: 'I want to pay with my card 4111 1111 1111 1111 for my bill' });
    expect(res.success).toBe(true);
    expect(sent().description).not.toMatch(/4111/);
    expect(sent().description).toMatch(/card number not taken/);
    expect(String(res.fix)).toMatch(/never takes card numbers/);
    expect(redactCardNumbers('call me at 555 555 0100').removed).toBe(false);
  });

  it('no date of birth: refused, nothing filed', async () => {
    const res = await bill(sid(), { date_of_birth: '' });
    expect(res.success).toBe(false);
    expect(res.missingFields).toEqual(['date_of_birth']);
    expect(createTicketDurable).not.toHaveBeenCalled();
  });

  it('a date of birth said anywhere on the call counts as given', async () => {
    const s = sid();
    noteSpokenDob(s, [
      'AGENT: Thank you for calling Azul Vision billing.',
      'CALLER: Hi, this is Testpatient Example, date of birth February 18, 1943, about a bill.',
    ]);
    const res = await bill(s, { date_of_birth: '' });
    expect(res.success).toBe(true);
    expect([sent().patientBirthYear, sent().patientBirthMonth, sent().patientBirthDay]).toEqual(['1943', '02', '18']);
  });

  it('marks Spanish on the ticket', async () => {
    const res = await bill(sid(), { caller_language: 'es' });
    expect(res.spanish_marked).toBe(true);
    expect(sent().description).toMatch(/^Spanish Speaker: Yes/);
  });

  it('a caller calling for someone else is named beside the patient', async () => {
    await bill(sid(), { caller_name: 'Testcaller', caller_relationship: 'daughter' });
    expect(sent().description).toMatch(/Caller: Testcaller \(daughter\), calling for the patient/);
    expect(sent().patientFirstName).toBe('Testpatient');
  });

  it('a repeat call is added to the open ticket', async () => {
    createTicketDurable.mockResolvedValueOnce({ success: true, ticketNumber: 'VA-90002', consolidated: true });
    const res = await bill(sid());
    expect(res.added_to_open_ticket).toBe(true);
    expect(String(res.message)).toMatch(/Added to the open request VA-90002/);
  });

  it('an urgent eye symptom files to After Hours, urgent', async () => {
    const s = sid();
    const urgent = { request_description: 'about my bill, but also I suddenly cannot see out of my right eye since this morning' };
    let res = await bill(s, urgent);
    if (!res.success) res = await bill(s, { ...urgent, request_description: urgent.request_description + ', it started today' });
    expect(res.success).toBe(true);
    expect(sent(createTicketDurable.mock.calls.length - 1)).toMatchObject({ departmentId: 8, priority: 'urgent' });
  });

  it('never promises a refund or quotes a price (the tool says so every time)', async () => {
    const res = await bill(sid());
    expect(String(res.fix)).toMatch(/Never promise a refund/);
    expect(String(res.fix)).toMatch(/never quote a price/);
  });
});

describe('research: the live ids', () => {
  it('uses 219-230 and Other 541, never 300-311', () => {
    const ids = RESEARCH_REASONS.map((r) => r.requestReasonId).sort((a, b) => a - b);
    expect(ids).toEqual([219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 541]);
    expect(RESEARCH_OTHER).toMatchObject({ requestTypeId: 71, requestReasonId: 541 });
    const all = JSON.stringify(answering);
    for (let id = 300; id <= 311; id++) expect(all).not.toMatch(new RegExp(`\\b${id}\\b`));
  });
  it('classifies the common asks', () => {
    expect(classifyResearchRequest('am I eligible for the glaucoma trial').classification.requestReasonId).toBeGreaterThanOrEqual(219);
    expect(classifyResearchRequest('I had a reaction after the study drug, my eye is red').classification.requestReasonId).toBe(225);
    expect(classifyResearchRequest('hello').classification.requestReasonId).toBe(541);
  });
});

describe('research: file_research_ticket', () => {
  it('files a complete message in Research (11)', async () => {
    const res = await research(sid());
    expect(res.success).toBe(true);
    expect(sent()).toMatchObject({ departmentId: 11, priority: 'medium' });
    expect(sent().callData.agentUsed).toBe('research');
    expect(sent().description).toMatch(/Caller role: /);
    expect(sent().description).toMatch(/Study \/ condition: glaucoma/);
    expect(sent().description).toMatch(/Best time to call: mornings/);
    expect(sent().description).toMatch(/Callback number confirmed with the caller/);
  });

  it('a side effect report files urgent as 225, with emergency advice', async () => {
    const res = await research(sid(), { request_description: 'Since the study injection my eye has been itchy and swollen', side_effect: true });
    expect(res.success).toBe(true);
    const resTicket = createTicketDurable.mock.calls.map((c) => c[0] as Record<string, any>).find((p) => p.departmentId === 11)!;
    expect(resTicket).toMatchObject({ requestReasonId: 225, priority: 'urgent' });
    expect(res.marked_urgent).toBe(true);
    expect(String(res.message)).toContain(RESEARCH_EMERGENCY_ADVICE);
  });

  it('needs the callback number confirmed', async () => {
    const res = await research(sid(), { callback_confirmed: false });
    expect(res.success).toBe(false);
    expect(res.missingFields).toEqual(['callback_confirmed']);
  });

  it('asks study and best time once, then files', async () => {
    const s = sid();
    const first = await research(s, { study_or_condition: '', best_time: '' });
    expect(first.success).toBe(false);
    const second = await research(s, { study_or_condition: '', best_time: '' });
    expect(second.success).toBe(true);
  });

  it('a participant needs a date of birth; a sponsor does not', async () => {
    const p = await research(sid(), { date_of_birth: '' });
    expect(p.success).toBe(false);
    expect(p.missingFields).toEqual(['date_of_birth']);
    const sp = await research(sid(), { caller_role: 'sponsor_monitor', organization: 'Example CRO', date_of_birth: '' });
    expect(sp.success).toBe(true);
    expect(sent().patientBirthYear).toBeUndefined();
  });

  it('an urgent eye symptom files to After Hours', async () => {
    const s = sid();
    const urgent = { request_description: 'I suddenly lost vision in my left eye this morning' };
    let res = await research(s, urgent);
    if (!res.success) res = await research(s, urgent);
    expect(res.success).toBe(true);
    expect(sent(createTicketDurable.mock.calls.length - 1)).toMatchObject({ departmentId: 8, priority: 'urgent' });
  });

  it('marks Spanish on the ticket', async () => {
    await research(sid(), { caller_language: 'es' });
    expect(sent().description).toMatch(/^Spanish Speaker: Yes/);
  });
});

describe('codex round 3: a call that is not about money', () => {
  it('a reschedule on the Billing line leaves Billing', async () => {
    const res = await bill(sid(), { request_description: 'I need to reschedule my appointment next week to a later date' });
    expect(res.success).toBe(true);
    expect(sent().departmentId).not.toBe(4);
  });
  it('a vague money call stays in Billing', async () => {
    await bill(sid(), { request_description: 'I have a question about my account' });
    expect(sent().departmentId).toBe(4);
  });
});

describe('codex round 5', () => {
  it('a card number in any field never reaches the ticket', async () => {
    await bill(sid(), { date_of_service: '4111 1111 1111 1111', caller_name: '4111111111111111', caller_relationship: 'son' });
    expect(sent().description).not.toMatch(/4111/);
  });
});

describe('codex round 7', () => {
  it('a card number in the callback extension never reaches the ticket', async () => {
    await bill(sid(), { callback_number: '5555550100 ext 4111111111111111' });
    expect(JSON.stringify(sent())).not.toMatch(/4111111111111111/);
  });
});


// ---------------------------------------------------------------------------
// v312 — Wayne's three fixes (2026-12-10). Every case synthetic.
// ---------------------------------------------------------------------------
describe('v312 fix 2: billing needs a confirmed callback number', () => {
  it('asks once to read the number back, and files nothing', async () => {
    const s = sid();
    const res = await bill(s, { callback_confirmed: undefined });
    expect(res.success).toBe(false);
    expect(res.missingFields).toEqual(['callback_confirmed']);
    expect(createTicketDurable).not.toHaveBeenCalled();
  });
  it('files with callback_confirmed true and no flag', async () => {
    const res = await bill(sid());
    expect(res.callback_confirmed).toBe(true);
    expect(sent().description).not.toMatch(/CALLBACK UNCONFIRMED/);
  });
  it('a caller who cannot confirm is filed on the second try, flagged "callback unconfirmed"', async () => {
    const s = sid();
    await bill(s, { callback_confirmed: undefined });
    const res = await bill(s, { callback_confirmed: false });
    expect(res.success).toBe(true);
    expect(res.callback_confirmed).toBe(false);
    expect(sent().description).toMatch(/CALLBACK UNCONFIRMED/);
    expect(sent().callData.transcript).toMatch(/CALLBACK UNCONFIRMED/);
  });
  it('an urgent eye symptom is never held for it', async () => {
    const s = sid();
    const urgent = { callback_confirmed: undefined, request_description: 'about my bill, but I suddenly cannot see out of my right eye since this morning' };
    let res = await bill(s, urgent);
    if (!res.success && res.missingFields?.includes('callback_confirmed')) throw new Error('held for the callback');
    if (!res.success) res = await bill(s, { ...urgent, request_description: urgent.request_description + ', it started today' });
    expect(res.success).toBe(true);
    expect(sent(createTicketDurable.mock.calls.length - 1)).toMatchObject({ departmentId: 8, priority: 'urgent' });
  });
});

describe('v312 fix 3: a side effect is never left only in the unstaffed Research queue', () => {
  const SIDE = 'Since the study injection my eye has been itchy and swollen';
  const filed = () => createTicketDurable.mock.calls.map((c) => c[0] as Record<string, any>);

  it('files Research (11/225 urgent) AND an urgent After Hours alert (8/34/159)', async () => {
    const res = await research(sid(), { request_description: SIDE, side_effect: true });
    expect(res.success).toBe(true);
    const [alert, main] = filed();
    expect(alert).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    expect(alert.idempotencyKey).toMatch(/-research-alert$/);
    expect(main).toMatchObject({ departmentId: 11, requestReasonId: 225, priority: 'urgent' });
    expect(main.idempotencyKey).not.toBe(alert.idempotencyKey);
    expect(res.alerted_after_hours).toBe(true);
  });
  it('an early hang-up: no role, no confirmation, no study, no best time — still filed, flagged', async () => {
    const res = await research(sid(), {
      request_description: SIDE, caller_role: undefined, callback_confirmed: undefined,
      study_or_condition: '', best_time: '', date_of_birth: '', callback_number: '', caller_phone: '5555550100',
    });
    expect(res.success).toBe(true);
    expect(filed()).toHaveLength(2);
    expect(filed()[1].description).toMatch(/CALLBACK UNCONFIRMED/);
    expect(res.callback_confirmed).toBe(false);
  });
  it('a bad callback number that falls back to caller ID is never reported as confirmed (Codex, v312)', async () => {
    const res = await research(sid(), {
      request_description: SIDE, callback_number: '555', callback_confirmed: true, caller_phone: '5555550100',
    });
    expect(res.success).toBe(true);
    expect(res.callback_confirmed).toBe(false);
    expect(filed()[1].description).toMatch(/CALLBACK UNCONFIRMED/);
    expect(filed()[1].description).not.toMatch(/confirmed with the caller/);
  });
  it('no number given and caller ID withheld: still files both tickets, number marked unavailable', async () => {
    const res = await research(sid(), {
      request_description: SIDE, caller_role: undefined, callback_confirmed: undefined,
      study_or_condition: '', best_time: '', date_of_birth: '', callback_number: '', caller_phone: '',
    });
    expect(res.success).toBe(true);
    expect(filed()).toHaveLength(2);
    expect(filed().map((t: any) => t.patientPhone)).toEqual(['n/a', 'n/a']);
    expect(filed()[1].description).toMatch(/CALLBACK NUMBER UNAVAILABLE/);
    expect(res.callback_unavailable).toBe(true);
  });
  it('a side effect that mentions blood in the eye is filed at once, never held for a severity question (Codex, v312)', async () => {
    const res = await research(sid(), {
      request_description: 'Since the study injection there is blood in my eye.',
      callback_confirmed: true,
    });
    expect(res.success).toBe(true);
    expect(filed()).toHaveLength(2);
    expect(filed().map((t: any) => t.departmentId).sort((a: number, b: number) => a - b)).toEqual([8, 11]);
  });
  it('an ordinary research message files once, in Research only', async () => {
    await research(sid());
    expect(filed()).toHaveLength(1);
    expect(filed()[0].departmentId).toBe(11);
  });
});
