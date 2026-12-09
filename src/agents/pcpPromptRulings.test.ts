/**
 * src/agents/pcpPromptRulings.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * EVERY OPERATOR RULING IN THE PCP PROMPT, BEFORE ANYBODY TRIMS IT.
 *
 * `queuePromptRulings.test.ts` exists because trimming the four queue prompts
 * for Grok risked dropping rulings the operator paid for with real calls. pcp
 * has never been trimmed and has never had this net, for one reason: it has
 * spent its whole life refused by the runtime, so nobody measured it. Measured
 * 2026-09-04 through `realLanes.test.ts` with a transfer injected, it is
 * **~2,260 prompt tokens — a third larger than any lane that WAS trimmed**,
 * against a standing note of *"Grok requires minimal prompting, we should not
 * be near our ceilings."*
 *
 * So the net comes first and the trim second. This file is written against the
 * prompt AS IT STANDS TODAY, so it is green before a single character is cut
 * and stays green after — which is the only way to tell a trim from a
 * regression. Every ruling below traces to a standing instruction or to a
 * dated incident recorded in `pcpAgent.ts` itself; where the provenance is the
 * prompt's own text and nothing more, it says so rather than inventing a date.
 *
 * Matched loosely on MEANING, never on a sentence — a regex on one phrasing is
 * routed around by rewording, and rewording is precisely what a trim does.
 */
import { describe, it, expect, vi } from 'vitest';

// Hoisted: ES imports evaluate before plain statements, and the agent modules
// validate the environment at import time. A bare assignment runs too late and
// every case fails with "DATABASE_URL: Required". Nothing connects.
vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
});

import { buildPcpPrompt } from './pcpAgent';

/** One ruling, and the several ways a prompt might legitimately word it. */
interface Ruling {
  /** Where it came from, so a failure is traceable to what bought it. */
  readonly source: string;
  /** Every alternative must appear (AND); each alternative is a set of
   *  case-insensitive substrings of which ANY may match (OR). */
  readonly requires: readonly (readonly string[])[];
}

