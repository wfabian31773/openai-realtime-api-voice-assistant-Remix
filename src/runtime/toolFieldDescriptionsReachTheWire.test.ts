/**
 * A HAND-BUILT TOOL'S FIELD DESCRIPTIONS REACH THE MODEL (v109).
 *
 * THE FINDING, measured 2026-10-21 during review of #359: on the two live
 * lanes whose tools are built by hand with `tool()` — no-ivr and pcp — the
 * schema Grok receives carried 1 of no-ivr's 31 field descriptions and 1 of
 * pcp's 2. `@openai/agents` 0.3.7 converts a zod schema with any `.optional()`
 * field through its fallback converter, which drops every `.describe()`, and
 * keeps no reference to the zod object afterwards; `agentBinding.toJsonSchema`
 * then passes that already-JSON schema through unchanged
 * (`src/services/toolFieldDescriptions.ts` has the mechanism).
 *
 * WHAT THIS READS IS THE WIRE, NOT THE SOURCE. Each lane is built by its REAL
 * factory and bound by `resolveLane` with `pipeline: 'runtime'` — the path a
 * live call takes — and every assertion is on `lane.agent.tools`, the
 * definitions the session sends Grok. The zod source is read only to know what
 * the wire SHOULD say: `tool()` is wrapped to record each tool's zod
 * `parameters` and the schema the SDK itself made from it.
 *
 * THREE CLAIMS, each its own assertion so a failure names one thing:
 *   1. every description the zod source carries is on the wire, word for word;
 *   2. NOTHING ELSE moved — the wire schema, descriptions aside, is the SDK's
 *      own, so no type, enum or `required` entry changed under the model;
 *   3. validation is the SDK's zod parse, as before — an argument the schema
 *      refuses is still refused.
 *
 * The queue lanes are not here: they register plain JSON Schema through the
 * tool registry and `realtimeAdapter`, which `tool()` passes through as given,
 * descriptions included. answering-service builds by hand too and is left
 * alone (standing instruction 5).
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
  process.env.OPENAI_API_KEY ||= 'test-unused';
  process.env.XAI_API_KEY ||= 'test-unused';
});

/** What each hand-built tool was declared with, by tool name, per build. */
const declared = vi.hoisted(() => new Map<string, { zod: unknown; sdkSchema: unknown }>());
vi.mock('@openai/agents/realtime', async (importOriginal) => {
  const real = await importOriginal<typeof import('@openai/agents/realtime')>();
  return {
    ...real,
    tool: ((options: any) => {
      const built = real.tool(options);
      if (options?.parameters?._def) {
        declared.set(built.name, {
          zod: options.parameters,
          sdkSchema: structuredClone((built as { parameters: unknown }).parameters),
        });
      }
      return built;
    }) as typeof real.tool,
  };
});
vi.mock('../../server/db', () => ({ db: {} }));
vi.mock('../../server/storage', () => ({ storage: {} }));
vi.mock('../services/scheduleLookupService', () => ({
  scheduleLookupService: {
    lookupByPhone: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 }),
    lookupByNameAndDOB: async () => ({ patientFound: false, upcomingAppointments: [], pastAppointments: [], totalAppointmentsFound: 0 }),
    formatContextForAgent: () => '',
  },
}));
vi.mock('../services/callerMemoryService', () => ({
  callerMemoryService: { getCallerMemory: async () => null, buildContextForPrompt: () => '' },
}));

const { resolveLane } = await import('./laneRegistry');
const { createNoIvrAgent } = await import('../agents/noIvrAgent');
const { createPcpAgent } = await import('../agents/pcpAgent');

type Schema = Record<string, any>;
type Lane = NonNullable<Awaited<ReturnType<typeof resolveLane>>>;

/** The lanes, registered as `src/config/agents.ts` registers them. */
const LANES = {
  'no-ivr': { factory: createNoIvrAgent, spokenLanguages: ['en', 'es'] },
  pcp: { factory: createPcpAgent, spokenLanguages: undefined },
} as const;
type Slug = keyof typeof LANES;

/** The PCP tools whose wire schema requires `callerStatedARequest` (v204). */
const WIRE_REQUIRED_PCP = new Set(['create_pcp_task', 'handoff_to_pcp']);

