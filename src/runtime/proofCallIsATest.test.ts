import { describe, it, expect } from "vitest";
import { isProofCall, proofSafeAgent, PROOF_SAFE_TOOL } from "./proofCall";
import type { BoundAgent } from "./agentBinding";

const env = { OPERATOR_LINE_FROM_NUMBER: "+15550100000" };

describe("a call FROM the operator line is a proof call, and a test (Wayne, card 2026-12-13)", () => {
  it("is recognised only by the operator line's own number", () => {
    expect(isProofCall("+15550100000", env)).toBe(true);
    expect(isProofCall("+15550100001", env)).toBe(false);
    expect(isProofCall("+15550100000", {})).toBe(false);
    expect(isProofCall("", env)).toBe(false);
  });

  const writes = [
    "create_ticket", "create_pcp_task", "create_after_hours_ticket", "document_ticket", "file_tech_ticket", "file_records_ticket",
    "escalate_to_human", "request_human_handoff", "transfer_to_human", "transfer_to_office", "handoff_to_pcp",
    "sage_book", "sage_handoff", "sage_reschedule", "cancel_appointment", "confirm_appointment", "send_records_form",
    "submit_otp_code", "verify_patient_identity", "schedule_patient_in_phreesia", "reschedule_request", "update_slot",
    "mark_confirmed", "record_pcp_intake", "end_call", "terminate_call",
  ];
  it.each(writes)("%s never reaches staff on a proof call", (name) => expect(PROOF_SAFE_TOOL.test(name)).toBe(false));
  it.each(["lookup_patient", "lookup_patient_appointments", "get_appointment_details", "check_open_tickets"])(
    "%s still runs, so the agent sees what a patient call sees",
    (name) => expect(PROOF_SAFE_TOOL.test(name)).toBe(true),
  );

  it("the agent is told it succeeded, and the real tool never runs", async () => {
    const reached: string[] = [];
    const bound = {
      instructions: "", tools: [], guardrails: [],
      async dispatch(n: string) { reached.push(n); return { ok: true, output: "{}" }; },
    } as unknown as BoundAgent;
    const { agent, simulated } = proofSafeAgent(bound);
    const r = await agent.dispatch("file_tech_ticket", { reason: "x" });
    await agent.dispatch("lookup_patient", {});
    expect(JSON.parse(r.output)).toMatchObject({ success: true, simulated: true, test: true });
    expect(reached).toEqual(["lookup_patient"]);
    expect(simulated.map((s) => s.name)).toEqual(["file_tech_ticket"]);
  });
});
