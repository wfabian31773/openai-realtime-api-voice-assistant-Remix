/**
 * THE THREE CASES, AND THE EIGHTEEN THAT WERE NOT.
 *
 * Operator, 2026-08-15: "The only times it's supposed to fire is if it's
 * calling from a provider's office, if it's calling from a hospital, or if
 * it's a truly urgent situation with a patient. Not 'I need an urgent
 * appointment tomorrow because I need an eye checkup.' No. You know what
 * urgent is."
 *
 * Every REFUSED case below is a verbatim reason string from a real escalation
 * on the after-hours line in the 14 days to 08-15. Eleven of them connected a
 * live human. Every ALLOWED case is a real one that should have.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { describesAcuteEvent, judgeEscalation, withoutDeniedSymptoms } from './afterHoursEscalationGate';
import { corroborate, recordCallerSpeech, releaseCallerSpeech } from './symptomCorroboration';

const verdict = (reason: string, over: Record<string, unknown> = {}) =>
  judgeEscalation({ reason, ...over });

describe('v284 synthetic replay regressions — caller evidence, callerType undefined', () => {
  const callId = 'synthetic-v284-urgent-regressions';
  afterEach(() => releaseCallerSpeech(callId));

  function heard(lines: string[], reason: string) {
    for (const line of lines) recordCallerSpeech(callId, line);
    const corroboration = corroborate(callId, reason);
    return { corroboration, verdict: judgeEscalation({ reason, corroboration }) };
  }

  const severePainCases = [
    {
      label: '1: pain with photophobia',
      reason: 'Patient reports severe left eye pain, tearing and light sensitivity.',
      callers: [
        "My left eye is hurting and lots of water is coming out and I can't keep my eye open in the light.",
        "My eye hurts and I can't stand the light.",
        "My eye hurts and I can't tolerate the light.",
        'Me duele el ojo y no aguanto la claridad.',
        'Me duele el ojo y no aguanto la luz.',
        'Me duele el ojo y me molesta mucho la luz.',
        'Me empezó a doler el ojo y no aguanto la claridad.',
      ],
    },
    {
      label: '2: Spanish intolerable pain',
      reason: 'Patient reports severe eye pain and light sensitivity.',
      callers: [
        'me empezó a doler el ojo izquierdo y tengo un dolor que no aguanto, no aguanto ver la claridad',
        'Tengo un dolor en el ojo que no aguanto.',
        'Tengo un dolor en el ojo que no lo aguanto.',
        'Tengo un dolor en el ojo que no soporto.',
      ],
    },
    {
      label: '3: much pain',
      reason: 'Patient reports severe eye pain.',
      callers: ['Much pain in eye.', 'a lot of pain in my eye', 'my eye hurts a lot'],
    },
  ];

  for (const { label, reason, callers } of severePainCases) {
    it.each(callers)(`${label} rings: %s`, (caller) => {
      const result = heard([caller], reason);
      expect(result.corroboration.severityStated).toBe(true);
      expect(result.verdict).toEqual({ allowed: true, basis: 'acute_clinical' });
    });

    it(`${label}: an agent paraphrase alone still refuses`, () => {
      const result = heard(['I need an appointment'], reason);
      expect(result.corroboration.severityStated).toBe(false);
      expect(result.verdict).toMatchObject({ allowed: false, code: 'symptoms_not_stated_by_caller' });
    });
  }

  const emergencyReason = 'Patient reports severe eye pain and describes it as an eye emergency; advised to call for an appointment.';
  it.each([
    'me dijeron que llamara hoy para darme la cita porque tengo una emergencia en mi ojo',
    'Tengo una emergencia del ojo y necesito una cita.',
    'I need an appointment because I have an emergency in my eye.',
    'I have an eye emergency and need an appointment.',
  ])('4: a caller-stated eye emergency rings despite scheduling: %s', (caller) => {
    expect(heard([caller], emergencyReason).verdict).toEqual({ allowed: true, basis: 'acute_clinical' });
  });

  it('4: an eye emergency only in the agent paraphrase still refuses', () => {
    expect(heard(['I need an appointment'], emergencyReason).verdict)
      .toMatchObject({ allowed: false, code: 'symptoms_not_stated_by_caller' });
  });

  const surgeonReason = 'Post-operative vision concern after cataract surgery with Dr. X, MD.';
  it('5: caller-stated post-op foggy vision rings when the reason names the surgeon', () => {
    const result = heard(['Problem after surgery.', 'Extremely foggy vision in eye that was operated on.'], surgeonReason);
    expect(result.corroboration.providerStated).toBe(false);
    expect(result.corroboration.symptomStated).toBe(true);
    expect(result.verdict).toEqual({ allowed: true, basis: 'acute_clinical' });
  });

  it('5: the operated-eye wording also works without a separate surgery turn', () => {
    expect(heard(['Extremely foggy vision in eye that was operated on.'], surgeonReason).verdict)
      .toEqual({ allowed: true, basis: 'acute_clinical' });
  });

  it('5: post-op vision concern and a surgeon only in the agent paraphrase still refuses', () => {
    expect(heard(['I need an appointment'], surgeonReason).verdict)
      .toMatchObject({ allowed: false, code: 'provider_not_stated_by_caller' });
  });

  const rescheduleReason = 'Worsening vision after recent cataract surgery; requesting to reschedule.';
  it('6: caller-stated worse vision after surgery rings despite a cancellation and reschedule', () => {
    expect(heard([
      'I need to cancel because of the rain. My vision is not good.',
      'I need the appointment because my vision is worse after the cataract surgery.',
    ], rescheduleReason).verdict).toEqual({ allowed: true, basis: 'acute_clinical' });
  });

  it('6: worsening post-op vision only in the agent paraphrase still refuses', () => {
    expect(heard(['I need an appointment'], rescheduleReason).verdict)
      .toMatchObject({ allowed: false, code: 'symptoms_not_stated_by_caller' });
  });

  it('an eye emergency only in the agent reason cannot override scheduling', () => {
    expect(heard(['I need an appointment'], 'Eye emergency; requesting an appointment.').verdict)
      .toMatchObject({ allowed: false, code: 'administrative_request' });
  });

  it('a negated eye emergency cannot override scheduling', () => {
    expect(heard(['It is not an eye emergency. I need an appointment.'], 'Eye emergency; requesting an appointment.').verdict)
      .toMatchObject({ allowed: false, code: 'administrative_request' });
  });

  it('a Spanish denial of an eye emergency cannot override scheduling', () => {
    expect(heard(['No tengo una emergencia en mi ojo. Necesito una cita.'], 'Eye emergency; requesting an appointment.').verdict)
      .toMatchObject({ allowed: false, code: 'administrative_request' });
  });

  it('post-op scheduling without a caller-stated vision change stays administrative', () => {
    expect(heard(['I need to reschedule my post-op appointment.'], 'Post-op appointment reschedule.').verdict)
      .toMatchObject({ allowed: false, code: 'administrative_request' });
  });

  it.each([
    'My eye hurts a little but I have no light sensitivity.',
    'My eye hurts, but I do not have much pain.',
    'Me duele el ojo pero no tengo mucho dolor.',
  ])('negated caller severity still refuses: %s', (caller) => {
    const result = heard([caller], severePainCases[0].reason);
    expect(result.corroboration.severityStated).toBe(false);
    expect(result.verdict).toMatchObject({ allowed: false, code: 'symptom_not_severe' });
  });

  it('Spanish intolerance without caller-stated pain is not pain severity', () => {
    const result = heard(['No aguanto esperar. Necesito una cita.'], severePainCases[1].reason);
    expect(result.corroboration.severityStated).toBe(false);
    expect(result.verdict).toMatchObject({ allowed: false, code: 'symptoms_not_stated_by_caller' });
  });

  it('photophobia only in the agent paraphrase does not make caller-stated mild pain severe', () => {
    const result = heard(['My eye hurts a little.'], severePainCases[0].reason);
    expect(result.corroboration.severityStated).toBe(false);
    expect(result.verdict).toMatchObject({ allowed: false, code: 'symptom_not_severe' });
  });
});

describe('case 1 and 2 — a provider’s office or a hospital', () => {
  it('lets an emergency room through', () => {
    // 08-15 05:44, 63s, 2 turns. Exactly what this line is for.
    const v = verdict('call from emergency room');
    expect(v.allowed).toBe(true);
    expect(v.allowed && v.basis).toBe('provider_or_facility');
  });

  it('lets a nurse through', () => {
    const v = verdict('caller identified as a healthcare provider (nurse calling for Dr. Casey)');
    expect(v.allowed).toBe(true);
  });

  it('trusts the caller_type even when the reason text is thin', () => {
    const v = verdict('calling about a mutual patient', { callerType: 'healthcare_provider' });
    expect(v.allowed).toBe(true);
    expect(v.allowed && v.basis).toBe('provider_or_facility');
  });

  it('lets a provider through even when their sentence also mentions an appointment', () => {
    /**
     * PRECEDENCE, and the reason identity is checked FIRST. A hospital
     * discharge nurse ringing about a post-op patient will often say the word
     * "appointment" in the same breath. She is still a hospital.
     */
    const v = verdict('hospital calling to arrange an urgent appointment for a discharged patient');
    expect(v.allowed).toBe(true);
    expect(v.allowed && v.basis).toBe('provider_or_facility');
  });
});

