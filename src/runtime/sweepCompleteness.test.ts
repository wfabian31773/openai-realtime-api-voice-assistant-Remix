/**
 * v314 (Support Desk, Dec 10): a swept ticket's DOB and need are counted, and
 * dropped only when Wayne turns the lever on. Ids are from the nine closed
 * tickets; transcripts are synthetic.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { missingIntake, sweepRequiresComplete, INTAKE_HANGUP_EXEMPT_LANES } from "./sweepCompleteness";
import { runRequestSweep, type SweepFiler } from "./sweepRunner";
import { SWEPT_TICKET_DESCRIPTION } from "./requestSweep";
import type { VoiceCallRecord } from "./mediaStreamBridge";
import { rememberVerifiedIdentity, resetVerifiedIdentities } from "../tools/verifiedIdentity";
import { resetDraftedRequests } from "../tools/draftedRequest";

const { durableFile } = vi.hoisted(() => ({ durableFile: vi.fn() }));
vi.mock("../services/durableTicketFiling", () => ({ createTicketDurable: durableFile }));

describe("missingIntake", () => {
  const base = { slug: "optical", description: "Needs a frame adjustment", patientBirthYear: "1950" };
  it("a complete swept ticket lacks nothing", () => expect(missingIntake(base)).toEqual([]));
  it("VA-89848 shape: a stated need and no date of birth", () =>
    expect(missingIntake({ ...base, patientBirthYear: undefined })).toEqual(["dob"]));
  it("VA-91616 / VA-92045 shape: a date and a placeholder need", () =>
    expect(missingIntake({ ...base, description: SWEPT_TICKET_DESCRIPTION })).toEqual(["need"]));
  it("VA-84682 shape: neither", () =>
    expect(missingIntake({ ...base, patientBirthYear: undefined, description: SWEPT_TICKET_DESCRIPTION })).toEqual(["dob", "need"]));
  it("an urgent ticket is never counted (ai-bridge #124)", () =>
    expect(missingIntake({ slug: "optical", priority: "urgent", description: SWEPT_TICKET_DESCRIPTION })).toEqual([]));
  it("the Research hang-up exception stands", () => {
    expect(INTAKE_HANGUP_EXEMPT_LANES.has("research")).toBe(true);
    expect(missingIntake({ slug: "research", description: SWEPT_TICKET_DESCRIPTION })).toEqual([]);
  });
  it("lanes outside the four queue lines are not judged", () => expect(missingIntake({ slug: "pcp" })).toEqual([]));
  it("the lever reads the environment and defaults to report", () => {
    expect(sweepRequiresComplete({})).toBe(false);
    expect(sweepRequiresComplete({ SWEEP_REQUIRE_COMPLETE: "on" })).toBe(true);
  });
});

const SID = "CA00000000000000000000000000000314";
const record = (over: Partial<VoiceCallRecord> = {}): VoiceCallRecord => ({
  callSid: SID, streamSid: "MZ0", slug: "records", callerPhone: "+15555550100", dialedNumber: "+15555550199",
  outcome: "caller_hangup", transcript: "AGENT: How can I help?\nCALLER: Yes hi, I was calling about the paperwork thing from last month, can someone get back to me.", toolEvents: [],
  agentTurns: 2, interruptions: 0, startedAtMs: 1_000, endedAtMs: 61_000, ...over,
});
const filer = (): SweepFiler & { calls: unknown[] } => {
  const calls: unknown[] = [];
  const fn = (async (t: unknown) => { calls.push(t); return { success: true, ticketNumber: "VA-1" }; }) as SweepFiler & { calls: unknown[] };
  fn.calls = calls;
  return fn;
};

describe("the sweep: report by default, drop only on the lever", () => {
  let info: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetVerifiedIdentities(); resetDraftedRequests();
    rememberVerifiedIdentity(SID, { firstName: "Testpatient", lastName: "Example", dateOfBirth: "1950-01-02", certain: true });
    info = vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => { delete process.env.SWEEP_REQUIRE_COMPLETE; info.mockRestore(); resetVerifiedIdentities(); });

  it("default: an incomplete records hang-up still files, and is counted", async () => {
    const f = filer();
    const out = await runRequestSweep(record(), f);
    expect(out.filed).toBe(true);
    expect(info.mock.calls.map((c: unknown[]) => String(c[0])).some((l: string) => /\[SWEEP INCOMPLETE\] records: missing=need mode=report filed/.test(l))).toBe(true);
  });

  it("a call missing BOTH is counted before the v303 no-DOB drop (Codex P2 on #577)", async () => {
    resetVerifiedIdentities();
    rememberVerifiedIdentity(SID, { firstName: "Testpatient", lastName: "Example", dateOfBirth: "", certain: true });
    const f = filer();
    const out = await runRequestSweep(record(), f);
    expect(out).toEqual({ filed: false, reason: "no-dob" });
    expect(info.mock.calls.map((c: unknown[]) => String(c[0])).some((l: string) => /\[SWEEP INCOMPLETE\] records: missing=dob\+need mode=report dropped/.test(l)) ||
      info.mock.calls.map((c: unknown[]) => String(c[0])).some((l: string) => /\[SWEEP INCOMPLETE\] records: missing=dob mode=report dropped/.test(l))).toBe(true);
  });

  it("Wayne 2026-12-10: the sweep never files a number the caller rejected", async () => {
    const f = filer();
    const out = await runRequestSweep(record({ callerPhone: "+19095550100",
      transcript: "AGENT: Is the number ending in 0100 the best one to reach you?\nCALLER: No, that's not right, and I was calling about the paperwork thing from last month." }), f);
    expect(out.filed).toBe(true);
    const t = f.calls[0] as { patientPhone: string; staffNote?: string };
    expect(t.patientPhone).toBe("not provided");
    expect(String(t.staffNote)).toContain("staff need to get a good callback number");
  });

  it("lever on: the same call is dropped as incomplete-intake", async () => {
    process.env.SWEEP_REQUIRE_COMPLETE = "on";
    const f = filer();
    const out = await runRequestSweep(record(), f);
    expect(out).toEqual({ filed: false, reason: "incomplete-intake" });
    expect(f.calls).toHaveLength(0);
  });
});
