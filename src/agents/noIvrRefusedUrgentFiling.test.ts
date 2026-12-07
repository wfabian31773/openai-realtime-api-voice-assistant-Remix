/**
 * A REFUSED ESCALATION THAT NAMES A LISTED URGENT SYMPTOM FILES URGENT TO
 * AFTER HOURS, WHATEVER THE REFUSAL CODE (Wayne, 2026-12-06).
 *
 * VA-94251 was refused, filed with only a classifier hint, and the server's
 * keywords put it in scheduling. Now the filer sends department 8, priority
 * urgent and the category's type-34 pair (never 159: submit-ticket refuses a
 * hinted 159). Text with nothing listed, and a vision change told as gradual,
 * files exactly as before.
 *
 * The gate's verdict is forced here so every refusal code reaches the filer
 * with the same text; the real gate is used in noIvrRefusedEscalationFiles.
 * Synthetic phrases only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pastTheIdentityAsk } from './testSupport/pastTheIdentityAsk';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({
    success: true,
    ticketNumber: 'VA-TEST',
    message: 'VA-TEST',
  })),
  code: 'administrative_request' as string,
}));

vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: {} }));
vi.mock('../services/syncAgentService', () => ({
  SyncAgentService: {
    submitSimplifiedTicket: (p: Record<string, unknown>) => h.submitSimplifiedTicket(p),
    checkOpenTickets: async () => [],
    requiresCallback: () => true,
  },
}));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: {
    lookupByPhone: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 }),
    lookupByNameAndDOB: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 }),
  },
}));
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));
vi.mock('../services/afterHoursEscalationGate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/afterHoursEscalationGate')>()),
  judgeEscalation: () => ({ allowed: false, code: h.code, directive: 'synthetic directive' }),
}));

const { createNoIvrAgent, urgentRefusalFiling, resetFunnelStateForTests } = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');
const { URGENT_CATEGORIES } = await import('../config/urgentSymptomList');
const { POST_PROCEDURE_REQUEST } = await import('../services/afterHoursRouting');
const { classifyAfterHoursRequest } = await import('../tools/afterHoursTaxonomy');

let n = 0;
const freshSid = () => `CA${(0xa2000 + ++n).toString(16).padStart(32, '0')}`;

async function fileRefusal(code: string, reason: string) {
  h.code = code;
  h.submitSimplifiedTicket.mockClear();
  const sid = freshSid();
  const agent: any = await createNoIvrAgent(vi.fn(async () => {}), { callId: `call-${sid}`, callSid: sid, callerPhone: '5551234567' } as any);
  const t = agent.tools.find((x: any) => x.name === 'escalate_to_human');
  const raw = await pastTheIdentityAsk(() =>
    t.invoke(
      {},
      JSON.stringify({
        reason,
        caller_type: 'patient_urgent_medical',
        patient_first_name: 'Dana',
        patient_last_name: 'Example',
        patient_dob: '01/04/1958',
      }),
    ),
  );
  const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
  expect(r.refused, reason).toBe(code);
  expect(h.submitSimplifiedTicket, reason).toHaveBeenCalledTimes(1);
  return h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
}

/** Every code the filer can see (records_request never files from the refusal). */
const CODES = [
  'administrative_request',
  'communication_failure',
  'symptoms_not_stated_by_caller',
  'provider_not_stated_by_caller',
  'post_op_medication',
  'floaters_only',
  'blood_only',
  'post_op_minor_symptom',
  'symptom_not_severe',
] as const;
const FUNNEL_OR_POST_OP = new Set(['post_op_medication', 'floaters_only', 'blood_only', 'post_op_minor_symptom', 'symptom_not_severe']);

