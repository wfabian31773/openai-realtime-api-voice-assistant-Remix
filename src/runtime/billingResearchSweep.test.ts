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