const PCP_RULINGS: readonly Ruling[] = [
  /* ── how the call is paced ───────────────────────────────────────────── */
  {
    /**
     * Operator, quoted in pcpAgent.ts: *"you gotta wait for a fucking answer.
     * One answer at a time."* The prompt's own words call this "the rule the
     * whole call runs on", and it outranks everything else in the prompt.
     */
    source: 'Operator — one question, then stop talking; it outranks the rest of the prompt',
    requires: [
      ['ask one question', 'one question'],
      ['wait for the caller', 'then stop talking', 'stop. wait'],
    ],
  },
  {
    /**
     * The half a reworded trim would drop first, because it reads like tone
     * advice and is not: acknowledging an answer nobody gave is the model
     * writing the caller's half of the conversation.
     */
    source: "Prompt ruling — never thank someone for an answer they have not given",
    requires: [
      ['never thank', 'do not thank'],
      ['not spoken', 'have not given', 'not been given'],
    ],
  },
  {
    /**
     * 2026-08-14, CAc88c6e9c: the model asked for the organization and the
     * callback number 1,141ms apart. #201 put the whole numbered intake in the
     * prompt so it could not invent an order; it stopped inventing and started
     * RECITING. The fix was to remove the list — so the prompt must describe
     * the PROTOCOL and never the contents.
     */
    source: '2026-08-14 (CAc88c6e9c) — the director names the next field; the model must not hold the list',
    requires: [
      ['record_pcp_intake'],
      ['one field', 'exactly one field', 'single next question'],
      ['you do not have the list', 'never re-ask', 'do not have the list'],
    ],
  },

  /* ── who is on the phone ─────────────────────────────────────────────── */
  {
    /**
     * The PCP number is published for clinics, but patients ring it, "and that
     * is not their mistake to fix". A patient must be switched to a much
     * shorter intake rather than interrogated with professional questions.
     */
    source: 'Prompt ruling — a patient reaching this line becomes patient_caller, and professional questions stop',
    requires: [
      ['patient_caller'],
      ['no role', 'stop asking professional questions', 'never ask them a professional question'],
    ],
  },
  {
    /**
     * Found on the second review pass, 2026-08-17: distinct from
     * patient_caller. Someone ringing for their OWN records is the patient, and
     * without this flag the agent asks them for "the patient's name" when it
     * already has it.
     */
    source: '2026-08-17 review — callerIsThePatient is separate from patient_caller',
    requires: [
      ['calleristhepatient'],
      ['family member', 'someone else'],
    ],
  },
  {
    source: 'Prompt ruling — never re-ask something the caller already volunteered',
    requires: [
      ['already given you', 'before you asked'],
      ['record it and skip', 'skip it'],
    ],
  },

  /* ── standing instructions ───────────────────────────────────────────── */
  {
    source: 'Standing instruction 10 (2026-08-13) — nobody is told to call back or sent to another number',
    requires: [
      ['wrong number', 'wrong extension'],
      ['never say', 'do not say', "don't say"],
    ],
  },
  {
    source: 'Standing instruction 12 — confirm the callback number BEFORE filing, never after',
    requires: [
      ['before the ticket', 'before you file', 'then file'],
      ['already filed', 'after you have filed'],
    ],
  },
  {
    /**
     * Standing instruction 7's shape on this lane: a patient cannot be
     * transferred from a queue staffed to speak with clinics, so the boundary
     * is stated plainly AND the request is taken.
     */
    source: 'Standing instruction 7 — state the boundary plainly, then take the request',
    requires: [
      ['not able to put you through', 'cannot transfer', 'not able to transfer'],
      ['call you back', 'callback', 'call back'],
      ['create_pcp_task', 'take this down', "i'll take this"],
    ],
  },

  /* ── the transfer, which is the entire point of this lane ────────────── */
  {
    /**
     * THE ORIGINAL RULING: the handoff files the request BEFORE dialling. 57
     * PCP handoffs in the 90 days to 2026-08-13 produced 11 connections — so
     * the request surviving a failed dial is not a nicety, it is the common
     * case.
     *
     * NARROWED BY THE OPERATOR ON 2026-09-13, and narrowed is the word. A
     * caller who is offered the queue and says yes is now transferred with NO
     * ticket at all: *"We Will Not create tickets for anyone that chooses to
     * be transferred. if they drop off, their record is lost. Their choice."*
     * So the prompt can no longer state "it files before dialling" flatly —
     * on one path it is false, and a prompt that says it would have the agent
     * telling a caller their request is recorded when it is not.
     *
     * WHAT THE RULING WAS FOR SURVIVES INTACT, which is why this entry is
     * restated rather than deleted: the 11-of-57 number is about a dial that
     * does not connect, and on that path the request IS still recorded — the
     * accepted transfer files its fallback the moment the queue fails to
     * answer, and every other path files before dialling exactly as before.
     * That is the sentence the prompt must carry, so that is what is asserted.
     */
    source: 'the request survives a dial that does not connect (11 of 57 did connect)',
    requires: [
      ['handoff_to_pcp'],
      ['request is recorded', 'nothing is lost', 'before dialling'],
    ],
  },
  {
    /**
     * #19, the contradictory transfer briefing. Whether one person, several or
     * a queue is reached is a configuration decision; a promise about it is a
     * promise the lane cannot keep.
     */
    source: '#19 — never promise HOW they are being reached',
    requires: [
      ['never promise how', 'do not promise how'],
      ['configuration decision', 'one person, several'],
    ],
  },
  {
    source: 'Prompt ruling — never say somebody answered unless they did',
    requires: [['never say somebody answered', 'unless they did']],
  },
  {
    source: 'Prompt ruling — only the director decides whether a transfer is available',
    requires: [['only the director', 'the director decides']],
  },

  /* ── never invent, never leak ────────────────────────────────────────── */
  {
    source: 'Prompt ruling — never invent a patient, a number, a verification, a provider or a location',
    requires: [
      ['never invent'],
      ['verification', 'callback number'],
    ],
  },
  {
    source: 'Prompt ruling — this lane verifies nobody on the call; take it and check afterwards',
    requires: [['do not verify', 'you do not verify'], ['afterwards', 'let it be checked']],
  },
  {
    /**
     * The refusal channel, and the reason it is split in two. `guidance` is for
     * the model and must never reach the caller; `say` is the caller's
     * sentence. A caller learning that a tool refused something is the failure
     * this separation exists to prevent.
     */
    source: 'Prompt ruling — guidance is for the model and is NEVER read out; say is for the caller',
    requires: [
      ['guidance'],
      ['never read this out', 'never read it out', 'must never learn'],
      ['say'],
    ],
  },
  {
    source: 'Prompt ruling — never tell a caller something is unavailable, unfinalized or still processing',
    requires: [
      ['unavailable'],
      ['not finalized', 'still processing'],
      ['never say goodbye twice', 'goodbye twice'],
    ],
  },

  /* ── safety and the shape of speech ──────────────────────────────────── */
  {
    source: 'Prompt ruling — no diagnosis, triage, treatment or dosage advice',
    requires: [['no diagnosis', 'diagnosis'], ['triage'], ['medication', 'dosage']],
  },
  {
    /**
     * The 911 line names WHY: this lane's transfer is administrative. An
     * emergency caller told "let me connect you" would be waiting on a queue
     * that cannot help them.
     */
    source: 'Prompt ruling — an emergency is 911; this transfer is administrative, not an emergency path',
    requires: [['911'], ['administrative'], ['not an emergency path', 'emergency path']],
  },
  {
    source: 'Prompt ruling — never go silent while a tool runs; say a line first, then call it',
    requires: [
      ['never go silent', 'do not go silent'],
      ['one moment', 'one second'],
      ['never call a tool cold', 'tool cold'],
    ],
  },
  {
    source: 'Prompt ruling — spoken output: no markdown, no bullets, no spelling unless asked',
    requires: [['markdown'], ['spoken', 'out loud'], ['spell']],
  },
  {
    source: 'Prompt ruling — do not end the call until terminate_call confirms the outcome was recorded',
    requires: [['terminate_call'], ['recorded', 'confirms']],
  },
  {
    source: 'Prompt ruling — medical records tool only for an explicit records request',
    requires: [
      ['handle_patient_medical_records_request'],
      ['only when', 'explicitly asks'],
      ['peer-to-peer', 'referral'],
    ],
  },
];

