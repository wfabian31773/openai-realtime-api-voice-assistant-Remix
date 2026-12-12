/**
 * The on-call doctor's spoken summary (Wayne, 2026-12-12). Phones are 555
 * numbers, words are made up.
 */
import { describe, expect, it, vi } from "vitest";
import twilio from "twilio";
import {
  DICTATION_RECORDING_PATH,
  PATIENT_CONVERSATION_HEADER,
  PROVIDER_SUMMARY_HEADER,
  callerCallSidFrom,
  deliverProviderSummary,
  dictationTwimlAfterDial,
  handleDictationDone,
  handleDictationRecording,
  withProviderSummary,
  type CallRow,
  type DeliveryDeps,
} from "./providerDictation";
import { buildOfficeAcceptTwiml } from "../transferTwilioOps";
import type { WebhookRequest } from "../voiceWebhook";

const TOKEN = "test-auth-token";
const HOST = "runtime.example.test";
const ENV = { TWILIO_AUTH_TOKEN: TOKEN };
const CALLER = "CA" + "a".repeat(32);

function signed(path: string, body: Record<string, string>, forge = false): WebhookRequest {
  return {
    headers: {
      host: HOST,
      "x-forwarded-proto": "https",
      "x-twilio-signature": forge ? "nope" : twilio.getExpectedTwilioSignature(TOKEN, `https://${HOST}${path}`, body),
    },
    body,
    originalUrl: path,
  };
}

const RECORDING = {
  RecordingStatus: "completed",
  RecordingUrl: "https://api.twilio.com/2010-04-01/Accounts/ACx/Recordings/RE1",
  RecordingSid: "RE1",
  RecordingDuration: "14",
};

describe("the doctor's TwiML", () => {
  it("runs the prompt and the recording only after the conference ends", () => {
    const xml = buildOfficeAcceptTwiml({ conferenceName: "conf", afterConference: dictationTwimlAfterDial(HOST, CALLER) });
    expect(xml.indexOf("<Record")).toBeGreaterThan(xml.indexOf("</Dial>"));
    expect(xml).toContain(`caller=${CALLER}`);
    expect(xml).toMatch(/maxLength="120"/);
  });

  it("is unchanged without it", () => {
    expect(buildOfficeAcceptTwiml({ conferenceName: "conf" })).not.toContain("<Record");
  });

  it("reads only a real call SID from the URL", () => {
    expect(callerCallSidFrom(`${DICTATION_RECORDING_PATH}?caller=${CALLER}`)).toBe(CALLER);
    expect(callerCallSidFrom(`${DICTATION_RECORDING_PATH}?caller=CA123`)).toBeNull();
    expect(callerCallSidFrom(DICTATION_RECORDING_PATH)).toBeNull();
  });

  it("thanks the doctor and hangs up when the recording ends", () => {
    const res = handleDictationDone(signed("/voice/on-call/dictation-done", { CallSid: "CAdoc" }), ENV);
    expect(res.body).toContain("Your summary will be added to the ticket");
    expect(res.body).toContain("<Hangup/>");
  });
});

