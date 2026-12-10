/**
 * Wayne, 2026-12-10 (#577): a number the caller rejected is never filed as
 * patientPhone, on Billing and Research too (they run no read-back gate). The
 * request still files, with no number and a staff note. Synthetic calls only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';

const createTicketDurable = vi.fn(async (_payload: Record<string, unknown>) => ({
  success: true as const, ticketNumber: 'VA-90002', consolidated: false as boolean,
}));
vi.mock('../services/durableTicketFiling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/durableTicketFiling')>();
  return { ...actual, createTicketDurable };
});

const { runTool } = await import('./registry');
await import('./billingTools');
await import('./researchTools');
const { resetGateAttempts } = await import('./gateAttempts');
const { noteSpokenCallback, resetSpokenCallbacks } = await import('./spokenCallback');
const { PHONE_NOT_PROVIDED } = await import('./callbackConfirm');

let n = 0;
const sid = () => `CA${(++n + 0xbe1000).toString(16).padStart(32, '0')}`;
const sent = () => createTicketDurable.mock.calls[0][0] as Record<string, any>;
const REJECTED = ['AGENT: Is the number ending in 0100 the best one to reach you?', "CALLER: No, that's my old number."];

beforeEach(() => { createTicketDurable.mockClear(); resetGateAttempts(); resetSpokenCallbacks(); });

describe.each([
  ['file_billing_ticket', {
    first_name: 'Testpatient', last_name: 'Example', request_description: 'I got a bill for my copay but I already paid it at the visit',
    date_of_birth: 'March 17, 1973', date_of_service: 'November 3', amount: '80 dollars', caller_belief: 'already_paid', has_receipt: 'yes',
  }],
  ['file_research_ticket', {
    first_name: 'Testcaller', last_name: 'Example', caller_role: 'participant',
    request_description: 'I want to know if I am eligible for the glaucoma study', study_or_condition: 'glaucoma',
    best_time: 'mornings', date_of_birth: 'March 17, 1973',
  }],
] as const)('%s', (tool, args) => {
  it('files with no patientPhone and the staff note when the caller rejected the number', async () => {
    const s = sid();
    noteSpokenCallback(s, REJECTED);
    // The tool's own confirm ask first (its existing one-ask rule), then it files.
    let r = (await runTool(tool, { ...args, callback_number: '5555550100', callback_confirmed: false, call_sid: s })) as Record<string, unknown>;
    if (!r.success) r = (await runTool(tool, { ...args, callback_number: '5555550100', callback_confirmed: false, call_sid: s })) as Record<string, unknown>;
    expect(r.success, 'never dropped').toBe(true);
    expect(sent().patientPhone).toBe(PHONE_NOT_PROVIDED);
    expect(String(sent().callData?.transcript)).toContain('staff need to get a good callback number');
    expect(String(sent().callData?.transcript)).not.toContain('0100');
  });

  it('control: a number nobody rejected files as before', async () => {
    const s = sid();
    const r = (await runTool(tool, { ...args, callback_number: '5555550100', callback_confirmed: true, call_sid: s })) as Record<string, unknown>;
    expect(r.success).toBe(true);
    expect(String(sent().patientPhone)).toContain('5555550100');
  });
});
