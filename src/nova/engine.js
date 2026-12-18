// Nova 1.0: Nova AI's own 3D modeling system.
//
// Nova runs on Claude (NOVA_MODEL, Claude Opus 5.5 by default). What makes it a modeling
// specialist is the pipeline around the model:
//   1. Design:  Claude writes a Blender script using Nova's instructions and helper toolkit.
//   2. Test:    the script runs in a real copy of Blender (sandboxed, see blender.js).
//   3. Fix:     if Blender reports an error, Claude gets the exact error and fixes it (up to 2 tries).
//   4. Review:  Claude looks at renders from four sides, plus automatic checks (floating or sunk
//               parts, scale), and improves the model if something is wrong.
//   5. Deliver: the user gets the final tested script, a rendered preview and a .glb 3D model.
import { claudeMessage } from "../providers/anthropic.js";
import { testInBlender, blenderStatus } from "./blender.js";
import { NOVA_SYSTEM, HELPERS, fixPrompt, reviewPrompt } from "./prompt.js";

const NOVA_MODEL = process.env.NOVA_MODEL || "claude-opus-5-5";
const NOVA_EFFORT = process.env.NOVA_EFFORT || "high";
const MAX_FIXES = Number(process.env.NOVA_MAX_FIXES ?? 2);
const REVIEW_ROUNDS = Number(process.env.NOVA_REVIEW_ROUNDS ?? 1);

// The instructions are long and the same every time, so they're cached (cheaper and faster)
const SYSTEM = [{ type: "text", text: NOVA_SYSTEM, cache_control: { type: "ephemeral" } }];

// ---------------------------------------------------------------------------- script helpers
const HELPER_LINE = "from nova_helpers import *";
const HELPER_LINE_RE = /^[ \t]*from nova_helpers import \*[^\n]*$/m;
const USES_HELPERS = /\b(clear_scene|new_collection|make_material|hex_color|add_box|add_cylinder|add_sphere|add_prism|add_mesh|add_camera_and_lights|shade_smooth|add_bevel)\s*\(/;
const CODE_RE = /```(?:python|py)[^\n]*\n([\s\S]*?)```/g;

// The biggest Python block that looks like a Blender script
export function findScript(text) {
  let best = null;
  for (const m of text.matchAll(CODE_RE)) {
    if (!/\bbpy\b|nova_helpers/.test(m[1])) continue;
    if (!best || m[1].length > best.code.length) best = { code: m[1].trimEnd(), index: m.index, length: m[0].length };
  }
  return best;
}

// Put the helper toolkit where the script says "from nova_helpers import *"
export function expandScript(code) {
  if (HELPER_LINE_RE.test(code)) return code.replace(HELPER_LINE_RE, () => HELPERS);
  if (!code.includes("def clear_scene") && USES_HELPERS.test(code)) return `${HELPERS}\n\n${code}`;
  return code;
}

// The reverse, for sending earlier replies back to Claude (saves tokens)
export const compressText = (text) => text.split(HELPERS).join(HELPER_LINE);

function replaceScript(text, found, code) {
  return `${text.slice(0, found.index)}\`\`\`python\n${code}\n\`\`\`${text.slice(found.index + found.length)}`;
}

// The line of a traceback that says what went wrong
function errorLine(error = "") {
  const lines = String(error).trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.at(-1) || "unknown error";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

// What the user asked for, with a little context for follow-ups
function describeRequest(history) {
  const asks = history.filter((m) => m.role === "user").map((m) => String(m.content));
  const last = asks.at(-1) || "";
  const earlier = asks.slice(-4, -1).map((t) => `"${t.slice(0, 300)}"`);
  return earlier.length ? `${last}\n\n(Earlier requests in this conversation, oldest first: ${earlier.join("; ")})` : last;
}

const image = (buf) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: buf.toString("base64") } });

// ---------------------------------------------------------------------------- the steps
async function fixScript({ request, code, run, attempt, apiKey, signal }) {
  const { text } = await claudeMessage({
    model: NOVA_MODEL, system: SYSTEM, apiKey, signal, effort: "medium",
    messages: [{ role: "user", content: fixPrompt({ request, script: code, error: run.error, attempt, maxAttempts: MAX_FIXES, blender: run.blender }) }],
  });
  const found = findScript(text);
  if (!found) return null;
  const summary = (text.match(/FIX:\s*(.+)/)?.[1] || "Fixed an error").trim();
  return { code: found.code, summary };
}

