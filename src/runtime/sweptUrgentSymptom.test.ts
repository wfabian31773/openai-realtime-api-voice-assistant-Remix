/**
 * ai-bridge #124 (VA-94247) at teardown: a call the sweep files whose caller
 * lines name an urgent symptom goes where the live filing tools send it,
 * After Hours, department 8, type 34, reason 159, priority urgent (Wayne
 * 2026-12-06). Unclear timing files as before (nobody is left to ask), and
 * so do redness alone and over-time worsening. Synthetic transcripts; no PHI.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildSweptTicket,
  decideSweep,
  sweptUrgentSymptom,
  SWEPT_URGENT_SYMPTOM_NOTE,
  type SweepInput,
} from './requestSweep';
import { runRequestSweep, type SweepFiler } from './sweepRunner';
import { resetDraftedRequests } from '../tools/draftedRequest';
import { resetVerifiedIdentities, rememberVerifiedIdentity } from '../tools/verifiedIdentity';
import type { VoiceCallRecord } from './mediaStreamBridge';

const SID = 'CA00000000000000000000000000700001';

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

describe('an urgent symptom at teardown files to After Hours, urgent', () => {
  it.each(['surgery', 'optical', 'tech'])("%s: VA-94247's shape", (slug) => {
    const t = swept(base(slug, 'It is two days after my injection.', 'My eyes are too irritated to open.'));
    expect(t).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent' });
    // Department 8 routes by neither office nor surgeon.
    expect(t.routingAskExhausted).toBeUndefined();
    // Who and how to reach them, carried as on any swept ticket.
    expect(t).toMatchObject({ patientFirstName: 'Synthia', patientLastName: 'Example', patientPhone: '5555550142' });
    // Staff side only; the description is still never the caller's words.
    expect(t.staffNote).toContain(SWEPT_URGENT_SYMPTOM_NOTE);
    expect(t.description).not.toMatch(/irritated|injection/i);
  });

  it('a records-lane caller with an urgent symptom and no records request', () => {
    expect(swept(base('records', 'My eye is swollen shut since yesterday.'))).toMatchObject({ departmentId: 8, priority: 'urgent' });
  });
});

describe('everything else files as today', () => {
  it.each([
    ['surgery', 'redness only', 'My eye has been red since the surgery, no pain, no vision change.', 2],
    ['tech', 'gradual', 'My vision has been getting worse over the months, I need my drops refilled.', 3],
    // Nobody is left to ask sudden or gradual.
    ['optical', 'unclear timing', 'My vision is worse in my left eye.', 1],
    // A records request is never judged urgent (operator ruling 2026-11-09).
    ['records', 'a records request naming a condition', 'I am requesting my records for my retinal detachment repair.', 16],
  ])('%s, %s', (slug, _label, said, departmentId) => {
    const t = swept(base(slug, said));
    expect(t.departmentId).toBe(departmentId);
    expect(t.priority).toBe('high');
    expect(t.staffNote).not.toContain(SWEPT_URGENT_SYMPTOM_NOTE);
    expect(sweptUrgentSymptom({ slug, transcript: base(slug, said).transcript })).toBe(false);
  });
});

describe('the runner files it through the outbox shape with the triple', () => {
  it('runRequestSweep posts department 8, reason 159, urgent', async () => {
    rememberVerifiedIdentity(SID, { firstName: 'Synthia', lastName: 'Example', certain: true });
    const calls: Parameters<SweepFiler>[0][] = [];
    const file: SweepFiler = async (t) => {
      calls.push(t);
      return { success: true, ticketNumber: 'VA-SYN-9' };
    };
    const out = await runRequestSweep(
      {
        callSid: SID,
        slug: 'surgery',
        callerPhone: '5555550142',
        dialedNumber: '+15555550199',
        outcome: 'caller_hangup',
        transcript: base('surgery', 'Since the surgery my vision suddenly went dark in that eye.').transcript,
        toolEvents: [],
        agentTurns: 2,
        interruptions: 0,
        startedAtMs: 0,
        endedAtMs: 60_000,
      } as unknown as VoiceCallRecord,
      file,
    );
    expect(out.filed).toBe(true);
    expect(calls[0]).toMatchObject({ departmentId: 8, requestTypeId: 34, requestReasonId: 159, priority: 'urgent', idempotencyKey: `call-${SID}` });
  });
});
