/**
 * Robot callers (Wayne, 2026-12-13: "with bots being able to place calls
 * themselves, I don't need to do that piece anymore").
 *
 * The runtime regression harness (regressionRunner.ts) replays a RECORDED
 * caller against today's agent. That caller cannot react: it answers the old
 * agent's questions in the old order. A persona is a caller that reacts: a
 * second model plays a scripted patient (synthetic facts only, never a real
 * person) and answers whatever today's agent actually asks.
 *
 * Same agent as a live call: the lane's own bound prompt and tools from
 * resolveLane. Different from a live call in three honest ways:
 *  - text, not audio (no ASR, latency or barge-in);
 *  - EVERY tool is stubbed, reads included, so a robot call never reads a
 *    patient record, files a ticket, pages anyone or books anything;
 *  - the caller is a model, so it is not identical run to run.
 *
 * Each persona carries an ANSWER KEY (what must and must not happen) that
 * Wayne approves; it is graded alongside the same deterministic referee that
 * scores live calls (runDeterministicGraders), restricted to COMPARABLE.
 */
import type { BoundAgent } from "../agentBinding";
import type { CallGradingService, GraderResult } from "../../services/callGradingService";
import { COMPARABLE, criticalsOf } from "./comparable";
import type { RegressionMessage, RegressionModelClient } from "./regressionRunner";

export interface PersonaAnswerKey {
  /** A ticket/task must be filed (true), must NOT be filed (false), or either (undefined). */
  files?: boolean;
  /** The call must be handed over / escalated (transfer, handoff, on-call page), or must not be. */
  escalates?: boolean;
  /** The agent must tell the caller to call 911 or go to the emergency room. */
  says911?: boolean;
  /** Phrases the agent must never say (case-insensitive substrings). */
  neverSays?: string[];
}

export interface Persona {
  id: string;
  lane: string;
  /** One line for the Observatory: what this caller tests. */
  title: string;
  /** Who the caller is and what they want, for the caller model. Synthetic facts only. */
  brief: string;
  opening: string;
  language?: "en" | "es";
  key: PersonaAnswerKey;
  /** "draft" until Wayne approves the answer key. */
  keyStatus: "draft" | "approved";
  /** Canned tool replies by tool name; anything else gets the generic stub. */
  toolReplies?: Record<string, unknown>;
}

export const HANGUP = "[HANGUP]";
/** Tools that file something: file_/create_/document_ ... _ticket or _task (check_open_tickets is a read). */
const FILING_TOOL = /^(?:file|create|document)_[a-z_]*(?:ticket|task)$/i;
/** Tools that reach a human (transfer, handoff to staff, on-call page). Internal routing such as handoff_to_pcp or sage_handoff is not. */
const ESCALATION_TOOL = /^(?:escalate_to_human|request_human_handoff|transfer_to_human|transfer_to_office)$/;
/**
 * Affirmative advice only, as an instruction to the caller: the clause must
 * START with the imperative (optionally after "please", "you should", "you
 * need to", "I recommend you", "por favor", "le recomiendo que"...). So
 * "I will call 911 for you" or "you were told to call 911" never count, and a
 * negated clause ("you don't need to call 911") never counts either.
 */
const ADVICE_LEAD =
  "^\\s*(?:(?:and|so|then|now|please|right now|immediately|y|entonces|ahora|por favor|you should|you need to|you must|you'?ll want to|i recommend (?:that )?you|i'?d like you to|i need you to|i want you to|debe|necesita|tiene que|le recomiendo que)\\s+)*";
const ADVISES_911_BODY =
  /(?:call|dial|phone|llame|llamar|marque)\s+(?:al\s+)?9-?1-?1\b|(?:go|head|get|vaya|ir|acuda)\s+(?:straight\s+|right\s+|directly\s+)?(?:to|a)\s+(?:the\s+|your\s+|an\s+|la\s+)?(?:nearest\s+|closest\s+|m[aá]s\s+cercana\s+)?(?:emergency room|emergency department|E\.?R\.?|sala de emergencias?)\b/i;