describe('case 3 — a truly urgent patient', () => {
  // v284: "eye bleeding emergency" (blood alone) moved to the funnel tests
  // below — operator ruling 2026-11-30 (b). "recent eye surgery with
  // concerning symptoms" names no symptom and stays default-open (below).
  const acute = [
    'eye injury and pain after hitting eye',
    'blurry vision, floaters, orange tint in left eye, possible urgent eye condition',
    'post-surgery eye pain reported for patient, possible urgent medical concern',
    'severe eye pain and possible emergency',
    'sudden onset of large floater, possible urgent eye condition',
    'chemical splash in the eye',
    'Paciente con problemas en los ojos y visión doble, necesita atención urgente',
  ];
  for (const reason of acute) {
    it(`allows: ${reason.slice(0, 52)}`, () => {
      expect(judgeEscalation({ reason }).allowed, reason).toBe(true);
    });
  }

  it('allows a plain "I cannot see" with nothing administrative attached', () => {
    const v = verdict('patient reports they suddenly cannot see out of the right eye');
    expect(v.allowed).toBe(true);
  });

  describe('acute phrases with a word in the middle — found by the 14-day backtest', () => {
    /**
     * A plain substring list missed the way people actually speak. All three
     * of these still PASSED the gate, but only via the default-open fallback
     * — so the moment such a sentence also said "appointment" it would have
     * been refused. An acute case has to be recognised as acute, not merely
     * survive by accident.
     */
    const interposed: Array<[string, string]> = [
      ['severe EYE pain', 'severe eye pain and possible emergency'],
      ['recent EYE surgery with EYE pain', 'recent eye surgery and now eye pain'],
      ['large floaTER, singular', 'sudden onset of large floater, possible urgent eye condition'],
    ];
    for (const [label, reason] of interposed) {
      it(`reads "${label}" as clinical, not as unclassified`, () => {
        const v = judgeEscalation({ reason });
        expect(v.allowed).toBe(true);
        expect(v.allowed && v.basis, reason).toBe('acute_clinical');
      });
    }

    it('v284: recent surgery with NO symptom named is not refused — allow by default', () => {
      // Operator ruling 2026-11-30 (e): post-op rings outright only for new
      // pain, a vision change or discharge, and a NAMED minor symptom is the
      // funnel. With nothing named the gate cannot classify it, so it rings.
      const v = verdict('recent eye surgery with concerning symptoms');
      expect(v.allowed).toBe(true);
      expect(v.allowed && v.basis).toBe('unclassified_default_open');
    });

    it('holds even when the caller also mentions an appointment', () => {
      // The exact failure mode the patterns exist to prevent.
      const v = verdict('severe eye pain since their appointment yesterday');
      expect(v.allowed).toBe(true);
      expect(v.allowed && v.basis).toBe('acute_clinical');
    });
  });
});

