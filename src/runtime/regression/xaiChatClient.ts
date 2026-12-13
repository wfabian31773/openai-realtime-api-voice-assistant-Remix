/**
 * The xAI chat-completions client the text harnesses share: the runtime
 * regression CLI (scripts/run-runtime-regression.ts) and the robot callers
 * (server/observatory/robotCallers.ts). Moved here from the CLI so both use
 * one wire mapping.
 */
import type { RegressionModelClient } from "./regressionRunner";
import type { GrokToolDefinition } from "../wireTypes";

/** Per-request deadline for the chat API. */
export const REQUEST_TIMEOUT_MS = 120_000;

export function xaiChatClient(apiKey: string, model: string): RegressionModelClient {
  return chatCompletionsClient({ url: "https://api.x.ai/v1/chat/completions", label: "xAI", apiKey, model });
}

/** The same wire mapping against OpenAI's chat completions (the robot callers' default). */
export function openAiChatClient(apiKey: string, model: string): RegressionModelClient {
  return chatCompletionsClient({ url: "https://api.openai.com/v1/chat/completions", label: "OpenAI", apiKey, model });
}

/** Any OpenAI-compatible chat-completions endpoint (xAI and OpenAI share the format). */
export function chatCompletionsClient(opts: { url: string; label: string; apiKey: string; model: string }): RegressionModelClient {
  const { url, label, apiKey, model } = opts;
  return {
    async chat({ system, tools, messages }) {
      const body = {
        model,
        messages: [
          { role: "system", content: system },
          ...messages.map((m) =>
            m.role === "tool"
              ? { role: "tool", tool_call_id: m.toolCallId, content: m.content }
              : m.role === "assistant"
                ? {
                    role: "assistant",
                    content: m.content,
                    tool_calls: m.toolCalls?.map((c) => ({
                      id: c.id,
                      type: "function",
                      function: { name: c.name, arguments: c.argumentsJson },
                    })),
                  }
                : m,
          ),
        ],
        tools: tools.map((t: GrokToolDefinition) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
      };
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        // A hung request must not hold a run (or its claim) open forever.
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`${label} chat completions ${res.status}: ${(await res.text()).slice(0, 300)}`);
      }
      const data = (await res.json()) as {
        choices: Array<{
          message: {
            content: string | null;
            tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
          };
        }>;
      };
      const msg = data.choices[0]?.message;
      return {
        content: msg?.content ?? null,
        toolCalls: (msg?.tool_calls ?? []).map((c) => ({
          id: c.id,
          name: c.function.name,
          argumentsJson: c.function.arguments,
        })),
      };
    },
  };
}
