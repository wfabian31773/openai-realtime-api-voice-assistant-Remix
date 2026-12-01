/**
 * v284: THE AFTER-HOURS FUNNEL ON THE REAL AGENT, AND THE ER ADVICE.
 *
 * Operator ruling 2026-11-30 (gate options a to f): floaters alone, blood
 * alone, a minor post-op symptom and pain the caller never called severe are
 * not provider pages. Each refusal files URGENT for the After Hours team with
 * a staff note and hands the agent ONE question; the caller's answer earns
 * ONE second pass (`callerWasAsked`) on which a "yes" relayed by the model
 * rings.
 *
 * Operator, 2026-12-01: "For truly severe eye pain, ring the on-call doctor
 * AND tell the caller to go to the ER if it gets worse." Read from the
 * caller's own words, never the model's paraphrase.
 *
 * The tool is invoked the way the SDK invokes it. Synthetic callers only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
process.env.OPENAI_API_KEY ||= 'test-unused';

const h = vi.hoisted(() => ({
  submitSimplifiedTicket: vi.fn(async (_p: Record<string, unknown>) => ({
    success: true,
    ticketNumber: 'VA-FUNNEL',
    message: 'VA-FUNNEL',
  })),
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

const {
  createNoIvrAgent,
  erAdvisoryFor,
  ER_ADVICE_AFTER_A_FAILED_HANDOFF,
  isFunnelRefusal,
  REFUSED_ESCALATION_WHY,
  refusedEscalationNote,
  refusedEscalationResult,
  takeFunnelSecondPass,
  noteFunnelRefusal,
  resetFunnelStateForTests,
} = await import('./noIvrAgent');
const { resetGateAttempts } = await import('../tools/gateAttempts');
const { recordCallerSpeech, releaseCallerSpeech, corroborate } = await import('../services/symptomCorroboration');

let n = 0;
const freshSid = () => `CA${(0xf0000 + ++n).toString(16).padStart(32, '0')}`;

async function agentFor(callSid: string, handoffImpl?: () => Promise<void>) {
  const handoff = vi.fn(handoffImpl ?? (async () => {}));
  const callId = `call-${callSid}`;
  const agent = await createNoIvrAgent(handoff, { callId, callSid, callerPhone: '5551230000' } as any);
  const tool = agent.tools.find((x: any) => x.name === 'escalate_to_human') as any;
  const escalate = async (args: Record<string, unknown>) => {
    const raw = await tool.invoke({}, JSON.stringify(args));
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const caller = (line: string) => recordCallerSpeech(callId, line);
  return { handoff, escalate, caller, callId };
}

/** Name and date of birth given, so the VA-76222 identity ask stands aside. */
const WHO = {
  caller_type: 'patient_urgent_medical',
  patient_first_name: 'Testa',
  patient_last_name: 'Example',
  patient_dob: '01/02/1960',
};

beforeEach(() => {
  resetGateAttempts();
  resetFunnelStateForTests();
  h.submitSimplifiedTicket.mockClear();
});