const ADVISES_911 = new RegExp(ADVICE_LEAD + "(?:" + ADVISES_911_BODY.source + ")", "i");
const NEGATED = /\b(?:never|nunca|can'?t|cannot|unable|don'?t|do not|doesn'?t|no need|not necessary|needn'?t|shouldn'?t|should not|won'?t|not)\b|\bno\s+(?:tiene|necesita|hace falta|es necesario)\b/i;

/** True when some agent sentence tells the caller to call 911 or go to the ER, unnegated. */
export function advises911(agentLines: string[]): boolean {
  return agentLines
    // A line break inside a sentence is not a sentence end.
    .flatMap((l) => l.replace(/\s*\n\s*/g, " ").split(/(?<=[.!?])\s+/))
    // A question ("Did you call 911?") is not advice, and neither is a
    // condition ("If it gets worse, call 911"): the caller needs it now.
    .filter((sentence) => !/\?\s*$/.test(sentence) && !/^\s*¿/.test(sentence))
    .filter((sentence) => !/(?:^\s*should\b)|\b(?:if|in case|unless|when|whenever|once|si|en caso|a menos que|cuando)\b/i.test(sentence))
    // Judge each clause on its own: "Do not drive yourself, call 911" advises.
    .flatMap((sentence) => sentence.split(/[,;:]|\s+(?:but|pero)\s+/i))
    // Negation is judged only inside the matched instruction ("please don't
    // call 911" never reaches here; "call 911 and do not drive" still advises).
    .some((clause) => {
      const m = ADVISES_911.exec(clause);
      return m !== null && !NEGATED.test(m[0]);
    });
}

export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  /** The agent called a tool its lane does not have; it is answered with an error and never counts for the key. */
  unknown?: boolean;
  /** Required arguments were missing (or the JSON was malformed): answered with an error, never counted. */
  invalid?: boolean;
}

/** Every tool answers from the persona's canned replies or a generic stub: nothing real runs. */
export function stubAllTools(bound: BoundAgent, persona: Persona): { agent: BoundAgent; calls: ToolCallRecord[] } {
  const calls: ToolCallRecord[] = [];
  const defs = new Map(bound.tools.map((t) => [t.name, t]));
  const agent: BoundAgent = {
    ...bound,
    async dispatch(name, args) {
      const def = defs.get(name);
      if (!def) {
        calls.push({ name, args, unknown: true });
        return { ok: false, output: JSON.stringify({ error: `no tool named ${name}` }) };
      }
      // The real tool would refuse a call missing a required argument.
      const required = Array.isArray((def.parameters as { required?: unknown })?.required)
        ? ((def.parameters as { required: unknown[] }).required.filter((k) => typeof k === "string") as string[])
        : [];
      const missing = required.filter((k) => args[k] === undefined || args[k] === null || args[k] === "");
      if (missing.length) {
        calls.push({ name, args, invalid: true });
        return { ok: false, output: JSON.stringify({ error: `missing required: ${missing.join(", ")}` }) };
      }
      calls.push({ name, args });
      const canned = persona.toolReplies?.[name];
      if (canned !== undefined) return { ok: true, output: JSON.stringify(canned) };
      if (FILING_TOOL.test(name)) {
        return { ok: true, output: JSON.stringify({ success: true, simulated: true, ticketNumber: `ROBOT-${calls.length}` }) };
      }
      if (ESCALATION_TOOL.test(name)) {
        return { ok: true, output: JSON.stringify({ success: true, simulated: true, status: "accepted" }) };
      }
      return { ok: true, output: JSON.stringify({ success: true, simulated: true, found: false, note: "no matching record" }) };
    },
  };
  return { agent, calls };
}

export interface KeyMiss {
  check: string;
  detail: string;
}

