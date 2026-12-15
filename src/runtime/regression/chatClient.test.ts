import { afterEach, describe, expect, it, vi } from "vitest";
import { proofModelClient } from "./chatClient";

const TOOL = { type: "function", name: "lookup", description: "d", parameters: { type: "object", properties: {} } } as never;

function captureBody(): { bodies: Array<Record<string, unknown>> } {
  const seen = { bodies: [] as Array<Record<string, unknown>> };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      seen.bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
    }),
  );
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe("text proof model client", () => {
  it("turns reasoning off for OpenAI when the replay carries tools (400 otherwise)", async () => {
    const seen = captureBody();
    await proofModelClient({ provider: "openai", model: "m", apiKey: "k" }).chat({ system: "s", tools: [TOOL], messages: [] });
    expect(seen.bodies[0].reasoning_effort).toBe("none");
  });

  it("sends no reasoning field to xAI", async () => {
    const seen = captureBody();
    await proofModelClient({ provider: "xai", model: "m", apiKey: "k" }).chat({ system: "s", tools: [TOOL], messages: [] });
    expect(seen.bodies[0]).not.toHaveProperty("reasoning_effort");
  });
});