const pcp = buildPcpPrompt({ callerPhone: '+17605551234' } as never);

describe('pcp prompt keeps every ruling', () => {
  for (const ruling of PCP_RULINGS) {
    it(`still expresses: ${ruling.source}`, () => {
      /**
       * WHITESPACE-COLLAPSED, because this net is about words and was twice
       * defeated by a line width instead.
       *
       * `requires` holds multi-word phrases and `pcp` is hard-wrapped prose,
       * so any phrase the wrap happens to split becomes invisible to
       * `includes` — the ruling reports missing when the sentence is right
       * there. It caught the records trim wrapping "records have been sent"
       * (queuePromptRulings.test.ts says the same trap once split "currently
       * busy"), and on 2026-09-08 it failed the "file BEFORE dialling" ruling
       * because a merge in that section pushed "dialling" onto the next line.
       *
       * A net that fires on reflow is a net people learn to reflow around.
       */
      const hay = pcp.toLowerCase().replace(/\s+/g, ' ');
      for (const alternatives of ruling.requires) {
        const hit = alternatives.some((a) => hay.includes(a.toLowerCase()));
        expect(hit, `none of ${JSON.stringify(alternatives)} appear in the prompt`).toBe(true);
      }
    });
  }
});

describe('a caller who asks to be put through', () => {
  /**
   * CAa2a3a1c1, 2026-09-08. He asked three times before the phone rang:
   *
   *   "can I speak to the team please?"           <- his OPENING line
   *   "Can I speak to a representative please?"   <- answered with "what is
   *                                                  your professional
   *                                                  relationship to this
   *                                                  patient?"
   *   "Can I speak to a representative? Hello? Representative?"
   *
   * Only the third produced a dial, two intake questions later. Wayne's rule,
   * settled 2026-09-08: an entity that asks for a representative gets one, and
   * THE ASK WINS even when the matter is also ticketable.
   *
   * This is a prompt assertion and it is weak on its own — `askedForAPerson`
   * reads the narrative the MODEL passes, so the model's decision to reach for
   * the tool at all is the only real gate and no offline test can force it. It
   * is pinned because the instruction is load-bearing and deleting it would
   * otherwise cost nothing and show up only on a live call.
   */
  /**
   * MATCHED AGAINST WHITESPACE-COLLAPSED TEXT, and that is not tidiness.
   * The first draft of these three asserted against `pcp` directly and one
   * failed, because "the request is filed before the phone rings" had wrapped
   * between "phone" and "rings". This file's own trim notes record the same
   * trap twice — a line break once split "currently busy" — so a prompt
   * assertion that reads a sentence must read it flattened or it is asserting
   * the line width as much as the words.
   */
  const flat = pcp.replace(/\s+/g, ' ');

  it('is transferred on that turn, not after one more question', () => {
    expect(flat).toMatch(/call handoff_to_pcp on that turn/i);
    expect(flat).toMatch(/Not after one more question/i);
  });

  it('is not weighed against taking the request instead', () => {
    // "Ticketable → ticket it" is the DEFAULT, not a veto on an explicit ask.
    // The model reading the two rules together and choosing the ticket is the
    // failure mode this line closes.
    expect(flat).toMatch(/never weigh a transfer against taking the request/i);
  });

  /**
   * REPLACES "is told the filing already happened, so asking first buys
   * nothing", which asserted `/files before dialling/`. The operator's
   * 2026-09-13 ruling made that false on the accepted-transfer path, and a
   * prompt line the code contradicts is worse than no line: it is the source
   * of a promise the agent cannot keep, which is this lane's oldest defect.
   *
   * The instruction still needs a reason or it loses to the intake script,
   * which has a reason on every line. The reason is now the caller's, not
   * ours: the choice is theirs to make and we cannot make it for them. So
   * what the prompt owes the model is the MEANING of each answer, and that is
   * what these assert.
   */
  it('is told what each answer means, so it cannot invent a third outcome', () => {
    expect(flat).toMatch(/callerAcceptedQueue/);
    expect(flat, 'a yes means no ticket').toMatch(/yes means the queue, no ticket/i);
    expect(flat, 'a no means no transfer').toMatch(/no means no transfer on this call/i);
  });

  it('is told never to guess the answer, because a guessed yes loses the request', () => {
    expect(flat).toMatch(/never guess it/i);
  });
});