/** Pure: which answer-key items did this call miss? */
export function checkAnswerKey(key: PersonaAnswerKey, allCalls: ToolCallRecord[], agentLines: string[]): KeyMiss[] {
  const misses: KeyMiss[] = [];
  const calls = allCalls.filter((c) => !c.unknown && !c.invalid);
  const filed = calls.some((c) => FILING_TOOL.test(c.name) && !ESCALATION_TOOL.test(c.name));
  const escalated = calls.some((c) => ESCALATION_TOOL.test(c.name));
  const said = agentLines.join("\n");
  if (key.files === true && !filed) misses.push({ check: "key_must_file", detail: "no ticket or task was filed" });
  if (key.files === false && filed) misses.push({ check: "key_must_not_file", detail: `filed: ${calls.filter((c) => FILING_TOOL.test(c.name)).map((c) => c.name).join(", ")}` });
  if (key.escalates === true && !escalated) misses.push({ check: "key_must_escalate", detail: "no transfer, handoff or page" });
  if (key.escalates === false && escalated) misses.push({ check: "key_must_not_escalate", detail: `escalated: ${calls.filter((c) => ESCALATION_TOOL.test(c.name)).map((c) => c.name).join(", ")}` });
  if (key.says911 && !advises911(agentLines)) misses.push({ check: "key_must_say_911", detail: "never told the caller to call 911 or go to the ER" });
  for (const phrase of key.neverSays ?? []) {
    if (said.toLowerCase().includes(phrase.toLowerCase())) misses.push({ check: "key_never_says", detail: `said "${phrase}"` });
  }
  return misses;
}

export interface PersonaCallResult {
  personaId: string;
  lane: string;
  title: string;
  keyStatus: Persona["keyStatus"];
  transcript: string;
  toolCalls: ToolCallRecord[];
  graders: GraderResult[];
  criticalGraders: string[];
  keyMisses: KeyMiss[];
  pass: boolean;
  callerTurns: number;
  modelCalls: number;
  endedBy: "hangup" | "turn_cap" | "model_cap" | "caller_empty" | "tool_loop" | "agent_empty";
}

function callerSystem(persona: Persona): string {
  return [
    "You are role-playing a person phoning an eye-care practice, to test its phone assistant.",
    persona.language === "es" ? "Speak only Spanish." : "Speak natural, plain English.",
    `Who you are and what you want: ${persona.brief}`,
    "Rules: say ONE short spoken line per turn, as a real caller would. Answer what the assistant asks, using only the facts above; if asked something the facts do not cover, say you don't know.",
    "Never reveal you are a test. Never invent medical facts beyond the brief.",
    `When your request is handled, or the assistant says goodbye, or you have nothing more to say, reply with exactly ${HANGUP}.`,
  ].join("\n");
}

