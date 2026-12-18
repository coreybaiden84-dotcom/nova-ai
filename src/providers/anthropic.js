import Anthropic from "@anthropic-ai/sdk";
import { CLAUDE_FALLBACK_MODELS } from "../models.js";

// One Claude request, streamed. Calls onText(chunk) as text arrives (optional) and returns
// the finished reply: { text, stopReason }.
//   system:   a string, or an array of text blocks (lets Nova cache its long instructions)
//   messages: [{ role: "user" | "assistant", content: string | content blocks (text, images) }]
//   apiKey:   the user's own key if they connected one, otherwise the site's key
//   effort:   optional "low" | "medium" | "high" | "xhigh" | "max"
export async function claudeMessage({ model, system, messages, apiKey, effort, onText, signal, maxTokens = 64000 }) {
  const client = new Anthropic({ apiKey });

  const params = {
    model,
    max_tokens: maxTokens,
    system,
    messages,
    thinking: { type: "adaptive" },
  };
  if (effort) params.output_config = { effort };

  // On models that support it, turn on server-side refusal fallbacks so a
  // declined request is retried on another model instead of just stopping.
  const stream = CLAUDE_FALLBACK_MODELS.has(model)
    ? client.beta.messages.stream(
        { ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
        { signal }
      )
    : client.messages.stream(params, { signal });

  for await (const event of stream) {
    if (onText && event.type === "content_block_delta" && event.delta.type === "text_delta") {
      onText(event.delta.text);
    }
  }

  const final = await stream.finalMessage();
  const text = final.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { text, stopReason: final.stop_reason };
}

// A normal chat reply, streamed to the user.
export async function streamClaude({ model, system, messages, apiKey, onText, signal }) {
  const { stopReason } = await claudeMessage({ model, system, messages, apiKey, onText, signal });
  if (stopReason === "refusal") onText("\n\n_(The model declined to answer this request.)_");
}