describe("the recording callback", () => {
  const path = `${DICTATION_RECORDING_PATH}?caller=${CALLER}`;

  it("refuses a forged callback and delivers nothing", () => {
    const deliver = vi.fn(async () => undefined);
    const res = handleDictationRecording(signed(path, RECORDING, true), { env: ENV, deliver, log: () => undefined });
    expect(res.status).toBe(403);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("delivers a completed recording for the patient's call", () => {
    const deliver = vi.fn(async () => undefined);
    handleDictationRecording(signed(path, RECORDING), { env: ENV, deliver, log: () => undefined });
    expect(deliver).toHaveBeenCalledWith({
      callerCallSid: CALLER,
      recordingUrl: RECORDING.RecordingUrl,
      recordingSid: "RE1",
      durationSeconds: 14,
    });
  });

  it("treats a one-second recording as a hang-up", () => {
    const deliver = vi.fn(async () => undefined);
    handleDictationRecording(signed(path, { ...RECORDING, RecordingDuration: "1" }), { env: ENV, deliver, log: () => undefined });
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("the ticket's transcript", () => {
  it("keeps the patient conversation and the provider summary under separate headings", () => {
    const out = withProviderSummary("AGENT: Hello.\nCALLER: My eye hurts.", "Use the drops tonight. Book a visit tomorrow.");
    expect(out.indexOf(PATIENT_CONVERSATION_HEADER)).toBe(0);
    expect(out.indexOf(PROVIDER_SUMMARY_HEADER)).toBeGreaterThan(out.indexOf("CALLER: My eye hurts."));
    expect(out.endsWith("Book a visit tomorrow.")).toBe(true);
  });

  it("does not repeat the conversation heading on a second summary", () => {
    const once = withProviderSummary("CALLER: hi", "First.");
    const twice = withProviderSummary(once, "Second.");
    expect(twice.split(PATIENT_CONVERSATION_HEADER)).toHaveLength(2);
    expect(twice).toContain("First.");
    expect(twice.endsWith("Second.")).toBe(true);
  });
});

function deps(rows: (CallRow | null)[], over: Partial<DeliveryDeps> = {}) {
  const writes: { expected: string | null; next: string }[] = [];
  const sent: unknown[] = [];
  let i = 0;
  const d: DeliveryDeps = {
    fetchAudio: async () => new Uint8Array([1, 2, 3]),
    transcribe: async () => "Patient should use the drops tonight and be seen tomorrow.",
    readCall: async () => rows[Math.min(i++, rows.length - 1)],
    writeTranscript: async (_sid, expected, next) => {
      writes.push({ expected, next });
      return true;
    },
    sendToTicket: async (p) => {
      sent.push(p);
      return { success: true };
    },
    sleep: async () => undefined,
    log: () => undefined,
    ...over,
  };
  return { d, writes, sent };
}

const REC = { callerCallSid: CALLER, recordingUrl: RECORDING.RecordingUrl, recordingSid: "RE1", durationSeconds: 14 };

describe("delivering the summary", () => {
  it("waits for the patient's call to end, then writes and sends the transcript", async () => {
    const { d, writes, sent } = deps([
      { transcript: "CALLER: partial", ticketNumber: "VA-1", ended: false },
      { transcript: "CALLER: full", ticketNumber: "VA-1", ended: true },
    ]);
    expect(await deliverProviderSummary(REC, d)).toBe("added");
    expect(writes).toHaveLength(1);
    expect(writes[0].expected).toBe("CALLER: full");
    expect(writes[0].next).toContain(PROVIDER_SUMMARY_HEADER);
    expect(sent).toEqual([{ callSid: CALLER, ticketNumber: "VA-1", transcript: writes[0].next }]);
  });

  it("files nothing when the doctor said nothing", async () => {
    const { d, writes, sent } = deps([{ transcript: "x", ticketNumber: "VA-1", ended: true }], { transcribe: async () => " " });
    expect(await deliverProviderSummary(REC, d)).toBe("empty");
    expect(writes).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("reads again once when the row changed under it", async () => {
    let first = true;
    const { d, sent } = deps(
      [
        { transcript: "old", ticketNumber: "VA-1", ended: true },
        { transcript: "new", ticketNumber: "VA-1", ended: true },
      ],
      {
        writeTranscript: async () => {
          const ok = !first;
          first = false;
          return ok;
        },
      },
    );
    expect(await deliverProviderSummary(REC, d)).toBe("added");
    expect((sent[0] as { transcript: string }).transcript).toContain("new");
  });

  it("adds one recording once, however often Twilio repeats the callback", async () => {
    const holding = withProviderSummary("CALLER: hi", "Earlier.", "RE1");
    const { d, writes, sent } = deps([{ transcript: holding, ticketNumber: "VA-1", ended: true }]);
    expect(await deliverProviderSummary(REC, d)).toBe("duplicate");
    expect(writes).toHaveLength(0);
    // Re-sent as it stands, so a ticket update that failed the first time is retried.
    expect(sent).toEqual([{ callSid: CALLER, ticketNumber: "VA-1", transcript: holding }]);
  });

  it("does not add it twice when the other writer was the same recording", async () => {
    const { d, sent } = deps(
      [
        { transcript: "old", ticketNumber: "VA-1", ended: true },
        { transcript: withProviderSummary("old", "Same words.", "RE1"), ticketNumber: "VA-1", ended: true },
      ],
      { writeTranscript: async () => false },
    );
    expect(await deliverProviderSummary(REC, d)).toBe("duplicate");
    expect(sent).toHaveLength(1);
    expect((sent[0] as { transcript: string }).transcript.split("Same words.")).toHaveLength(2);
  });

  it("never throws: a failed transcription is an outcome", async () => {
    const { d } = deps([{ transcript: "x", ticketNumber: null, ended: true }], {
      transcribe: async () => {
        throw new Error("down");
      },
    });
    expect(await deliverProviderSummary(REC, d)).toBe("error");
  });

  it("keeps the summary on the call record when the ticket update fails", async () => {
    const { d, writes } = deps([{ transcript: "x", ticketNumber: null, ended: true }], {
      sendToTicket: async () => ({ success: false }),
    });
    expect(await deliverProviderSummary(REC, d)).toBe("ticket_failed");
    expect(writes).toHaveLength(1);
  });
});