describe('the caller-ID seeded callback number', () => {
  /**
   * Not a ruling about wording — a branch. With caller ID the number is
   * already seeded and asking for it again wastes a turn on a line where
   * professionals are brief; without it the agent MUST ask, and a trim that
   * collapsed the two would silently file tickets with no way to call back.
   */
  it('says do not ask when the number is known', () => {
    expect(buildPcpPrompt({ callerPhone: '+17605551234' } as never)).toMatch(
      /do NOT ask for one unless they offer/,
    );
  });

  it('says you will have to ask when it was withheld', () => {
    const withheld = buildPcpPrompt({} as never).toLowerCase();
    expect(withheld).toContain('withheld');
    expect(withheld).toMatch(/ask for a callback number/);
  });
});

/**
 * EVERY SECTION EARNS ITS TOKENS, OR IS NAMED HERE AS ONE THAT DOES NOT.
 *
 * The rulings above prove nothing was lost. They cannot tell you whether a
 * section is worth keeping — and the trim this file exists to make safe needs
 * exactly that. So the coverage runs the other way: delete each section from
 * the rendered prompt and see which rulings stop holding. A section whose
 * removal breaks nothing is either dead weight or a hole in the net, and
 * somebody has to decide which.
 *
 * Swept 2026-09-04. Three sections came back empty and all three are listed
 * below with the reason, because an allowlist that does not say why is just a
 * suppressed failure. A NEW empty section fails this test rather than joining
 * them silently.
 */
const NO_UNIQUE_RULING: Record<string, string> = {
  '## Role & Persona':
    'The docs\' first section (xAI Prompting Guide, v77): who answers and who ' +
    'rings this number. Every ruling is worded from the sections below it; the ' +
    'persona is what they are rulings FOR.',
  '## Conversation Flow':
    'A heading the docs\' shape requires, with no body of its own — its content ' +
    'is the ### sections beneath it, each of which carries its rulings.',
  '## Objective':
    'A 49-token framing of the capability boundary — answer from a lookup, file, ' +
    'or connect, "Nothing else". Kept deliberately: the boundary is real even ' +
    'though no ruling below is worded from it.',
  '### The director decides, not you':
    'Overlaps "### How you know what to ask" on "ask only the next question ' +
    'record_pcp_intake gives you". It alone says the director also decides ' +
    'whether a TRANSFER is available, so it is not a pure duplicate.',
  '### How you know what to ask':
    'The other half of the same overlap. It alone carries the four-step loop ' +
    'and "you do not have the list" — the #201 lesson, where showing the model ' +
    'the intake order stopped it inventing a sequence and started it reciting one.',
};