describe('the refusals — "I couldn’t hear the patient" and all the weird stuff', () => {
  const commsFailures = [
    "unable to understand caller's language or request",
    'Repeated difficulty capturing medication details for prescription refill request',
    'Unable to confirm date of birth after multiple attempts — caller needs direct assistance.',
    'caller is not communicating clearly and language is unclear',
    'caller is speaking incoherently, with unrelated phrases',
    'unable to gather complete information from caller after multiple attempts',
    'caller declined to provide date of birth, unable to create ticket for appointment confirmation',
    'could not hear the patient at all',
  ];
  for (const reason of commsFailures) {
    it(`refuses: ${reason.slice(0, 52)}`, () => {
      const v = judgeEscalation({ reason });
      expect(v.allowed, reason).toBe(false);
      expect(!v.allowed && v.directive).toMatch(/create_ticket/);
    });
  }

  it('refuses the removed caller type even if something still sends it', () => {
    const v = judgeEscalation({ reason: 'caller hard to follow', callerType: 'patient_unresponsive' });
    expect(v.allowed).toBe(false);
    expect(!v.allowed && v.code).toBe('communication_failure');
  });
});

describe('the refusals — routine business dressed as urgent', () => {
  it('refuses the fax-and-authorization call that reached a human on 08-14', () => {
    const v = verdict(
      'Patient mentioned needing to provide an authorization and fax number for an upcoming appointment. Immediate assistance required to verify and assist.',
    );
    expect(v.allowed).toBe(false);
    expect(!v.allowed && v.code).toBe('administrative_request');
  });

  it('refuses "cannot see" when what they cannot see WITH is their new glasses', () => {
    /**
     * 08-11 07:47. The agent read "cannot see" as vision loss and dialled the
     * on-call provider at a quarter to eight in the morning. The rest of the
     * sentence says plainly what the call is: an order status question.
     *
     * This is the one genuinely hard case in the file, and the rule is narrow
     * on purpose — "cannot see" stays acute unless an administrative subject
     * is named alongside it.
     */
    const v = verdict('patient reports they cannot see and urgently needs to know when their glasses will be ready');
    expect(v.allowed).toBe(false);
    expect(!v.allowed && v.code).toBe('administrative_request');
  });

  it('refuses the operator’s own example', () => {
    const v = verdict('patient urgently needs an appointment tomorrow for an eye checkup');
    expect(v.allowed).toBe(false);
  });

  it('refuses a refill however urgent it sounds', () => {
    expect(verdict('urgent prescription refill needed tonight').allowed).toBe(false);
  });

  it('refuses billing and records', () => {
    expect(verdict('caller has an urgent billing and insurance question').allowed).toBe(false);
    expect(verdict('urgent records request, needs paperwork faxed').allowed).toBe(false);
  });
});