describe('the four funnel codes on the agent', () => {
  it('each code is a funnel code with its own reason and staff note', () => {
    for (const code of ['floaters_only', 'blood_only', 'post_op_minor_symptom', 'symptom_not_severe'] as const) {
      expect(isFunnelRefusal(code)).toBe(true);
      expect(REFUSED_ESCALATION_WHY[code]).toMatch(/URGENT for the After Hours team/);
      expect(refusedEscalationNote(code)).toMatch(new RegExp(`NOT SANCTIONED \\(${code}\\)`));
      expect(refusedEscalationNote(code)).toMatch(/one follow-up question/);
    }
    expect(isFunnelRefusal('administrative_request')).toBe(false);
  });

  const cases: Array<[string, string, string, RegExp]> = [
    ['floaters_only', 'I am seeing some new floaters', 'new floaters in the right eye', /flashes of light/],
    ['blood_only', 'there is blood in the white of my eye', 'blood in the white of the eye', /Was there an injury/],
    ['post_op_minor_symptom', 'I had surgery yesterday and the eye is a little red', 'had cataract surgery yesterday, eye is a little red', /Since the surgery/],
    ['symptom_not_severe', 'my eye hurts', 'eye pain', /mild, moderate or severe/],
  ];
  for (const [code, said, reason, question] of cases) {
    it(`${code}: nothing rings, the ticket files URGENT to After Hours, one question`, async () => {
      const { handoff, escalate, caller } = await agentFor(freshSid());
      caller(said);
      const r = await escalate({ ...WHO, reason });
      expect(handoff).not.toHaveBeenCalled();
      expect(r.refused).toBe(code);
      expect(r.ticket_filed).toBe(true);
      expect(h.submitSimplifiedTicket).toHaveBeenCalledTimes(1);
      const p = h.submitSimplifiedTicket.mock.calls[0][0];
      expect(p.departmentId).toBe(8);
      expect(p.priority).toBe('urgent');
      expect(p.additionalDetails).toMatch(new RegExp(`NOT SANCTIONED \\(${code}\\)`));
      expect(r.message).toMatch(question);
      expect(r.message).toMatch(/Ask exactly that ONE question/);
      expect(r.message).toMatch(/escalate_to_human once more/);
      expect(r.message).not.toMatch(/I('| wi)ll connect you|transferring you/i);
    });
  }
});

describe('the one second pass', () => {
  it('the caller answers the question with a yes and the relay rings, without the ER advice', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('my eye hurts');
    const first = await escalate({ ...WHO, reason: 'eye pain' });
    expect(first.refused).toBe('symptom_not_severe');
    caller('Yes.');
    const second = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(second.success).toBe(true);
    expect(handoff).toHaveBeenCalledTimes(1);
    // "Yes." is not the caller's own word for severe, so no ER advice.
    expect(second.erAdvice).toBeUndefined();
  });

  it('is not earned when the caller has not spoken since the refusal', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('my eye hurts');
    await escalate({ ...WHO, reason: 'eye pain' });
    const again = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(again.refused).toBe('symptom_not_severe');
    expect(handoff).not.toHaveBeenCalled();
  });

  it('is spent once: after a "no", a later yes is not trusted and the question is not asked again', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('my eye hurts');
    await escalate({ ...WHO, reason: 'eye pain' });
    caller('no, it is mild');
    const second = await escalate({ ...WHO, reason: 'mild eye pain' });
    expect(second.refused).toBe('symptom_not_severe');
    expect(second.message).toMatch(/already been asked the follow-up question/);
    caller('Yes.');
    const third = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(third.refused).toBe('symptom_not_severe');
    expect(handoff).not.toHaveBeenCalled();
  });

  it('the duplicate guard still holds after a sanctioned second pass', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('my eye hurts');
    await escalate({ ...WHO, reason: 'eye pain' });
    caller('Yes.');
    expect((await escalate({ ...WHO, reason: 'severe eye pain' })).success).toBe(true);
    const dup = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(dup.success).toBe(false);
    expect(dup.message).toMatch(/already transferred/);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('a second pass paused by the identity ask is still the second pass after it', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('my eye hurts');
    await escalate({ caller_type: 'patient_urgent_medical', reason: 'eye pain' });
    caller('Yes.');
    const asked = await escalate({ caller_type: 'patient_urgent_medical', reason: 'severe eye pain' });
    expect(asked.need_identity).toBe(true);
    caller('Testa Example, January second 1960');
    const rang = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(rang.success).toBe(true);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('the pass helpers: earned by a new caller line, spent once', () => {
    noteFunnelRefusal('call-helper', ['a']);
    expect(takeFunnelSecondPass('call-helper', ['a'])).toBe(false);
    expect(takeFunnelSecondPass('call-helper', ['a', 'b'])).toBe(true);
    expect(takeFunnelSecondPass('call-helper', ['a', 'b', 'c'])).toBe(false);
    expect(takeFunnelSecondPass('call-never-refused', ['a', 'b'])).toBe(false);
  });
});

describe('the ER advice for severe pain in the caller\'s own words', () => {
  it.each([
    "My left eye is hurting and lots of water is coming out and I can't keep my eye open in the light.",
    "My eye hurts and I can't stand the light.",
    "My eye hurts and I can't tolerate the light.",
    'Me duele el ojo y no aguanto la claridad.',
    'Me duele el ojo y no aguanto la luz.',
    'Me duele el ojo y me molesta mucho la luz.',
    'Me empezó a doler el ojo y no aguanto la claridad.',
    'me empezó a doler el ojo izquierdo y tengo un dolor que no aguanto, no aguanto ver la claridad',
    'Tengo un dolor en el ojo que no lo aguanto.',
    'Tengo un dolor en el ojo que no soporto.',
    'Much pain in eye.',
    'a lot of pain in my eye',
    'my eye hurts a lot',
  ])('the replay severity phrases also receive ER advice: %s', (callerWords) => {
    const callId = 'synthetic-v284-replay-er-advice';
    try {
      recordCallerSpeech(callId, callerWords);
      const c = corroborate(callId, 'severe eye pain and light sensitivity');
      expect(c.severityStated).toBe(true);
      expect(erAdvisoryFor(c, callerWords)).toMatch(/nearest emergency room/);
    } finally {
      releaseCallerSpeech(callId);
    }
  });

  it('replay severity phrases only in the agent paraphrase never earn ER advice', () => {
    const callId = 'synthetic-v284-agent-only-er-advice';
    const callerWords = 'I need an appointment';
    try {
      recordCallerSpeech(callId, callerWords);
      for (const claim of [
        'Severe eye pain with photophobia; cannot tolerate the light.',
        'Intolerable eye pain: no aguanto, no lo aguanto, no soporto.',
        'Much pain in eye.',
      ]) {
        expect(erAdvisoryFor(corroborate(callId, claim), callerWords)).toBeNull();
      }
    } finally {
      releaseCallerSpeech(callId);
    }
  });

  it('speaks the ER advice BEFORE the transfer, then rings on the next pass (#543 Codex P1)', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('the pain in my eye is severe, it came on all of a sudden');
    const first = await escalate({ ...WHO, reason: 'severe sudden eye pain' });
    // Nothing dialled yet: a successful handoff ends the media stream, so the
    // advice has to be heard first.
    expect(handoff).not.toHaveBeenCalled();
    expect(first.success).toBe(false);
    expect(first.er_advice_first).toBe(true);
    expect(first.erAdvice).toBe(true);
    expect(first.message).toMatch(/reaching the on-call doctor now/);
    expect(first.message).toMatch(/nearest emergency room/);
    expect(first.message).toMatch(/911/);
    expect(first.message).toMatch(/in the caller's\s+language/i);
    expect(first.message).toMatch(/call escalate_to_human again/);
    const second = await escalate({ ...WHO, reason: 'severe sudden eye pain' });
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(second.success).toBe(true);
    expect(second.erAdvice).toBe(true);
    expect(second.message).not.toMatch(/nearest emergency room/);
    // And only once: a third pass is the duplicate guard, not another advice.
    const third = await escalate({ ...WHO, reason: 'severe sudden eye pain' });
    expect(third.success).toBe(false);
    expect(third.er_advice_first).toBeUndefined();
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('Spanish: "dolor muy fuerte" gets the advice too, before the transfer', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('tengo un dolor muy fuerte en el ojo');
    const first = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(first.er_advice_first).toBe(true);
    const second = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(second.success).toBe(true);
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('no severe pain in the caller\'s words: no advice step, the first pass transfers', async () => {
    const { handoff, escalate, caller } = await agentFor(freshSid());
    caller('a chemical splashed in my eye');
    const r = await escalate({ ...WHO, reason: 'chemical splash to the eye' });
    expect(r.er_advice_first).toBeUndefined();
    expect(handoff).toHaveBeenCalledTimes(1);
  });

  it('a failed dial after the advice keeps its directive and repeats the ER advice without saying the doctor is reached', async () => {
    const { escalate, caller } = await agentFor(freshSid(), async () => {
      throw new Error('handoff_failed:NO_ANSWER');
    });
    caller('my eye pain is unbearable');
    const first = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(first.er_advice_first).toBe(true);
    const r = await escalate({ ...WHO, reason: 'severe eye pain' });
    expect(r.handoffFailed).toBe(true);
    expect(r.erAdvice).toBe(true);
    expect(r.message).toContain(ER_ADVICE_AFTER_A_FAILED_HANDOFF);
    expect(r.message).not.toMatch(/being reached now/);
  });

  it('erAdvisoryFor reads the caller, never the model', () => {
    recordCallerSpeech('call-er-1', 'my eye hurts');
    expect(erAdvisoryFor(corroborate('call-er-1', 'severe eye pain'), 'my eye hurts')).toBeNull();
    recordCallerSpeech('call-er-2', "my eye hurts but it's not severe");
    expect(erAdvisoryFor(corroborate('call-er-2', 'eye pain'), "my eye hurts but it's not severe")).toBeNull();
    recordCallerSpeech('call-er-3', 'no pain, but my vision went dark suddenly');
    expect(erAdvisoryFor(corroborate('call-er-3', 'vision loss'), 'no pain, but my vision went dark suddenly')).toBeNull();
    recordCallerSpeech('call-er-4', 'sharp stabbing pain in my eye');
    expect(erAdvisoryFor(corroborate('call-er-4', 'eye pain'), 'sharp stabbing pain in my eye')).toMatch(/emergency room/);
    expect(erAdvisoryFor(undefined, 'severe pain')).toBeNull();
  });

  it('both after-hours prompt bodies gloss case 3 with the funnel and the ER advice', async () => {
    for (const pipeline of ['runtime', undefined]) {
      const sid = freshSid();
      const agent = await createNoIvrAgent(vi.fn(async () => {}), {
        callId: `call-${sid}`, callSid: sid, callerPhone: '5551230000', ...(pipeline ? { pipeline } : {}),
      } as any);
      const text = String(agent.instructions).replace(/\s+/g, ' ');
      expect(text, String(pipeline)).toMatch(/Floaters alone, blood with(out| no) pain or vision change/);
      expect(text, String(pipeline)).toMatch(/pain the caller did not call severe: still\s+call it; it gives ONE question, a yes calls it again/);
      expect(text, String(pipeline)).toMatch(/Severe\s+pain: transfer plus the (tool's )?ER advice/);
    }
  });

  it('a funnel refusal result after the spent pass tells the model not to ask again', () => {
    const r = refusedEscalationResult({
      code: 'floaters_only',
      filed: { ok: true, ticketNumber: 'VA-1' },
      number: 'callerId',
      directive: 'Ask ONE question: "x?"',
      secondPassSpent: true,
    });
    expect(r.message).toMatch(/do NOT ask it again/);
    expect(r.message).not.toMatch(/Ask exactly that ONE question/);
  });
});