const built = new Map<Slug, { lane: Lane; declared: Map<string, { zod: unknown; sdkSchema: unknown }> }>();

async function bind(slug: Slug) {
  declared.clear();
  const { factory, spokenLanguages } = LANES[slug];
  const lane = await resolveLane(
    slug,
    {
      callSid: 'CA00000000000000000000000000000109',
      callId: `descriptions-${slug}`,
      callerPhone: '+15555550100',
      dialedNumber: '+15555550199',
      pipeline: 'runtime',
    } as never,
    {
      source: {
        getAgentConfig: (id: string) =>
          id === slug ? { id, enabled: true, factory: factory as never, spokenLanguages } : undefined,
      },
      handoff: () => async () => ({ ok: true }),
    },
  );
  expect(lane, `${slug} should bind`).not.toBeNull();
  return { lane: lane!, declared: new Map(declared) };
}

beforeAll(async () => {
  for (const slug of Object.keys(LANES) as Slug[]) built.set(slug, await bind(slug));
});

/** Every `.describe()` on a field, keyed by its path, outermost wrapper first —
 *  the same reading zod itself gives a re-described field. */
function sourceDescriptions(zod: any, path = ''): Map<string, string> {
  const out = new Map<string, string>();
  const shape: Record<string, any> = zod?.shape ?? {};
  for (const [key, field] of Object.entries(shape)) {
    let core = field;
    let description: string | undefined = core?.description;
    while (core?._def?.innerType || core?._def?.schema) {
      core = core._def.innerType ?? core._def.schema;
      description ??= core?.description;
    }
    if (description) out.set(path + key, description);
    if (core?._def?.typeName === 'ZodObject') {
      for (const [k, v] of sourceDescriptions(core, `${path}${key}.`)) out.set(k, v);
    }
  }
  return out;
}

function wireDescription(schema: Schema, path: string): string | undefined {
  let node: Schema | undefined = schema;
  for (const key of path.split('.')) {
    const holder: Schema | undefined = node?.properties ? node : node?.anyOf?.find((b: Schema) => b?.properties);
    node = holder?.properties?.[key];
  }
  return node?.description;
}

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).filter(([k]) => k !== 'description').map(([k, v]) => [k, withoutDescriptions(v)]),
    );
  }
  return value;
}

const wireTool = (slug: Slug, name: string) => built.get(slug)!.lane.agent.tools.find((t) => t.name === name);

describe.each(Object.keys(LANES) as Slug[])('%s, bound for the runtime', (slug) => {
  it('builds its hand-made tools through tool() with zod — so this file is reading something', () => {
    const { declared } = built.get(slug)!;
    const described = [...declared.values()].reduce((n, d) => n + sourceDescriptions(d.zod).size, 0);
    // Floors, not counts: a description added later must not fail this. They
    // stop a broken capture from passing the assertions below vacuously.
    expect(declared.size).toBeGreaterThanOrEqual(slug === 'no-ivr' ? 6 : 8);
    expect(described).toBeGreaterThanOrEqual(slug === 'no-ivr' ? 31 : 2);
    for (const name of declared.keys()) expect(wireTool(slug, name), `${name} is not on the wire`).toBeTruthy();
  });

  it('every field description the zod source carries reaches the wire, word for word', () => {
    const { declared } = built.get(slug)!;
    const lost: string[] = [];
    for (const [name, { zod }] of declared) {
      const wire = wireTool(slug, name)!.parameters as Schema;
      for (const [path, words] of sourceDescriptions(zod)) {
        if (wireDescription(wire, path) !== words) lost.push(`${name}.${path}`);
      }
    }
    expect(lost, `${slug}: these field descriptions never reach the model`).toEqual([]);
  });

  it('changes nothing else: the wire schema, descriptions aside, is the SDK\'s own', () => {
    const { declared } = built.get(slug)!;
    for (const [name, { sdkSchema }] of declared) {
      const wire = wireTool(slug, name)!.parameters;
      // v204 adds ONE thing on purpose: `callerStatedARequest` is required on
      // the wire for the two PCP filing tools while the zod keeps it optional
      // (`requireOnTheWire`). v267 does the same for no-ivr's
      // record_answered_question and `follow_up_owed`. Everything else must
      // still be the SDK's own.
      const expected = withoutDescriptions(sdkSchema) as Schema & { required?: string[] };
      if (slug === 'pcp' && WIRE_REQUIRED_PCP.has(name)) {
        expected.required = [...(expected.required ?? []), 'callerStatedARequest'];
      }
      if (slug === 'no-ivr' && name === 'record_answered_question') {
        expected.required = [...(expected.required ?? []), 'follow_up_owed'];
      }
      expect(withoutDescriptions(wire), `${slug}/${name}`).toEqual(expected);
    }
  });
});