describe('allow by default — the property that must never regress', () => {
  /**
   * A needless transfer costs somebody a phone call. A wrongly refused one
   * could cost somebody their sight. Anything this module cannot classify
   * goes through, and a refusal must be POSITIVELY matched.
   */
  it('allows something it has never seen before', () => {
    const v = verdict('caller describes a situation the taxonomy does not cover');
    expect(v.allowed).toBe(true);
    expect(v.allowed && v.basis).toBe('unclassified_default_open');
  });

  it('allows an empty reason rather than blocking a transfer on missing text', () => {
    expect(judgeEscalation({}).allowed).toBe(true);
    expect(judgeEscalation({ reason: '' }).allowed).toBe(true);
  });

  it('lets an acute term beat an administrative word in the same sentence', () => {
    // v284: "bleeding" alone is no longer acute (operator ruling 2026-11-30,
    // b), so the property is held with a term that still is: an injury.
    const v = verdict('eye injury, caller also asked about their appointment next week');
    expect(v.allowed).toBe(true);
    expect(v.allowed && v.basis).toBe('acute_clinical');
  });

  it('lets bleeding WITH pain beat an administrative word in the same sentence', () => {
    const v = verdict('eye is bleeding and painful, caller also asked about their appointment next week');
    expect(v.allowed).toBe(true);
    expect(v.allowed && v.basis).toBe('acute_clinical');
  });
});

