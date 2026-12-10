/**
 * v305 at teardown: the Billing and Research lines' sweep keeps the in-call
 * rules (Codex, PR #570). Synthetic transcripts; no PHI.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { buildSweptTicket, decideSweep, type SweepInput } from './requestSweep';
import { resetDraftedRequests } from '../tools/draftedRequest';
import { resetVerifiedIdentities } from '../tools/verifiedIdentity';
import { SWEEP_FILES_WITHOUT_DOB } from '../config/surgeryIntakeRules';

const SID = 'CA00000000000000000000000000705001';
const base = (slug: string, ...callerSaid: string[]): SweepInput => ({
  callSid: SID,
  slug,
  callerPhone: '5555550142',
  transcript: callerSaid.flatMap((l) => ['AGENT: How can I help?', `CALLER: ${l}`]).join('\n'),
  toolEvents: [],
  ticketAlreadyFiled: false,
  verifiedName: { firstName: 'Synthia', lastName: 'Example' },
});
function swept(input: SweepInput) {
  const d = decideSweep(input);
  if (!d.file) throw new Error('fixture must be fileable');
  return buildSweptTicket(input, d);
}

beforeEach(() => {
  resetDraftedRequests();
  resetVerifiedIdentities();
});

describe('billing sweep', () => {
  it('never keeps a card number in the staff note or the description', () => {
    const t = swept({
      ...base('billing', 'I want to pay my bill with my card 4111 1111 1111 1111 please.'),
      draftedRequest: 'Wants to pay the bill with card 4111111111111111.',
    });
    expect(t.departmentId).toBe(4);
    expect(t.staffNote).not.toMatch(/4111/);
    expect(t.description).not.toMatch(/4111/);
    expect(t.staffNote).toMatch(/card number not taken/);
  });
  it('a price question files with the product department', () => {
    const t = swept({ ...base('billing', 'How much does a multifocal lens cost?'), draftedRequest: 'Asking how much a multifocal lens costs.' });
    expect(t.departmentId).toBe(2);
  });
});

describe('research sweep', () => {
  it('a side-effect report files urgent as 225', () => {
    const t = swept({
      ...base('research', 'Since the study injection I have had nausea and my eye feels strange.'),
      draftedRequest: 'Study participant reporting nausea since the study injection.',
    });
    expect(t).toMatchObject({ departmentId: 11, requestReasonId: 225, priority: 'urgent' });
    expect(t.staffNote).toMatch(/SIDE EFFECT REPORT/);
  });
  it('an ordinary message files high in Research', () => {
    const t = swept({ ...base('research', 'I am calling about joining the glaucoma study.'), draftedRequest: 'Wants to join the glaucoma study.' });
    expect(t).toMatchObject({ departmentId: 11, priority: 'high' });
  });
  it('files without a date of birth: the sweep cannot tell a sponsor from a patient', () => {
    expect(SWEEP_FILES_WITHOUT_DOB.research).toBe(true);
    expect(SWEEP_FILES_WITHOUT_DOB.billing).toBe(false);
  });
});

describe('codex round 2', () => {
  it('a billing price question with no drafted request routes on what the caller said', () => {
    const t = swept(base('billing', 'How much does a multifocal lens cost?'));
    expect(t.departmentId).toBe(2);
  });
});

describe('codex round 3', () => {
  it('an open ticket elsewhere never swallows a research side-effect report', () => {
    const input = {
      ...base('research', 'Since the study injection I have had nausea.'),
      toolEvents: [{ name: 'check_open_tickets', succeeded: true, foundOpenTicket: true }],
    } as SweepInput;
    expect(decideSweep(input).file).toBe(true);
  });
});

describe('codex round 4', () => {
  it('an open ticket elsewhere does not swallow a billing message at teardown', () => {
    const input = {
      ...base('billing', 'I got a statement and I already paid it at the visit.'),
      toolEvents: [{ name: 'check_open_tickets', succeeded: true, foundOpenTicket: true }],
    } as SweepInput;
    expect(decideSweep(input).file).toBe(true);
  });
  it('the other queue lines still treat a found open ticket as a status check', () => {
    const input = {
      ...base('optical', 'Checking on my glasses order.'),
      toolEvents: [{ name: 'check_open_tickets', succeeded: true, foundOpenTicket: true }],
    } as SweepInput;
    expect(decideSweep(input).file).toBe(false);
  });
  it('a reschedule swept on the Billing line leaves Billing, as in the call', () => {
    const t = swept({ ...base('billing', 'I need to reschedule my appointment next week.'), draftedRequest: 'Wants to reschedule the appointment next week to a later date.' });
    expect(t.departmentId).not.toBe(4);
  });
});

describe('v312 fix 3 at teardown: a side effect and an early hang-up', () => {
  it('a swept side-effect report is filed urgent in Research and alerts After Hours', async () => {
    const { runRequestSweep } = await import('./sweepRunner');
    const calls: any[] = [];
    const file = async (t: any) => { calls.push(t); return { success: true, ticketNumber: `VA-SYN-${calls.length}` }; };
    const out = await runRequestSweep(
      {
        callSid: SID, slug: 'research', callerPhone: '5555550142', dialedNumber: '+15555550199', outcome: 'caller_hangup',
        transcript: base('research', 'Since the study injection my eye is swollen and itchy.').transcript,
        toolEvents: [], agentTurns: 2, interruptions: 0, startedAtMs: 0, endedAtMs: 60_000,
      } as any,
      file as any,
    );
    expect(out.filed).toBe(true);
    expect(calls.map((t) => [t.departmentId, t.requestReasonId, t.priority])).toEqual([[8, 159, 'urgent'], [11, 225, 'urgent']]);
    expect(calls[0].idempotencyKey).toMatch(/-research-alert$/);
    expect(calls[0].idempotencyKey).not.toBe(calls[1].idempotencyKey);
  });
  it('a nameless call the agent already classified as a side effect (reason 225) is filed, even when the words miss the keywords', async () => {
    const { runRequestSweep } = await import('./sweepRunner');
    const calls: any[] = [];
    const file = async (t: any) => { calls.push(t); return { success: true, ticketNumber: `VA-SYN-${calls.length}` }; };
    const out = await runRequestSweep(
      {
        callSid: SID, slug: 'research', callerPhone: '5555550142', dialedNumber: '+15555550199', outcome: 'caller_hangup',
        transcript: base('research', 'My eye has felt strange since my last visit for the study.').transcript,
        toolEvents: [{ name: 'classify_research_request', succeeded: true, requestReasonId: 225 }], agentTurns: 2, interruptions: 0, startedAtMs: 0, endedAtMs: 60_000,
      } as any,
      file as any,
    );
    expect(out.filed).toBe(true);
    expect(calls.map((t) => [t.departmentId, t.requestReasonId, t.priority])).toEqual([[8, 159, 'urgent'], [11, 225, 'urgent']]);
  });
  it('an anonymous caller whose words miss the keywords but whom the request reader calls a side effect is filed (Codex, v312)', async () => {
    const { runRequestSweep } = await import('./sweepRunner');
    const calls: any[] = [];
    const file = async (t: any) => { calls.push(t); return { success: true, ticketNumber: `VA-SYN-${calls.length}` }; };
    const reader = async () => ({ request: 'Since the study injection my eye is swollen and itchy.', answeredOnTheCall: false });
    const out = await runRequestSweep(
      {
        callSid: SID, slug: 'research', callerPhone: '5555550142', dialedNumber: '+15555550199', outcome: 'caller_hangup',
        transcript: base('research', 'My eye has felt strange since my last visit for the study.').transcript,
        toolEvents: [], agentTurns: 2, interruptions: 0, startedAtMs: 0, endedAtMs: 60_000,
      } as any,
      file as any, undefined, undefined, reader as any,
    );
    expect(out.filed).toBe(true);
    expect(calls.map((t) => [t.departmentId, t.requestReasonId, t.priority])).toEqual([[8, 159, 'urgent'], [11, 225, 'urgent']]);
  });
  it('an earlier draft does not stop the recording reader from finding a side effect on an anonymous call (Codex, v312)', async () => {
    const { runRequestSweep } = await import('./sweepRunner');
    const calls: any[] = [];
    const file = async (t: any) => { calls.push(t); return { success: true, ticketNumber: `VA-SYN-${calls.length}` }; };
    const reader = async () => ({ request: 'Since the study injection my eye is swollen and itchy.', answeredOnTheCall: false });
    const out = await runRequestSweep(
      {
        callSid: SID, slug: 'research', callerPhone: '5555550142', dialedNumber: '+15555550199', outcome: 'caller_hangup',
        transcript: base('research', 'My eye has felt strange since my last visit for the study.').transcript,
        toolEvents: [{ name: 'classify_research_request', succeeded: false, draftedRequest: 'asks about an earlier visit' }],
        agentTurns: 2, interruptions: 0, startedAtMs: 0, endedAtMs: 60_000,
        toolPayloads: [],
      } as any,
      file as any, undefined, undefined, reader as any,
    );
    expect(out.filed).toBe(true);
    expect(calls.map((t) => [t.departmentId, t.requestReasonId, t.priority])).toEqual([[8, 159, 'urgent'], [11, 225, 'urgent']]);
  });
  it('an identified caller whose side effect only the reader recognises is filed even when the reader says it was answered (Codex, v312)', async () => {
    const { runRequestSweep } = await import('./sweepRunner');
    const calls: any[] = [];
    const file = async (t: any) => { calls.push(t); return { success: true, ticketNumber: `VA-SYN-${calls.length}` }; };
    const reader = async () => ({ request: 'Since the study injection my eye is swollen and itchy.', answeredOnTheCall: true });
    const { noteStatedNameFromArgs } = await import('../tools/statedName');
    noteStatedNameFromArgs('lookup_patient', { call_sid: SID, first_name: 'Synthia', last_name: 'Example' });
    const out = await runRequestSweep(
      {
        callSid: SID, slug: 'research', callerPhone: '5555550142', dialedNumber: '+15555550199', outcome: 'caller_hangup',
        transcript: base('research', 'My eye has felt strange since my last visit for the study.').transcript,
        toolEvents: [], agentTurns: 2, interruptions: 0, startedAtMs: 0, endedAtMs: 60_000,
      } as any,
      file as any, undefined, undefined, reader as any,
    );
    expect(out.filed).toBe(true);
    expect(calls.map((t) => [t.departmentId, t.requestReasonId, t.priority])).toEqual([[8, 159, 'urgent'], [11, 225, 'urgent']]);
  });
});
