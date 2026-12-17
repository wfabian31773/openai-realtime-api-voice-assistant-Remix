/**
 * OpenAI-compatible chat-completions clients for the text harnesses. xAI and
 * OpenAI share the wire format, so one mapping serves both. Each request has a
 * hard deadline: a hung request must never hold a proof run open.
 */
import type { RegressionModelClient } from "./regressionRunner";
import type { GrokToolDefinition } from "../wireTypes";

export const REQUEST_TIMEOUT_MS = 120_000;

/**
 * OpenAI's reasoning models refuse function tools on /v1/chat/completions
 * unless reasoning is off: "Function tools with reasoning_effort are not
 * supported for gpt-5.6-luna … set reasoning_effort to 'none'" (400, every
 * text proof on 2026-12-15). xAI takes no such field, and older OpenAI
 * models (gpt-4o, gpt-5) reject "none", so it is sent only to gpt-5.1 and up.
 */
export function takesReasoningNone(model: string): boolean {
  return /^gpt-5\.[1-9]/.test(model);
}

export function chatCompletionsClient(opts: {
  url: string;
  label: string;
  apiKey: string;
  model: string;
  reasoningEffort?: "none";
}): RegressionModelClient {
  const { url, label, apiKey, model, reasoningEffort } = opts;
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
        ...(reasoningEffort && tools.length ? { reasoning_effort: reasoningEffort } : {}),
      };
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`${label} chat completions ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = (await res.json()) as {
        choices: Array<{ message: { content: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
      };
      const msg = data.choices[0]?.message;
      return {
        content: msg?.content ?? null,
        toolCalls: (msg?.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function.name, argumentsJson: c.function.arguments })),
      };
    },
  };
}

export type ProofModelConfig = { provider: "openai" | "xai"; model: string; apiKey: string };

/** OpenAI's low-cost text model the app already runs (shadow router's low tier). */
export const DEFAULT_OPENAI_PROOF_MODEL = "gpt-5.6-luna";

/**
 * The model text proofs run on. Default OpenAI with the existing key (Wayne
 * 2026-12-13: account and credits already there). PROOF_MODEL overrides the
 * model; PROOF_PROVIDER=xai switches to Grok (needs XAI_API_KEY and
 * PROOF_MODEL or XAI_REGRESSION_MODEL).
 */
export function proofModelConfig(env: Record<string, string | undefined> = process.env): ProofModelConfig | { off: string } {
  const provider = (env.PROOF_PROVIDER ?? "openai").toLowerCase();
  if (provider === "xai") {
    const model = env.PROOF_MODEL || env.XAI_REGRESSION_MODEL;
    if (!env.XAI_API_KEY) return { off: "XAI_API_KEY not set" };
    if (!model) return { off: "PROOF_MODEL not set" };
    return { provider: "xai", model, apiKey: env.XAI_API_KEY };
  }
  if (provider !== "openai") return { off: `PROOF_PROVIDER '${provider}' is not openai or xai` };
  if (!env.OPENAI_API_KEY) return { off: "OPENAI_API_KEY not set" };
  return { provider: "openai", model: env.PROOF_MODEL || DEFAULT_OPENAI_PROOF_MODEL, apiKey: env.OPENAI_API_KEY };
}

export function proofModelClient(cfg: ProofModelConfig): RegressionModelClient {
  return cfg.provider === "xai"
    ? chatCompletionsClient({ url: "https://api.x.ai/v1/chat/completions", label: "xAI", apiKey: cfg.apiKey, model: cfg.model })
    : chatCompletionsClient({ url: "https://api.openai.com/v1/chat/completions", label: "OpenAI", apiKey: cfg.apiKey, model: cfg.model, ...(takesReasoningNone(cfg.model) ? { reasoningEffort: "none" as const } : {}) });
}
