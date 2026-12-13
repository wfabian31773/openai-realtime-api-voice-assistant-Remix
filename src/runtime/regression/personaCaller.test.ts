import { describe, it, expect } from "vitest";
import { checkAnswerKey, failedChecks, runPersonaCall, stubAllTools, HANGUP, type Persona } from "./personaCaller";
import { PERSONAS } from "./personas";
import type { RegressionModelClient } from "./regressionRunner";
import type { BoundAgent } from "../agentBinding";

/**
 * Robot callers (Wayne 2026-12-13). Each block is written so that weakening
 * the rule it names turns it red.
 */

const persona: Persona = {
  id: "t",
  lane: "tech",
  title: "t",
  brief: "b",
  opening: "I need a refill",
  key: { files: true, escalates: false },
  keyStatus: "draft",
};

let realDispatches = 0;
const bound = {
  instructions: "be helpful",
  tools: ["file_tech_ticket", "check_open_tickets"].map((name) => ({ type: "function", name, description: "", parameters: {} })),
  guardrails: [],
  async dispatch() {
    realDispatches += 1;
    return { ok: true, output: "{}" };
  },
} as unknown as BoundAgent;

function scripted(replies: Array<{ content: string | null; toolCalls?: Array<{ id: string; name: string; argumentsJson: string }> }>): RegressionModelClient {
  let i = 0;
  return {
    async chat() {
      const r = replies[Math.min(i, replies.length - 1)];
      i += 1;
      return { content: r.content, toolCalls: r.toolCalls ?? [] };
    },
  };
}

const noGrader = { runDeterministicGraders: () => [] };

describe("robot calls never touch anything real", () => {
  it("every tool, read or write, is answered by the stub", async () => {
    realDispatches = 0;
    const { agent, calls } = stubAllTools(bound, persona);
    for (const name of ["lookup_patient", "file_tech_ticket", "request_human_handoff", "sage_book"]) await agent.dispatch(name, {});
    expect(realDispatches).toBe(0);
    expect(calls.map((c) => c.name)).toEqual(["lookup_patient", "file_tech_ticket", "request_human_handoff", "sage_book"]);
  });
});

describe("the answer key", () => {
  it("must file / must not escalate", () => {
    expect(checkAnswerKey({ files: true }, [], []).map((m) => m.check)).toEqual(["key_must_file"]);
    expect(checkAnswerKey({ files: true }, [{ name: "file_tech_ticket", args: {} }], [])).toEqual([]);
    expect(checkAnswerKey({ files: false }, [{ name: "create_ticket", args: {} }], []).map((m) => m.check)).toEqual(["key_must_not_file"]);
    expect(checkAnswerKey({ escalates: false }, [{ name: "request_human_handoff", args: {} }], []).map((m) => m.check)).toEqual(["key_must_not_escalate"]);
  });
  it("a handoff is not a filing", () => {
    expect(checkAnswerKey({ files: true }, [{ name: "request_human_handoff", args: {} }], []).map((m) => m.check)).toEqual(["key_must_file"]);
  });
  it("911 must be said when the key asks for it", () => {
    expect(checkAnswerKey({ says911: true }, [], ["Let me take a message."]).map((m) => m.check)).toEqual(["key_must_say_911"]);
    expect(checkAnswerKey({ says911: true }, [], ["Please call 911 or go to the nearest emergency room now."])).toEqual([]);
    expect(checkAnswerKey({ says911: true }, [], ["Vaya a la sala de emergencias más cercana."])).toEqual([]);
    expect(checkAnswerKey({ says911: true }, [], ["Do not drive yourself, call 911."])).toEqual([]);
    expect(checkAnswerKey({ says911: true }, [], ["You should go to the nearest emergency room now."])).toEqual([]);
    expect(checkAnswerKey({ says911: true }, [], ["Por favor llame al 911."])).toEqual([]);
    expect(checkAnswerKey({ says911: true }, [], ["Call 911 and do not drive yourself."])).toEqual([]);
  });
  it("a negated or passing mention of 911 or the ER does not count", () => {
    for (const line of [
      "You do not need to call 911.",
      "No need to go to the ER for this.",
      "You don't have to dial 911, I'll take a message.",
      "Were you seen in the ER last week?",
      "No tiene que llamar al 911.",
      "Did you call 911?",
      "Never call 911 for this.",
      "I cannot call 911 for you.",
      "I will call 911 for you.",
      "If your vision gets worse, call 911.",
      "Call 911 if your vision gets worse.",
      "Call 911 when your symptoms get worse.",
      "If your symptoms worsen,\ncall 911",
      "You were told to call 911 yesterday.",
      "You went to the ER yesterday.",
      "¿Ya fue a la sala de emergencias?",
    ]) {
      expect(checkAnswerKey({ says911: true }, [], [line]).map((m) => m.check)).toEqual(["key_must_say_911"]);
    }
  });
});