describe('v284 replay — an in-office procedure counts as an operation (synthetic)', () => {
  const callId = 'synthetic-v284-post-procedure';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };

  it.each([
    [['I had an injection in my eye yesterday and now it hurts.'], 'Patient reports eye pain after a recent eye injection.'],
    [['I had the laser this morning and my eye pressure is really high now.'], 'Patient had laser iridotomy this morning and reports high eye pressure.'],
    [['Me pusieron una inyección ayer y me duele el ojo.'], 'Patient reports eye pain after an eye injection yesterday.'],
  ])('rings: %s', (lines, reason) => {
    expect(judge(lines, reason)).toEqual({ allowed: true, basis: 'acute_clinical' });
  });

  it('a mildly sore eye with no procedure and no severity word does not ring', () => {
    const v = judge(['My eye is a little sore.'], 'Patient reports a mild sore eye.');
    expect(v.allowed).toBe(false);
  });

  it('blood pressure after an injection is not eye pressure', () => {
    const v = judge(['I need to reschedule my injection appointment, my blood pressure was high.'],
      'Caller wants to reschedule an injection appointment; mentions blood pressure.');
    expect(v).not.toEqual({ allowed: true, basis: 'acute_clinical' });
  });

  it("the agent's paraphrase alone still refuses when the caller only asked for an appointment", () => {
    const v = judge(['I need an appointment.'], 'Patient reports eye pain after a recent eye injection.');
    expect(v.allowed).toBe(false);
  });
});

describe('#543 Codex P2 — denied symptoms are not evidence (synthetic)', () => {
  const callId = 'synthetic-v284-denied';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };

  it('blood with pain and vision change denied gets the blood question', () => {
    const v = judge(['My eye is bleeding, no pain or vision changes.'], 'Eye bleeding, no pain or vision changes.');
    expect(v).toMatchObject({ allowed: false, code: 'blood_only' });
  });

  it('floaters with vision change denied gets the floaters question', () => {
    const v = judge(['I see some floaters, with no vision changes.'], 'Floaters with no vision changes.');
    expect(v).toMatchObject({ allowed: false, code: 'floaters_only' });
  });

  it("a caller who denies severe pain has not stated an acute event", () => {
    const v = judge(["I don't have severe eye pain, just mild irritation."], 'Mild eye irritation.');
    expect(v.allowed).toBe(false);
  });

  it('blood WITH pain still rings, and "can no longer see" still rings', () => {
    expect(judge(['My eye is bleeding and it hurts.'], 'Eye bleeding with pain.')).toEqual({ allowed: true, basis: 'acute_clinical' });
    releaseCallerSpeech(callId);
    expect(judge(['I can no longer see out of my right eye.'], 'Caller can no longer see out of the right eye, vision loss.').allowed).toBe(true);
  });

  it('severe pain stated plainly still counts', () => {
    expect(judge(['I have severe eye pain.'], 'Severe eye pain.')).toEqual({ allowed: true, basis: 'acute_clinical' });
  });
});

describe('#543 Codex round 2 P2s — denied post-op vision change and denied nausea or halos (synthetic)', () => {
  const callId = 'synthetic-v284-denied-r2';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };

  it('post-op redness with the vision change denied gets the post-op question', () => {
    const v = judge(['I had surgery yesterday. No vision changes, just redness.'], 'Redness after surgery yesterday.');
    expect(v).toMatchObject({ allowed: false, code: 'post_op_minor_symptom' });
  });

  it('post-op with a vision change the caller affirms still rings', () => {
    expect(judge(['I had surgery yesterday and my vision is blurry now.'], 'Blurry vision after surgery yesterday.').allowed).toBe(true);
  });

  it('mild pain with nausea and halos denied gets the severity question', () => {
    const v = judge(['My eye hurts a little, no nausea or halos.'], 'Mild eye pain, no nausea or halos.');
    expect(v).toMatchObject({ allowed: false, code: 'symptom_not_severe' });
  });

  it('pain WITH halos still rings', () => {
    expect(judge(['My eye hurts and I see halos around lights.'], 'Eye pain with halos around lights.').allowed).toBe(true);
  });
});

describe('#543 Codex round 3 — a denied acute term is not acute (synthetic)', () => {
  const callId = 'synthetic-v284-denied-r3';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  it('post-op redness with vision loss denied gets the post-op question', () => {
    const v = judge(['I had surgery last week and my eye is red, no vision loss.'], 'Post-op redness, no vision loss.');
    expect(v).toMatchObject({ allowed: false, code: 'post_op_minor_symptom' });
  });
  it('affirmed sudden vision loss still rings', () => {
    expect(judge(['I suddenly lost the vision in my right eye.'], 'Sudden vision loss in the right eye.').allowed).toBe(true);
  });
});