async function reviewModel({ request, code, run, apiKey, signal }) {
  const content = [{ type: "text", text: "3/4 view from the front-right:" }, image(run.png)];
  const names = ["Front view (orthographic):", "Side view from +X (orthographic):", "Top view (orthographic):"];
  run.views.forEach((buf, i) => content.push({ type: "text", text: names[i] || "View:" }, image(buf)));
  content.push({ type: "text", text: reviewPrompt({ request, script: code, stats: run.stats, warnings: run.warnings || [] }) });

  const { text } = await claudeMessage({
    model: NOVA_MODEL, system: SYSTEM, apiKey, signal, effort: NOVA_EFFORT,
    messages: [{ role: "user", content }],
  });
  const verdict = text.match(/VERDICT:\s*(GOOD|IMPROVE)/i)?.[1]?.toUpperCase();
  const found = findScript(text);
  if (verdict === "IMPROVE" && found) {
    return { verdict, code: found.code, changes: (text.match(/CHANGES:\s*(.+)/)?.[1] || "Improved the model").trim() };
  }
  const note = text.replace(/VERDICT:\s*\w+/i, "").trim().split("\n")[0];
  return { verdict: "GOOD", note };
}

function stopIfAborted(signal) {
  if (signal?.aborted) throw Object.assign(new Error("Stopped"), { name: "AbortError" });
}

// ---------------------------------------------------------------------------- the pipeline
// history: [{ role, content }] (the conversation so far, ending with the user's message)
// onText:  called with each piece of the reply as Claude writes it
// send:    sends an event to the browser ({ type: "status" | "set", ... })
// Returns { text, report, files: { png, glb } }
export async function runNova({ history, apiKey, signal, onText, send }) {
  const status = (text) => send({ type: "status", text });
  const messages = history.map((m) => ({ role: m.role, content: m.role === "assistant" ? compressText(m.content) : m.content }));

  status("Designing your model…");
  const gen = await claudeMessage({ model: NOVA_MODEL, system: SYSTEM, messages, apiKey, signal, effort: NOVA_EFFORT, onText });
  let text = gen.text;
  if (gen.stopReason === "refusal") return { text: `${text}\n\n_(Nova declined this request.)_`, report: null, files: {} };

  const found = findScript(text);
  if (!found) {
    send({ type: "set", text });
    return { text, report: null, files: {} }; // a question or a chat message, not a model
  }

  const request = describeRequest(history);
  const report = { tested: false, ok: false, fixes: [], improvements: [], warnings: [] };
  const finish = (code, run) => {
    text = replaceScript(text, found, expandScript(code));
    send({ type: "set", text });
    return { text, report, files: run?.ok ? { png: run.png, glb: run.glb } : {} };
  };

  const blender = blenderStatus();
  if (!blender.available) {
    report.note = "This server can't run Blender, so Nova couldn't test this script.";
    return finish(found.code, null);
  }

  // Test, and fix errors
  let code = found.code;
  status("Testing in Blender…");
  let run = await testInBlender(expandScript(code), signal);
  stopIfAborted(signal);
  if (run.skipped) {
    report.note = `Nova couldn't test this script: ${run.error}`;
    return finish(code, null);
  }
  report.tested = true;
  for (let attempt = 1; !run.ok && attempt <= MAX_FIXES; attempt++) {
    status(`Found a problem (${errorLine(run.error)}). Fixing it, try ${attempt} of ${MAX_FIXES}…`);
    const fix = await fixScript({ request, code, run, attempt, apiKey, signal });
    if (!fix) break;
    code = fix.code;
    report.fixes.push(fix.summary);
    status("Testing the fix in Blender…");
    run = await testInBlender(expandScript(code), signal);
    stopIfAborted(signal);
    if (run.skipped) break;
  }
  if (!run.ok) {
    report.error = errorLine(run.error);
    return finish(code, null);
  }

  // Look at the result from every side and improve it if something is wrong
  let best = { code, run };
  for (let round = 0; round < REVIEW_ROUNDS && run.png; round++) {
    status("Checking the renders from every side…");
    const review = await reviewModel({ request, code: best.code, run: best.run, apiKey, signal });
    if (review.verdict === "GOOD") {
      report.review = review.note;
      break;
    }
    status(`Improving: ${review.changes}…`);
    let candidate = review.code;
    let next = await testInBlender(expandScript(candidate), signal);
    stopIfAborted(signal);
    if (!next.ok) {
      const fix = await fixScript({ request, code: candidate, run: next, attempt: 1, apiKey, signal });
      if (fix) {
        candidate = fix.code;
        next = await testInBlender(expandScript(candidate), signal);
        stopIfAborted(signal);
      }
    }
    if (!next.ok) {
      report.review = "Nova tried an improvement that didn't run, so it kept the earlier working version.";
      break;
    }
    best = { code: candidate, run: next };
    report.improvements.push(review.changes);
  }

  const { stats } = best.run;
  Object.assign(report, {
    ok: true,
    blender: best.run.blender,
    stats: { objects: stats.objects, faces: stats.faces, materials: stats.materials, size_m: stats.size_m },
    warnings: best.run.warnings || [],
  });
  return finish(best.code, best.run);
}

export const novaModelId = NOVA_MODEL;