/** One plain instance of a phrase: the first alternative of each group, gaps empty, stems at the base. */
const firstExample = (phrase: string) =>
  phrase
    .replace(/\(([^)|]+)[^)]*\)/g, '$1')
    .replace(/(^|\s)\*\d(?=\s)/g, '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** One synthetic reason per category, generated from the list, with a scheduling ask beside it. */
const ACUTE = URGENT_CATEGORIES.map((c) => ({
  id: c.id,
  reasonId: c.reason.requestReasonId,
  text:
    (c.kind === 'afterProcedure' ? 'had cataract surgery yesterday, now ' : 'caller reports ') +
    `${firstExample(c.phrases[0])}, also wants the appointment moved`,
}));

const NOT_URGENT = [
  'caller wants to reschedule the appointment for next week',
  'redness only, the eye is red, wants an appointment',
  'had cataract surgery last week, post-op redness, no vision loss',
  "can't see well without my glasses, wants to know when they will be ready",
  'blurry vision, wants an appointment',
  // Wayne 2026-12-06: over time, with an appointment ask, is routine.
  'my vision has been getting worse, I want an appointment',
  'vision loss over the past few months, wants an appointment',
];

beforeEach(() => {
  resetGateAttempts();
  resetFunnelStateForTests();
  h.submitSimplifiedTicket.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST', message: 'VA-TEST' } as any);
});

describe('a listed urgent symptom files URGENT to After Hours, for every refusal code', () => {
  for (const code of CODES) {
    for (const a of ACUTE) {
      it(`${code}: ${a.id}`, async () => {
        const p = await fileRefusal(code, a.text);
        expect(p.departmentId).toBe(8);
        expect(p.priority).toBe('urgent');
        expect(p.suggestedUrgent).toBe(true);
        expect(p.suggestedRequestTypeId).toBe(34);
        expect(p.suggestedRequestReasonId).toBe(a.reasonId);
        expect(p.suggestedRequestReasonId, '159 is refused as a hint on submit-ticket').not.toBe(159);
      });
    }
  }

  it('VA-94251 shape: a sudden vision drop beside an appointment ask is not filed as scheduling', async () => {
    const p = await fileRefusal('administrative_request', 'possible sudden vision decrease, wants appointment moved');
    expect(p).toMatchObject({ departmentId: 8, priority: 'urgent', suggestedRequestTypeId: 34, suggestedRequestReasonId: 161, suggestedUrgent: true });
  });

  it('the words the old gate missed: too irritated to open, swollen shut, vision suddenly dropped', async () => {
    for (const [reason, reasonId] of [
      ['eyes too irritated to open, wants to cancel tomorrow', 163],
      ['eye swollen shut, wants the appointment moved', 163],
      ['vision suddenly dropped, wants to confirm the appointment', 161],
    ] as const) {
      const p = await fileRefusal('administrative_request', reason);
      expect(p, reason).toMatchObject({ departmentId: 8, priority: 'urgent', suggestedRequestReasonId: reasonId });
    }
  });
});

describe("symptoms_not_stated_by_caller reads the caller's words when they were heard (review E 15)", () => {
  it("the caller's listed symptom decides, not the model's text", async () => {
    const { recordCallerSpeech, releaseCallerSpeech } = await import('../services/symptomCorroboration');
    h.code = 'symptoms_not_stated_by_caller';
    h.submitSimplifiedTicket.mockClear();
    const sid = freshSid();
    // Keyed by the OpenAI call id, as the SIP core records it.
    recordCallerSpeech(`call-${sid}`, 'my eye is swollen shut since last night');
    try {
      const agent: any = await createNoIvrAgent(vi.fn(async () => {}), { callId: `call-${sid}`, callSid: sid, callerPhone: '5551234567' } as any);
      const t = agent.tools.find((x: any) => x.name === 'escalate_to_human');
      await pastTheIdentityAsk(() =>
        t.invoke({}, JSON.stringify({
          reason: 'caller wants a callback about the bill',
          caller_type: 'patient_urgent_medical',
          patient_first_name: 'Dana',
          patient_last_name: 'Example',
          patient_dob: '01/04/1958',
        })),
      );
      const p = h.submitSimplifiedTicket.mock.calls[0][0] as Record<string, unknown>;
      expect(p).toMatchObject({ departmentId: 8, priority: 'urgent', suggestedRequestTypeId: 34, suggestedRequestReasonId: 163 });
    } finally {
      releaseCallerSpeech(`call-${sid}`);
    }
  });
});

describe('nothing listed, or told as gradual: the payload is what it was', () => {
  for (const code of CODES) {
    for (const reason of NOT_URGENT) {
      it(`${code}: ${reason}`, async () => {
        const p = await fileRefusal(code, reason);
        expect(p.suggestedRequestReasonId).not.toBe(159);
        if (!FUNNEL_OR_POST_OP.has(code)) {
          expect(p.departmentId).toBeUndefined();
          expect(p.priority).toBeUndefined();
          // The classifier hint on what was filed, as before; no more.
          const hint = classifyAfterHoursRequest(String(p.reasonForCalling));
          expect(p.suggestedRequestReasonId).toBe(hint.isCatchAll ? undefined : hint.classification.requestReasonId);
        } else {
          // These routes already filed urgent to After Hours, with their own hint.
          expect(p.departmentId).toBe(8);
          expect(p.priority).toBe('urgent');
          if (code === 'post_op_medication' || code === 'post_op_minor_symptom') {
            expect(p.suggestedRequestTypeId).toBe(POST_PROCEDURE_REQUEST.requestTypeId);
            expect(p.suggestedRequestReasonId).toBe(POST_PROCEDURE_REQUEST.requestReasonId);
          }
        }
      });
    }
  }
});

describe('urgentRefusalFiling, as a pure function', () => {
  it('null for routine, redness alone, and gradual vision with nothing else listed', () => {
    for (const reason of NOT_URGENT) expect(urgentRefusalFiling(reason), reason).toBeNull();
  });

  it('gradual vision beside another listed category still files urgent, on that category', () => {
    expect(urgentRefusalFiling('vision loss over the past few months, and a chemical splash tonight')).toMatchObject({
      suggestedRequestReasonId: 162,
    });
  });

  it('a sudden drop is urgent; over time is not', () => {
    expect(urgentRefusalFiling('sudden vision loss, wants an appointment')).toMatchObject({ suggestedRequestReasonId: 161 });
    expect(urgentRefusalFiling('vision loss slowly over months, wants an appointment')).toBeNull();
  });

  it('carries the reason name and never 159', () => {
    for (const a of ACUTE) {
      const f = urgentRefusalFiling(a.text);
      expect(f?.suggestedRequestReasonId, a.id).toBe(a.reasonId);
      expect(f?.suggestedRequestReason, a.id).toBeTruthy();
      expect(f?.suggestedRequestReasonId).not.toBe(159);
    }
  });
});