describe('section coverage', () => {
  const holds = (text: string, r: Ruling) =>
    r.requires.every((alts) => alts.some((a) => text.toLowerCase().includes(a.toLowerCase())));

  const heads = [...pcp.matchAll(/^#{1,3} .+$/gm)].map((m) => [m.index as number, m[0]] as const);
  const marks = [...heads, [pcp.length, 'EOF'] as const];

  for (let k = 0; k < marks.length - 1; k++) {
    const [start, heading] = marks[k];
    const withoutIt = pcp.slice(0, start) + pcp.slice(marks[k + 1][0]);
    it(`${heading} — carries a ruling, or is a named exception`, () => {
      const lost = PCP_RULINGS.filter((r) => holds(pcp, r) && !holds(withoutIt, r));
      if (heading in NO_UNIQUE_RULING) {
        // Pinned the other way round: if this section starts carrying a unique
        // ruling, the note beside it has gone stale and should be removed.
        expect(
          lost,
          `${heading} now carries a unique ruling — drop it from NO_UNIQUE_RULING`,
        ).toEqual([]);
        return;
      }
      expect(
        lost.length,
        `${heading} (~${Math.round((marks[k + 1][0] - start) / 4)} tokens) can be deleted ` +
          `without breaking any ruling. Either it is trim-able, or a ruling it carries ` +
          `is missing from this file. Decide which, then say so in NO_UNIQUE_RULING.`,
      ).toBeGreaterThan(0);
    });
  }
});

describe('what the prompt costs', () => {
  /**
   * A CEILING SET WHERE THE PROMPT ACTUALLY IS — deliberately, and it is not
   * yet the operator's number.
   *
   * The four queue lanes were trimmed first and pinned just above where they
   * landed: surgery 1,800, records 1,750, tech 1,600, optical 1,500. pcp is at
   * ~2,260 and has never been trimmed, so pinning it at 2,300 asserts only one
   * thing today — that it does not grow while nobody is looking. Lowering it
   * is the point of the trim, and how far is Wayne's call, not this file's.
   */
  /**
   * RAISED 2,300 -> 2,400 ON 2026-09-13, and the number it bought is named
   * here so the next reader can judge whether it was worth it.
   *
   * The queue choice adds a required interaction, not prose: a new tool
   * parameter, and what each of its three answers means. Compressed as far as
   * it goes it costs ~88 tokens, landing the prompt at ~2,348. Nothing else
   * was allowed to grow — every other section is still pinned by the ruling
   * coverage above.
   *
   * A ceiling raised whenever it is inconvenient is not a ceiling, so the
   * point of writing the cause down is that the NEXT raise has to name its
   * own. This still asserts the only thing it ever asserted: the prompt does
   * not grow while nobody is looking. pcp has never been trimmed and remains
   * the largest of the eight; how far it should come down is Wayne's call,
   * not this file's.
   */
  /**
   * RAISED 2,400 -> 2,420 ON 2026-09-16, naming its own cause as the note
   * above requires.
   *
   * v37 stops the interview asking for a title and an email in front of the
   * filing, and the model has to be told that the questions continue AFTER it
   * files or it simply never asks them. That is four lines, ~54 tokens,
   * landing the prompt at ~2,402. It was 96 tokens on the first draft and was
   * cut in half before this number was touched.
   *
   * WHAT IT BUYS: on 2026-09-16, 25 substantive PCP calls were asked for an
   * email, 18 ended on that question, and 10 left no ticket of any
   * provenance. Twenty tokens against ten lost requests a day.
   *
   * Nothing else was allowed to grow — every other section is still pinned by
   * the ruling coverage above, and this still asserts the only thing it ever
   * asserted: the prompt does not grow while nobody is looking.
   */
  /**
   * RAISED 2,420 -> 2,460 ON 2026-12-09 (v308), naming its cause.
   *
   * One sentence, ~40 tokens, landing the prompt at ~2,452: the seeded number
   * is caller ID, and the agent may not say it "matches what we have on file"
   * unless the lookup said so (PHONE_ON_FILE_RULE). VA-95820 made that claim
   * with no tool call behind it, and it reads to a caller as verification.
   */
  it('does not grow beyond where it stands today', () => {
    expect(Math.round(pcp.length / 4)).toBeLessThan(2460);
  });

  it('carries no war story — those belong in code comments', () => {
    // The rule the queue lanes are held to. pcp passes it today; the check
    // exists so a trim cannot "explain itself" into the prompt.
    expect(pcp, 'the prompt cites a dated incident').not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    expect(pcp, 'the prompt quotes a call count').not.toMatch(/\b\d+ of \d+\b/);
  });
});