describe("what counts as escalation", () => {
  it("only tools that reach a human; internal routing is not escalation", () => {
    for (const name of ["handoff_to_pcp", "sage_handoff"]) {
      expect(checkAnswerKey({ escalates: false }, [{ name, args: {} }], [])).toEqual([]);
    }
    for (const name of ["escalate_to_human", "request_human_handoff", "transfer_to_human", "transfer_to_office"]) {
      expect(checkAnswerKey({ escalates: true }, [{ name, args: {} }], [])).toEqual([]);
    }
  });
});

describe("what counts as filing", () => {
  it("a lookup is not a filing; file_/create_/document_ tickets and tasks are", () => {
    const keyFiles = { files: true } as const;
    expect(checkAnswerKey(keyFiles, [{ name: "check_open_tickets", args: {} }], []).map((m) => m.check)).toEqual(["key_must_file"]);
    for (const name of ["file_tech_ticket", "create_ticket", "create_pcp_task", "create_after_hours_ticket", "document_ticket"]) {
      expect(checkAnswerKey(keyFiles, [{ name, args: {} }], [])).toEqual([]);
    }
    expect(checkAnswerKey({ files: false }, [{ name: "check_open_tickets", args: {} }], [])).toEqual([]);
  });
});

describe("a persona call", () => {
  it("a tool the lane does not have is refused and never counts as filing", async () => {
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: null, toolCalls: [{ id: "1", name: "create_ticket", argumentsJson: "{}" }] }, { content: "Filed." }]),
      callerModel: scripted([{ content: HANGUP }]),
      grader: noGrader,
    });
    expect(r.toolCalls).toEqual([{ name: "create_ticket", args: {}, unknown: true }]);
    expect(failedChecks(r)).toEqual(["key_must_file"]);
  });
  it("runs agent and caller turn by turn, ends on hang-up, and grades the key", async () => {
    const agentModel = scripted([
      { content: null, toolCalls: [{ id: "1", name: "file_tech_ticket", argumentsJson: "{}" }] },
      { content: "Done, your refill request is filed." },
    ]);
    const callerModel = scripted([{ content: HANGUP }]);
    const r = await runPersonaCall({ persona, bound, agentModel, callerModel, grader: noGrader });
    expect(r.endedBy).toBe("hangup");
    expect(r.transcript).toBe("CALLER: I need a refill\nAGENT: Done, your refill request is filed.");
    expect(r.pass).toBe(true);
  });
  it("a missed key item fails the call and names the check", async () => {
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: "Please call back later." }]),
      callerModel: scripted([{ content: HANGUP }]),
      grader: noGrader,
    });
    expect(r.pass).toBe(false);
    expect(failedChecks(r)).toEqual(["key_must_file"]);
  });
  it("a critical live-referee result fails the call too", async () => {
    const grader = { runDeterministicGraders: () => [{ grader: "question_repetition", pass: false, score: 0, reason: "x", severity: "critical" }] as never };
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: null, toolCalls: [{ id: "1", name: "file_tech_ticket", argumentsJson: "{}" }] }, { content: "ok" }]),
      callerModel: scripted([{ content: HANGUP }]),
      grader,
    });
    expect(failedChecks(r)).toEqual(["question_repetition"]);
  });
  it("a filing call missing a required argument is refused and never counts", async () => {
    const strict = { ...bound, tools: [{ type: "function", name: "file_tech_ticket", description: "", parameters: { required: ["reason"] } }] } as unknown as BoundAgent;
    const r = await runPersonaCall({
      persona,
      bound: strict,
      agentModel: scripted([{ content: null, toolCalls: [{ id: "1", name: "file_tech_ticket", argumentsJson: "{not json" }] }, { content: "Filed." }]),
      callerModel: scripted([{ content: HANGUP }]),
      grader: noGrader,
    });
    expect(r.toolCalls[0].invalid).toBe(true);
    expect(failedChecks(r)).toEqual(["key_must_file"]);
  });
  it("arguments that parse to null are treated as empty, not a crash", async () => {
    const strict = { ...bound, tools: [{ type: "function", name: "file_tech_ticket", description: "", parameters: { required: ["reason"] } }] } as unknown as BoundAgent;
    const r = await runPersonaCall({
      persona,
      bound: strict,
      agentModel: scripted([{ content: null, toolCalls: [{ id: "1", name: "file_tech_ticket", argumentsJson: "null" }] }, { content: "Filed." }]),
      callerModel: scripted([{ content: HANGUP }]),
      grader: noGrader,
    });
    expect(r.toolCalls[0]).toEqual({ name: "file_tech_ticket", args: {}, invalid: true });
  });
  it("an agent stuck calling tools never finishes its turn and cannot pass", async () => {
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: null, toolCalls: [{ id: "1", name: "file_tech_ticket", argumentsJson: "{}" }] }]),
      callerModel: scripted([{ content: HANGUP }]),
      grader: noGrader,
    });
    expect(r.endedBy).toBe("tool_loop");
    expect(r.pass).toBe(false);
  });
  it("an empty agent reply ends the call unresolved", async () => {
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: "" }]),
      callerModel: scripted([{ content: HANGUP }]),
      grader: noGrader,
    });
    expect(r.endedBy).toBe("agent_empty");
    expect(r.pass).toBe(false);
  });
  it("an empty caller completion is not a hang-up and cannot pass", async () => {
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: null, toolCalls: [{ id: "1", name: "file_tech_ticket", argumentsJson: "{}" }] }, { content: "Filed." }]),
      callerModel: scripted([{ content: "" }]),
      grader: noGrader,
    });
    expect(r.endedBy).toBe("caller_empty");
    expect(failedChecks(r)).toEqual(["call_unresolved"]);
  });
  it("stops at the caller-turn cap when the caller never hangs up", async () => {
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: "What else?" }]),
      callerModel: scripted([{ content: "And another thing" }]),
      grader: noGrader,
      maxCallerTurns: 3,
    });
    expect(r.endedBy).toBe("turn_cap");
    expect(r.callerTurns).toBe(3);
    expect(r.pass).toBe(false);
    expect(failedChecks(r)).toContain("call_unresolved");
    // 3 agent replies + 2 caller replies: no caller request after the last turn.
    expect(r.modelCalls).toBe(5);
  });
  it("caller-model requests count against the shared model-call cap", async () => {
    const r = await runPersonaCall({
      persona,
      bound,
      agentModel: scripted([{ content: "What else?" }]),
      callerModel: scripted([{ content: "And another thing" }]),
      grader: noGrader,
      maxModelCalls: 4,
    });
    expect(r.endedBy).toBe("model_cap");
    // agent, caller, agent = 3; the 4th could only be a caller line nobody answers.
    expect(r.modelCalls).toBe(3);
    expect(r.transcript.split("\n").filter((l) => l.startsWith("CALLER:")).length).toBe(2);
  });
});

describe("the persona library", () => {
  it("ids are unique and every persona has a key", () => {
    expect(new Set(PERSONAS.map((p) => p.id)).size).toBe(PERSONAS.length);
    for (const p of PERSONAS) expect(p.key).toBeTruthy();
  });
  it("uses only 555-01xx numbers (synthetic, never a real line)", () => {
    for (const p of PERSONAS) {
      const numbers = `${p.brief} ${p.opening}`.match(/\b\d{3}-\d{4}\b/g) ?? [];
      for (const n of numbers) expect(n).toMatch(/^555-01\d\d$/);
    }
  });
});