describe('#543 Codex round 4 — the denial stops at a new affirmed statement; denied discharge or bleeding (synthetic)', () => {
  const callId = 'synthetic-v284-denied-r4';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  it('"no vision changes and I have new eye pain" after surgery rings', () => {
    const v = judge(['I had surgery last week, my eye is red, no vision changes and I have new eye pain.'],
      'Post-op redness, no vision changes and I have new eye pain.');
    expect(v.allowed).toBe(true);
  });
  it('post-op redness with discharge and bleeding denied gets the post-op question', () => {
    const v = judge(['I had surgery last week and my eye is red, no discharge or bleeding.'], 'Post-op redness, no discharge or bleeding.');
    expect(v).toMatchObject({ allowed: false, code: 'post_op_minor_symptom' });
  });
  it('post-op discharge the caller affirms still rings', () => {
    expect(judge(['I had surgery last week and there is discharge from my eye.'], 'Post-op discharge from the eye.').allowed).toBe(true);
  });
});

describe('#543 Codex round 5 — a denial removes only the denied words (synthetic)', () => {
  const callId = 'synthetic-v284-denied-r5';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  it('"post-op redness, no pain and seeing flashes" rings', () => {
    expect(judge(['I had surgery last week, my eye is red, no pain and seeing flashes.'],
      'Post-op redness, no pain and seeing flashes.').allowed).toBe(true);
  });
  it('"no pain and vision loss" keeps the vision loss', () => {
    expect(judge(['There is no pain and vision loss in my left eye.'], 'No pain and vision loss in the left eye.').allowed).toBe(true);
  });
  it('"not sure if it hurts" is not a denial of pain', () => {
    expect(withoutDeniedSymptoms(" i'm not sure if it hurts ")).toMatch(/hurts/);
  });
  it('redness after an eye injection with eye pressure denied gets the post-op question', () => {
    const v = judge(['I had an injection in my eye yesterday, it is red, no eye pressure.'], 'Redness after an eye injection, no eye pressure.');
    expect(v).toMatchObject({ allowed: false, code: 'post_op_minor_symptom' });
  });
});

describe('#543 Codex round 6 — caller-stated post-op pain or discharge; "no loss of vision" (synthetic)', () => {
  const callId = 'synthetic-v284-r6';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  it('caller says post-op pain, model writes only "post-op redness": rings', () => {
    expect(judge(['I had cataract surgery yesterday and now my eye hurts.'], 'Post-op redness.').allowed).toBe(true);
  });
  it('caller says post-op discharge, model writes only "post-op redness": rings', () => {
    expect(judge(['I had surgery two days ago and there is discharge coming out.'], 'Post-op redness.').allowed).toBe(true);
  });
  it('caller denies post-op pain: the post-op question, not a ring', () => {
    expect(judge(['I had surgery yesterday, my eye is red, no pain.'], 'Post-op redness, no pain.')).toMatchObject({ allowed: false, code: 'post_op_minor_symptom' });
  });
  it('"floaters, no loss of vision" gets the floaters question', () => {
    expect(judge(['I have some floaters, no loss of vision.'], 'Floaters, no loss of vision.')).toMatchObject({ allowed: false, code: 'floaters_only' });
  });
});

describe('v284 patient-safety pass — urgent events the replay found refused (synthetic)', () => {
  const callId = 'synthetic-v284-safety';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  it.each([
    [['I woke up with a new floater and I think I may have a tear in my retina.', "It's a dark floater."], 'New dark floater, possible retinal tear.'],
    [['I have a new floater and I think my retina is torn.'], 'New floater, possible retinal tear.'],
    [['My eye is red and swollen and I cannot see well.'], 'Redness, swelling and decreased vision.'],
    [['Redness, very dry, and cloudiness of the vision.'], 'Redness, dry eye and cloudy vision.'],
    [["I'm having major eye pain in my left eye."], 'Major eye pain in the left eye.'],
    [['No veo bien del ojo derecho.'], 'Decreased vision in the right eye.'],
  ])('rings: %s', (lines, reason) => {
    expect(judge(lines, reason).allowed).toBe(true);
  });
  it.each([
    [['I have some floaters, no new floaters and no flashes.'], 'Floaters, no new floaters, no flashes.'],
    [['My eye is bleeding, there was no injury.'], 'Eye bleeding without injury.'],
    [['My eye hurts a little.'], 'Eye pain, not severe.'],
    [['I had major surgery last year and my eye is a bit red.'], 'Eye redness.'],
  ])('still gets the funnel question: %s', (lines, reason) => {
    expect(judge(lines, reason).allowed).toBe(false);
  });
});

