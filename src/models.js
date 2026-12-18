// Plans, cheapest first. Prices and daily limits come from .env (see .env.example).
export const PLAN_ORDER = ["free", "pro", "max"];
export const PLAN_LABELS = { free: "Free", pro: "Pro", max: "Max" };

export function planRank(plan) {
  const i = PLAN_ORDER.indexOf(plan);
  return i < 0 ? 0 : i;
}

// Every model shown in the model picker.
// To add a newer model when one comes out, add a line here and restart the server.
//   provider: "nova" (Nova's own modeling system), "anthropic" (Claude) or "openai" (GPT)
//   id:       the exact model ID from the provider's docs
//   tier:     the cheapest plan that can use it: "free", "pro" or "max"
//             (anyone who connects their own API key can use every model)
//   desc:     one short line shown in the model menu
export const MODELS = [
  // Nova's own 3D modeling system (src/nova). It runs on Claude and tests every model in Blender.
  { id: "nova-1.0", label: "Nova 1.0", provider: "nova", tier: "pro", desc: "Our 3D modeling AI: designs, tests in Blender, fixes and previews models" },

  // Claude (Anthropic). IDs from https://platform.claude.com/docs/en/about-claude/models
  { id: "claude-fable-5-2",  label: "Claude Fable 5.2",  provider: "anthropic", tier: "max",  desc: "Anthropic's most capable model, for the hardest work" },
  { id: "claude-opus-5-5",   label: "Claude Opus 5.5",   provider: "anthropic", tier: "pro",  desc: "Anthropic's smartest Opus, for hard problems" },
  { id: "claude-opus-5",     label: "Claude Opus 5",     provider: "anthropic", tier: "pro",  desc: "The previous Opus, a strong all-rounder" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", provider: "anthropic", tier: "free", desc: "Fast and very capable, great for code" },
  { id: "claude-sonnet-5",   label: "Claude Sonnet 5",   provider: "anthropic", tier: "free", desc: "The previous Sonnet" },
  { id: "claude-haiku-5-5",  label: "Claude Haiku 5.5",  provider: "anthropic", tier: "free", desc: "Quick answers for everyday questions" },

  // GPT (OpenAI). IDs from https://developers.openai.com/api/docs/models (checked December 2026;
  // gpt-5 and gpt-5-mini were shut down on Dec 11, 2026). All four work with Chat Completions.
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", provider: "openai", tier: "max",  desc: "OpenAI's flagship, for the hardest projects" },
  { id: "gpt-6.2-sol",   label: "GPT-6.2 Sol",   provider: "openai", tier: "pro",  desc: "OpenAI's go-to model for everyday work" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", provider: "openai", tier: "free", desc: "Fast, with clear, natural writing" },
  { id: "gpt-6-luna",    label: "GPT-6 Luna",    provider: "openai", tier: "free", desc: "OpenAI's most efficient model, for quick tasks" },
];

// Claude models that support server-side refusal fallbacks (if Claude declines a
// request on safety grounds, the API retries on another model automatically).
export const CLAUDE_FALLBACK_MODELS = new Set([
  "claude-fable-5-2", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5",
]);

export const DEFAULT_MODEL = "claude-sonnet-5-5";

export function findModel(id) {
  return MODELS.find((m) => m.id === id);
}

// Which company's API key a model uses (Nova runs on Claude)
export const keyProviderOf = (model) => (model.provider === "openai" ? "openai" : "anthropic");