describe('the rulings the finding named are among them', () => {
  const field = (slug: Slug, tool: string, path: string) =>
    wireDescription(wireTool(slug, tool)!.parameters as Schema, path);

  it("no-ivr: escalate_to_human's caller_type carries the provider rule (v99)", () => {
    expect(field('no-ivr', 'escalate_to_human', 'caller_type')).toContain(
      'ONLY when the caller has said so in their own words',
    );
    expect(field('no-ivr', 'escalate_to_human', 'caller_type')).toContain('that is create_ticket, never this tool');
  });

  it("no-ivr: create_ticket's routing flags say when to set them", () => {
    expect(field('no-ivr', 'create_ticket', 'appointment_today')).toMatch(/^TRUE when the request is about an appointment or visit TODAY/);
    expect(field('no-ivr', 'create_ticket', 'post_op_prescription')).toContain('It is NOT a reason to call escalate_to_human');
    expect(field('no-ivr', 'escalate_to_human', 'reason')).toContain('ALWAYS write in English');
  });

  it("pcp: record_pcp_intake's callerIsThePatient says who counts as the patient", () => {
    expect(field('pcp', 'record_pcp_intake', 'callerIsThePatient')).toMatch(/^TRUE only when the person ON THE PHONE is the patient/);
  });

  it('a field that had no description is not given one', () => {
    expect(field('pcp', 'record_pcp_intake', 'callerName')).toBeUndefined();
    expect(field('pcp', 'create_pcp_task', 'urgency')).toBeUndefined();
  });

  it("pcp's defaulted fields stay required, as the SDK made them", () => {
    // zod-to-json-schema would take these OUT of `required` (they carry
    // `.default()`), which is why the fix copies words instead of converting.
    // v204 adds callerStatedARequest to both, after the SDK's own list.
    expect((wireTool('pcp', 'create_pcp_task')!.parameters as Schema).required).toEqual(['narrative', 'urgency', 'disposition', 'callerStatedARequest']);
    expect((wireTool('pcp', 'handoff_to_pcp')!.parameters as Schema).required).toEqual(['narrative', 'urgency', 'callerStatedARequest']);
  });
});

describe('validation is the SDK zod parse, as it was', () => {
  const REFUSED = 'Invalid JSON input for tool';

  it('no-ivr: the runtime dispatches the answered-only disposition', async () => {
    const lane = built.get('no-ivr')!.lane;
    const result = await lane.agent.dispatch('record_answered_question', {});
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.output)).toMatchObject({ success: true, ticketCreated: false, callbackRequired: false });
  });

  it('no-ivr: emit_decision still refuses a decision_type outside its enum', async () => {
    const lane = built.get('no-ivr')!.lane;
    const refused = await lane.agent.dispatch('emit_decision', { decision_type: 'not_a_type', value: 'x' });
    expect(refused.output).toContain(REFUSED);
    const taken = await lane.agent.dispatch('emit_decision', { decision_type: 'urgency_classified', value: 'non-urgent' });
    expect(taken.output).not.toContain(REFUSED);
  });

  it('pcp: record_pcp_intake still refuses a date of birth not in YYYY-MM-DD, and a field it does not have', async () => {
    // v177: the same schema refuses the same inputs, and since then the
    // refusal names the field instead of the SDK's bare REFUSED string
    // (toolInputRefusal.ts). Through the runtime's own dispatch, so the
    // wrapper is proven to reach the binding the runtime uses.
    const lane = built.get('pcp')!.lane;
    const dob = JSON.parse((await lane.agent.dispatch('record_pcp_intake', { patientDob: '03/17/1973' })).output);
    expect(dob).toMatchObject({ success: false, refused: 'invalid_arguments', invalidFields: ['patientDob'] });
    const extra = JSON.parse((await lane.agent.dispatch('record_pcp_intake', { notAField: 'x' })).output);
    expect(extra).toMatchObject({ success: false, refused: 'invalid_arguments', invalidFields: ['notAField'] });
  });
});