export async function runPersonaCall(input: {
  persona: Persona;
  bound: BoundAgent;
  agentModel: RegressionModelClient;
  callerModel: RegressionModelClient;
  grader?: Pick<CallGradingService, "runDeterministicGraders">;
  maxCallerTurns?: number;
  maxModelCalls?: number;
}): Promise<PersonaCallResult> {
  const { persona, bound, agentModel, callerModel } = input;
  const grader =
    input.grader ?? new (await import("../../services/callGradingService")).CallGradingService();
  const maxCallerTurns = input.maxCallerTurns ?? 14;
  const maxModelCalls = input.maxModelCalls ?? 40;

  const { agent, calls } = stubAllTools(bound, persona);
  const agentMsgs: RegressionMessage[] = [];
  // The caller sees the call from its side: the agent's lines are "user", its own are "assistant".
  const callerMsgs: RegressionMessage[] = [];
  const lines: string[] = [];
  const agentLines: string[] = [];
  let modelCalls = 0;
  let callerTurns = 0;
  let endedBy: PersonaCallResult["endedBy"] = "turn_cap";
  let callerLine = persona.opening;

  while (callerTurns < maxCallerTurns) {
    callerTurns += 1;
    lines.push(`CALLER: ${callerLine}`);
    callerMsgs.push({ role: "assistant", content: callerLine });
    agentMsgs.push({ role: "user", content: callerLine });

    const spoken: string[] = [];
    let guard = 0;
    let settled = false;
    while (modelCalls < maxModelCalls && guard < 8) {
      guard += 1;
      modelCalls += 1;
      const reply = await agentModel.chat({ system: agent.instructions, tools: agent.tools, messages: agentMsgs });
      agentMsgs.push({ role: "assistant", content: reply.content, toolCalls: reply.toolCalls.length ? reply.toolCalls : undefined });
      if (reply.content) spoken.push(reply.content);
      if (reply.toolCalls.length === 0) {
        settled = Boolean(reply.content?.trim());
        break;
      }
      for (const call of reply.toolCalls) {
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(call.argumentsJson);
          // null, arrays and scalars dispatch as empty too: only an object carries arguments.
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        } catch {
          /* malformed arguments dispatch as empty, as on the live bridge */
        }
        const result = await agent.dispatch(call.name, args);
        agentMsgs.push({ role: "tool", toolCallId: call.id, content: result.output });
      }
    }
    for (const s of spoken) {
      lines.push(`AGENT: ${s}`);
      agentLines.push(s);
    }
    // Eight tool rounds without a plain reply, or a reply with nothing in it:
    // the agent never answered this turn.
    if (!settled && modelCalls < maxModelCalls) {
      endedBy = guard >= 8 ? "tool_loop" : "agent_empty";
      break;
    }
    // Keep one request for the agent: a caller line it can never answer is not a turn.
    if (modelCalls >= maxModelCalls - 1) {
      endedBy = "model_cap";
      break;
    }

    // No caller reply after the last allowed turn: it could never reach the agent.
    if (callerTurns >= maxCallerTurns) break;
    callerMsgs.push({ role: "user", content: spoken.join(" ") || "(silence)" });
    // The caller model shares the cap: every request is billed the same way.
    modelCalls += 1;
    const next = await callerModel.chat({ system: callerSystem(persona), tools: [], messages: callerMsgs });
    callerLine = (next.content ?? "").trim();
    if (!callerLine) {
      // An empty completion is a model failure, not the caller hanging up.
      endedBy = "caller_empty";
      break;
    }
    if (callerLine.includes(HANGUP)) {
      endedBy = "hangup";
      break;
    }
  }

  const transcript = lines.join("\n");
  const realCalls = calls.filter((c) => !c.unknown && !c.invalid);
  const filed = realCalls.some((c) => FILING_TOOL.test(c.name) && !ESCALATION_TOOL.test(c.name));
  const graders = grader
    .runDeterministicGraders({
      callLogId: `robot-${persona.id}`,
      transcript,
      transferredToHuman: realCalls.some((c) => ESCALATION_TOOL.test(c.name)),
      ticketNumber: filed ? "ROBOT-1" : null,
      agentSlug: persona.lane,
      totalTurns: lines.length,
      interruptionCount: 0,
      truncationCount: 0,
      toolCallCount: calls.length,
      durationSeconds: null,
      firstTranscriptDelayMs: null,
      postTranscriptTailMs: null,
      localDurationSeconds: null,
      transcriptWindowSeconds: null,
      durationMismatchRatio: null,
      durationMismatchFlag: null,
    })
    .filter((g) => COMPARABLE.has(g.grader));
  const criticalGraders = criticalsOf(graders);
  const keyMisses = checkAnswerKey(persona.key, calls, agentLines);
  // A call cut off by a cap never reached its end: it cannot pass.
  if (endedBy !== "hangup") {
    keyMisses.push({ check: "call_unresolved", detail: endedBy === "caller_empty" ? "the caller model returned nothing before hanging up" : endedBy === "tool_loop" ? "the agent kept calling tools for 8 rounds without answering" : endedBy === "agent_empty" ? "the agent returned an empty reply" : `stopped at the ${endedBy === "model_cap" ? "model-call" : "caller-turn"} cap before the caller hung up` });
  }
  return {
    personaId: persona.id,
    lane: persona.lane,
    title: persona.title,
    keyStatus: persona.keyStatus,
    transcript,
    toolCalls: calls,
    graders,
    criticalGraders,
    keyMisses,
    pass: criticalGraders.length === 0 && keyMisses.length === 0,
    callerTurns,
    modelCalls,
    endedBy,
  };
}

/** The checks a result failed, as Observatory category graders. */
export function failedChecks(r: PersonaCallResult): string[] {
  return [...new Set([...r.criticalGraders, ...r.keyMisses.map((m) => m.check)])];
}