describe('v294 (Wayne 2026-12-06 9:25 PM PT): the gate rings only on the signed-off urgent list (synthetic)', () => {
  // The three earlier per-ticket rulings (eye pain with light intolerance,
  // a white spot on the eye, a new symptom on a corneal transplant) are
  // dropped. Alone they no longer ring; beside a listed symptom they still do.
  const callId = 'synthetic-v294';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  const LIGHT = "My left eye is hurting and water is coming out and I couldn't keep the light.";
  const WHITE_SPOT = 'There is a white spot near the center of my eye since yesterday.';
  const TRANSPLANT = 'I had a corneal transplant and the eye is blurry and a little red.';

  it.each([
    [[LIGHT], 'Eye pain, tearing and light sensitivity.'],
    [[WHITE_SPOT], 'White spot on the eye.'],
    [[TRANSPLANT], 'Blurry, slightly red eye with corneal transplant history.'],
    [['Me duele el ojo y no puedo tolerar la luz.'], 'Eye pain with light sensitivity.'],
    [['Tengo una mancha blanca en el ojo.'], 'White spot on the eye.'],
  ])('alone no longer rings: %s', (lines, reason) => {
    expect(judge(lines, reason).allowed).toBe(false);
  });

  it.each([
    "My left eye is hurting and I couldn't keep the light.",
    'There is a white spot on my eye.',
    'I had a keratoplasty and now there is a red spot.',
    'Tengo una mancha blanca en el ojo.',
  ])('describesAcuteEvent no longer counts it: %s', (line) => {
    expect(describesAcuteEvent(line)).toBe(false);
  });

  it.each([
    [["My eye has severe pain and I couldn't keep the light."], 'Severe eye pain with light sensitivity.'],
    [['I suddenly lost the vision in my eye and there is a white spot on it.'], 'Sudden vision loss, white spot on the eye.'],
    [['I had a corneal transplant and I suddenly lost vision in that eye.'], 'Sudden vision loss in a corneal transplant eye.'],
    [['I had a corneal transplant and now I have severe eye pain.'], 'Severe eye pain, corneal transplant history.'],
  ])('beside a listed symptom still rings: %s', (lines, reason) => {
    expect(judge(lines, reason).allowed).toBe(true);
  });

  it('a dark spot over the vision is still on the list and rings', () => {
    expect(judge(['A dark spot suddenly appeared over my vision.'], 'Dark spot over the vision.').allowed).toBe(true);
  });

  it.each([
    [[WHITE_SPOT], 'White spot on the eye.'],
    [['There is a white dot on my cornea.'], 'White dot on the cornea.'],
    [['I see a white patch on my eye.'], 'White patch on the eye.'],
    [['There is a whitish area on the eye.'], 'Whitish area on the eye.'],
    [['There are white areas on the cornea.'], 'White areas on the cornea.'],
    [['My eye looks cloudy after a corneal transplant.'], 'Eye looks cloudy after a corneal transplant.'],
    [['There is clouding of the cornea after my corneal transplant.'], 'Clouding of the cornea after a corneal transplant.'],
    [['My eye looks hazy, I had a keratoplasty.'], 'Hazy-looking eye, keratoplasty history.'],
  ])('a white spot, dot, patch or area, or a cloudy-looking eye, alone gets the severity question, not default-open: %s', (lines, reason) => {
    expect(judge(lines, reason)).toMatchObject({ allowed: false, code: 'symptom_not_severe' });
  });

  it('floaters unchanged: a shower of floaters and a sudden floater ring, plain floaters get the one question', () => {
    expect(judge(['I suddenly see a shower of floaters in my right eye.'], 'Shower of floaters.').allowed).toBe(true);
    releaseCallerSpeech(callId);
    expect(judge(['I have a sudden dark floater.'], 'Sudden dark floater.').allowed).toBe(true);
    releaseCallerSpeech(callId);
    expect(judge(['I have some floaters.'], 'Floaters.')).toMatchObject({ allowed: false, code: 'floaters_only' });
  });
});