describe('what the descriptions cost on the wire', () => {
  /**
   * A CEILING SET WHERE THE TOOLS NOW ARE, the way the prompt ceilings are
   * (pcpPromptRulings.test.ts): it asserts only that the tool definitions do
   * not grow while nobody is looking. Measured 2026-10-21 as
   * JSON.stringify(lane.agent.tools).length, runtime-owned tools included:
   *
   *   no-ivr   9,026 chars before -> 12,205 after   (+3,179, ~795 tokens)
   *   pcp      5,793 chars before ->  6,135 after   (+342,   ~85 tokens)
   *
   * For scale, the bound instructions are 24,437 (no-ivr) and 19,735 (pcp)
   * characters. Tool definitions sit outside the prompt, so the prompt
   * ceilings in noIvrPromptForGrok.test.ts and pcpPromptRulings.test.ts are
   * unaffected; this is the first ceiling on the tools themselves.
   */
  it.each([
    // Item #14 + main's appointment-access fields. Measured on the bound tools
    // after that merge: no-ivr 13,113 chars; pcp 6,879 chars. The ceiling
    // stays a ratchet, not a target — do not grow the descriptions to fill it.
    // v190 RAISED no-ivr once, 13,200 -> 13,650: create_ticket gained the
    // records requester and requester name (operator ruling 2026-11-09,
    // records never ring the on-call; who asked has to reach Medical Records).
    // Measured 13,569 after trimming the new descriptions to one line each.
    // v267 RAISED no-ivr once, 13,650 -> 14,050: record_answered_question
    // gained follow_up_owed, required on the wire, so the model says whether
    // anything is still owed before it closes a call as answered (6 after-hours
    // requests lost behind that record in 14 days). Measured 13,986.
    // v300 RAISED no-ivr once, 14,050 -> 15,550: two new TOOLS, not longer
    // descriptions — cancel_appointment and confirm_appointment (Wayne,
    // 2026-12-08: a cancel or confirm is done on the call, routing table
    // R-030). Measured 15,469 with one-sentence descriptions; each tool's
    // skeleton is most of it.
    // v340 RAISED no-ivr once, 15,550 -> 15,650: escalate_to_human gained
    // caller_language (Wayne, 2026-12-17: the interpreter takes "any language
    // that it hears"; naming the language is the model's job, not a regex's).
    // Measured 15,596 with its description cut to one short sentence.
    ['no-ivr', 15_650],
    // v197 RAISED pcp once, 7,000 -> 7,500: handle_patient_medical_records_request
    // gained the eight fields it asks for (operator, 2026-11-10, on PCP-82755:
    // the answers had nowhere to land). Measured 7,422 after cutting every new
    // description but three to nothing; the field skeletons are most of it.
    // v204 RAISED pcp once, 7,500 -> 7,800: create_pcp_task and handoff_to_pcp
    // gained callerStatedARequest (operator, 2026-11-11: "tickets that are
    // incomplete should not be filed"), required on the wire so the model
    // always says whether the caller stated a request. Measured 7,732 after
    // cutting its description to one short sentence.
    // v235 RAISED pcp once, 7,800 -> 8,000: record_pcp_intake gained
    // requestIsAboutAPatient and handle_patient_medical_records_request gained
    // patientDob (operator, 2026-11-14: ask the patient and the date of birth
    // before filing). Measured 7,927 after cutting the new description to one
    // sentence and giving patientDob none, as record_pcp_intake's has none.
    // v248 RAISED pcp once, 8,000 -> 8,200: callerStatedARequest's description
    // (on create_pcp_task and handoff_to_pcp) names the shapes the model read
    // as a request on all nine person-only PCP tickets of 2026-11-17 (a staff
    // member by name, a doctor, a technician, a department, customer service).
    // Measured 8,171. The wording is the one the offline A/B measured.
    ['pcp', 8_200],
  ] as const)('%s stays under %i characters', (slug, ceiling) => {
    expect(JSON.stringify(built.get(slug)!.lane.agent.tools).length).toBeLessThan(ceiling);
  });
});