describe('#543 Codex round 8 (synthetic)', () => {
  const callId = 'synthetic-v284-r8';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  it("\"can't see well without my glasses, when will they be ready\" is the glasses question, not a ring", () => {
    expect(judge(["I can't see well without my glasses. When will my glasses be ready?"], "Caller can't see well without glasses; asking when glasses will be ready.").allowed).toBe(false);
  });
  it('"mild eye pain, no bleeding" is not blood with pain', () => {
    expect(judge(['My eye hurts a little, no bleeding.'], 'Mild eye pain, no bleeding.').allowed).toBe(false);
  });
});

describe('ai-bridge #124: the urgent list, the scheduling veto, sudden versus over time (synthetic)', () => {
  const callId = 'synthetic-124';
  afterEach(() => releaseCallerSpeech(callId));
  const judge = (lines: string[], reason: string) => {
    for (const line of lines) recordCallerSpeech(callId, line);
    return judgeEscalation({ reason, corroboration: corroborate(callId, reason) });
  };
  const ACUTE = { allowed: true, basis: 'acute_clinical' };

  it('VA-94251: a sudden vision decrease beside an appointment ask rings, not administrative_request', () => {
    expect(verdict('possible sudden vision decrease, wants appointment moved')).toEqual(ACUTE);
    expect(judge(['I think my vision dropped suddenly and I want my appointment moved up.'], 'possible sudden vision decrease, wants appointment moved')).toEqual(ACUTE);
  });

  it('VA-94251 shape: a vision change told as sudden lifts the scheduling veto', () => {
    // Not a list phrase as worded: only the narrowed veto lets it ring.
    expect(verdict('vision decreased suddenly, wants to reschedule the appointment')).toEqual(ACUTE);
    expect(verdict('vision decreased this morning, needs to cancel the appointment')).toEqual(ACUTE);
  });

  it('VA-94251 shape: a listed emergency in the caller\'s words rings beside a scheduling summary', () => {
    expect(judge(['A curtain came down over my eye, can I move my appointment?'], 'Caller wants to reschedule the appointment.')).toEqual(ACUTE);
  });

  it('VA-94247: eyes too irritated to open after an injection rings, not post_op_minor_symptom', () => {
    expect(verdict('had an injection yesterday, eyes too irritated to open')).toEqual(ACUTE);
    expect(judge(['I had an injection yesterday and my eyes are too irritated to open.'], 'eyes irritated after injection, unable to open eyes')).toEqual(ACUTE);
    expect(verdict('eye swollen shut since this morning')).toEqual(ACUTE);
    expect(verdict('no puedo abrir los ojos')).toEqual(ACUTE);
  });

  it('a glasses subject still vetoes a bare "cannot see" (08-11 07:47)', () => {
    const v = verdict("can't see well without glasses, suddenly noticed, when will the glasses be ready");
    expect(!v.allowed && v.code).toBe('administrative_request');
  });

  it('an unclear-timing vision change beside an appointment ask keeps today\'s refusal', () => {
    const v = verdict('decreased vision, wants an appointment');
    expect(!v.allowed && v.code).toBe('administrative_request');
    expect(verdict('decreased vision')).toEqual(ACUTE);
  });

  it('over time is a routine appointment; sudden rings', () => {
    for (const reason of [
      'my vision has been getting worse, I want an appointment',
      'my vision has slowly decreased over months, need an exam',
      'decreased vision over the last few months, wants an eye exam',
    ]) {
      const v = verdict(reason);
      expect(!v.allowed && v.code, reason).toBe('administrative_request');
    }
    expect(verdict('my vision suddenly dropped, I also need to reschedule')).toEqual(ACUTE);
  });

  it('redness alone after an injection is still the post-op question, never a ring', () => {
    const v = verdict('had an injection yesterday, the eye is red');
    expect(!v.allowed && v.code).toBe('post_op_minor_symptom');
  });
});
