import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import Stripe from "stripe";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import db, { encrypt, decrypt, getUsage, addUsage, anyModelUses, addAnyModelUse } from "./db.js";
import { MODELS, DEFAULT_MODEL, findModel, PLAN_ORDER, PLAN_LABELS, planRank, keyProviderOf } from "./models.js";
import { streamClaude } from "./providers/anthropic.js";
import { streamGPT } from "./providers/openai.js";
import { runNova } from "./nova/engine.js";
import { blenderStatus, newFileId } from "./nova/blender.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const {
  PORT = 3000,
  APP_URL = `http://localhost:${PORT}`,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  STRIPE_PRICE_ID,       // older name for STRIPE_PRICE_ID_PRO
  STRIPE_PRICE_ID_PRO,
  STRIPE_PRICE_ID_MAX,
  PRO_PRICE_CENTS = "4000",
  MAX_PRICE_CENTS = "10000",
  FREE_DAILY_LIMIT = "20",
  PRO_DAILY_LIMIT = "300",
  MAX_DAILY_LIMIT = "500",
  NOVA_USAGE_COST = "3",   // a Nova 1.0 message counts as this many messages (it makes several AI calls)
} = process.env;
const NOVA_COST = Math.max(1, Number(NOVA_USAGE_COST) || 1);

// Every account gets this many messages to ANY AI (even ones above their plan), each one
// coming back 24 hours after it's used.
const ANY_MODEL_DAILY = Math.max(0, Number(process.env.ANY_MODEL_DAILY ?? 5) || 0);
function anyModelStatus(userId) {
  const { used, nextBackAt } = anyModelUses(userId);
  return { total: ANY_MODEL_DAILY, left: Math.max(0, ANY_MODEL_DAILY - used), nextBackAt };
}
const timeUntil = (ms) => {
  const mins = Math.max(1, Math.ceil((ms - Date.now()) / 60000));
  return mins < 60 ? `${mins} minute${mins === 1 ? "" : "s"}` : `${Math.round(mins / 60)} hour${Math.round(mins / 60) === 1 ? "" : "s"}`;
};

// The site owner: every AI, no daily limit. Set OWNER_EMAIL and OWNER_PASSWORD in the
// host's settings (never in the code). The account is created at startup, and its password
// always matches OWNER_PASSWORD, so nobody else can claim the owner's email first.
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || "").trim().toLowerCase();
const isOwner = (user) => !!OWNER_EMAIL && user.email === OWNER_EMAIL;

// Where Nova's previews and 3D models are saved: next to the database (on the persistent disk)
function novaFilesDir() {
  const wanted = process.env.NOVA_FILES_DIR || path.join(path.dirname(path.resolve(process.env.DATABASE_PATH || "nova.db")), "nova-files");
  try {
    fs.mkdirSync(wanted, { recursive: true });
    return wanted;
  } catch {
    fs.mkdirSync("nova-files", { recursive: true });
    return path.resolve("nova-files");
  }
}
const NOVA_FILES = novaFilesDir();
const FILE_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|glb)$/;

// Plan settings. Prices are monthly, in cents. Limits are messages per day on the site's keys.
const PLANS = {
  free: { priceCents: 0, limit: Number(FREE_DAILY_LIMIT) },
  pro: { priceCents: Number(PRO_PRICE_CENTS), limit: Number(PRO_DAILY_LIMIT), priceId: STRIPE_PRICE_ID_PRO || STRIPE_PRICE_ID },
  max: { priceCents: Number(MAX_PRICE_CENTS), limit: Number(MAX_DAILY_LIMIT), priceId: STRIPE_PRICE_ID_MAX },
};
const PUBLIC_PLANS = PLAN_ORDER.map((id) => ({ id, label: PLAN_LABELS[id], priceCents: PLANS[id].priceCents, limit: PLANS[id].limit }));
const planOf = (user) => (PLANS[user.plan] ? user.plan : "free");

// Works out which paid plan a Stripe subscription is for.
function planFromSubscription(sub) {
  if (!["active", "trialing"].includes(sub.status)) return "free";
  const price = sub.items?.data?.[0]?.price;
  for (const p of ["max", "pro"]) if (price?.id && price.id === PLANS[p].priceId) return p;
  for (const p of ["max", "pro"]) if (price?.unit_amount === PLANS[p].priceCents) return p;
  return PLANS[sub.metadata?.plan] ? sub.metadata.plan : "pro";
}

// APP_SECRET signs logins and encrypts saved API keys. Missing? Start anyway with a temporary
// one, so the site still loads, and say so loudly in the logs.
let APP_SECRET = process.env.APP_SECRET;
if (!APP_SECRET || APP_SECRET.length < 32) {
  APP_SECRET = crypto.randomBytes(48).toString("hex");
  process.env.APP_SECRET = APP_SECRET;
  console.error("WARNING: APP_SECRET is missing or shorter than 32 characters. Using a temporary one:");
  console.error("WARNING: everyone is logged out whenever the server restarts. Set APP_SECRET to fix this.");
}
for (const [name, why] of [
  ["ANTHROPIC_API_KEY", "Claude models only work for users who connect their own key"],
  ["OPENAI_API_KEY", "GPT models only work for users who connect their own key"],
  ["STRIPE_SECRET_KEY", "the Upgrade button won't work"],
  ["STRIPE_WEBHOOK_SECRET", "people who pay won't get their plan"],
]) {
  if (!process.env[name]) console.warn(`Note: ${name} isn't set, so ${why}.`);
}
{
  const blender = blenderStatus();
  if (!blender.available) console.warn(`Note: Nova 1.0 can't test models in Blender here (${blender.reason}) It will still write scripts.`);
}

if (OWNER_EMAIL) {
  const password = process.env.OWNER_PASSWORD || "";
  if (password.length < 8) {
    console.warn("Note: OWNER_PASSWORD is missing or shorter than 8 characters, so the owner account wasn't set up.");
  } else {
    const hash = bcrypt.hashSync(password, 12);
    const existing = db.prepare("SELECT id FROM users WHERE email=?").get(OWNER_EMAIL);
    if (existing) db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(hash, existing.id);
    else db.prepare("INSERT INTO users (email, password_hash) VALUES (?, ?)").run(OWNER_EMAIL, hash);
    console.log("Owner account is ready (every AI, unlimited messages).");
  }
}

const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;
const app = express();
const isProd = APP_URL.startsWith("https://");

// ---------------------------------------------------------------------------
// Stripe webhook: must read the raw body, so it is registered before express.json()
// ---------------------------------------------------------------------------
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!stripe) return res.status(503).send("Stripe not configured");
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook signature check failed: ${err.message}`);
  }

  if (event.type === "checkout.session.completed") {
    const s = event.data.object;
    const userId = Number(s.client_reference_id);
    const plan = PLANS[s.metadata?.plan] ? s.metadata.plan : "pro";
    if (userId && s.payment_status === "paid") {
      const before = db.prepare("SELECT stripe_subscription_id FROM users WHERE id=?").get(userId);
      db.prepare("UPDATE users SET plan=?, stripe_customer_id=?, stripe_subscription_id=? WHERE id=?")
        .run(plan, s.customer, s.subscription, userId);
      // Switching plans (Pro to Max or back): end the old subscription and credit the unused days
      const old = before?.stripe_subscription_id;
      if (old && old !== s.subscription) {
        try {
          await stripe.subscriptions.cancel(old, { prorate: true, invoice_now: true });
        } catch (err) {
          console.error(`Couldn't cancel old subscription ${old}. Cancel it in the Stripe dashboard:`, err.message);
        }
      }
    }
  }

  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const sub = event.data.object;
    const plan = event.type === "customer.subscription.deleted" ? "free" : planFromSubscription(sub);
    db.prepare("UPDATE users SET plan=? WHERE stripe_subscription_id=?").run(plan, sub.id);
  }

  res.json({ received: true });
});

app.use(express.json({ limit: "1mb" }));
app.get("/api/health", (req, res) => res.json({ ok: true }));
app.use(cookieParser());
app.use(express.static(path.join(here, "..", "public")));
// The 3D viewer (Google's <model-viewer>), served from our own site
app.get("/vendor/model-viewer.min.js", (req, res) => {
  res.sendFile(path.join(here, "..", "node_modules", "@google", "model-viewer", "dist", "model-viewer.min.js"), { maxAge: "7d" });
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function setSession(res, userId) {
  const token = jwt.sign({ uid: userId }, APP_SECRET, { expiresIn: "30d" });
  res.cookie("session", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProd,
    maxAge: 30 * 24 * 3600 * 1000,
  });
}

function requireUser(req, res, next) {
  try {
    const { uid } = jwt.verify(req.cookies.session || "", APP_SECRET);
    const user = db.prepare("SELECT * FROM users WHERE id=?").get(uid);
    if (!user) throw new Error("no user");
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: "Please log in." });
  }
}

app.post("/api/signup", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Enter a valid email." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  if (db.prepare("SELECT 1 FROM users WHERE email=?").get(email)) {
    return res.status(400).json({ error: "That email already has an account." });
  }
  const hash = await bcrypt.hash(password, 12);
  const info = db.prepare("INSERT INTO users (email, password_hash) VALUES (?, ?)").run(email, hash);
  setSession(res, info.lastInsertRowid);
  res.json({ ok: true });
});

app.post("/api/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const user = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!user || !(await bcrypt.compare(String(req.body.password || ""), user.password_hash))) {
    return res.status(401).json({ error: "Wrong email or password." });
  }
  setSession(res, user.id);
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  res.clearCookie("session");
  res.json({ ok: true });
});

app.get("/api/me", requireUser, (req, res) => {
  const u = req.user;
  const owner = isOwner(u);
  res.json({
    email: u.email,
    plan: owner ? "max" : planOf(u),
    owner,
    connected: { anthropic: !!u.anthropic_key_enc, openai: !!u.openai_key_enc },
    usedToday: getUsage(u.id),
    limit: owner ? null : PLANS[planOf(u)].limit,
    anyModel: anyModelStatus(u.id),
  });
});

// ---------------------------------------------------------------------------
// "Connect your account": users can paste their own Anthropic / OpenAI API key.
// Requests then go through their key, billed to them, with no daily limit.
// ---------------------------------------------------------------------------
app.post("/api/keys", requireUser, (req, res) => {
  const { provider, key } = req.body;
  const col = { anthropic: "anthropic_key_enc", openai: "openai_key_enc" }[provider];
  if (!col) return res.status(400).json({ error: "Unknown provider." });
  const value = key ? encrypt(String(key).trim()) : null; // empty key = disconnect
  db.prepare(`UPDATE users SET ${col}=? WHERE id=?`).run(value, req.user.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Models and conversations
// ---------------------------------------------------------------------------
app.get("/api/models", (req, res) =>
  res.json({ models: MODELS, default: DEFAULT_MODEL, plans: PUBLIC_PLANS, anyModelDaily: ANY_MODEL_DAILY, nova: { testing: blenderStatus().available, cost: NOVA_COST } })
);

app.get("/api/conversations", requireUser, (req, res) => {
  const rows = db
    .prepare("SELECT id, title, mode FROM conversations WHERE user_id=? ORDER BY id DESC LIMIT 100")
    .all(req.user.id);
  res.json({ conversations: rows });
});

app.get("/api/conversations/:id", requireUser, (req, res) => {
  const convo = db.prepare("SELECT * FROM conversations WHERE id=? AND user_id=?").get(req.params.id, req.user.id);
  if (!convo) return res.status(404).json({ error: "Not found" });
  const messages = db
    .prepare("SELECT role, content, model, attachments FROM messages WHERE conversation_id=? ORDER BY id")
    .all(convo.id)
    .map((m) => ({ ...m, attachments: m.attachments ? JSON.parse(m.attachments) : undefined }));
  res.json({ conversation: convo, messages });
});

app.delete("/api/conversations/:id", requireUser, (req, res) => {
  const convo = db.prepare("SELECT id FROM conversations WHERE id=? AND user_id=?").get(req.params.id, req.user.id);
  if (convo) {
    // Delete Nova's saved files for this chat too
    const rows = db.prepare("SELECT attachments FROM messages WHERE conversation_id=? AND attachments IS NOT NULL").all(convo.id);
    for (const row of rows) {
      const a = JSON.parse(row.attachments);
      for (const url of [a.png, a.glb]) {
        const name = path.basename(String(url || ""));
        if (FILE_NAME_RE.test(name)) fs.rm(path.join(NOVA_FILES, name), { force: true }, () => {});
      }
    }
    db.prepare("DELETE FROM conversations WHERE id=?").run(convo.id);
  }
  res.json({ ok: true });
});

// Nova's previews and 3D models: only the person whose chat made them can open them
app.get("/api/nova-files/:name", requireUser, (req, res) => {
  const name = req.params.name;
  if (!FILE_NAME_RE.test(name)) return res.status(404).end();
  const owns = db
    .prepare(`SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
              WHERE c.user_id = ? AND m.attachments LIKE ? LIMIT 1`)
    .get(req.user.id, `%${name}%`);
  if (!owns) return res.status(404).end();
  res.type(name.endsWith(".glb") ? "model/gltf-binary" : "image/png");
  res.set("Cache-Control", "private, max-age=604800");
  if (req.query.download) res.attachment(`nova-model.${name.split(".").pop()}`);
  res.sendFile(path.join(NOVA_FILES, name), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

function saveNovaFile(buf, ext) {
  if (!buf) return undefined;
  const name = `${newFileId()}.${ext}`;
  fs.writeFileSync(path.join(NOVA_FILES, name), buf);
  return `/api/nova-files/${name}`;
}

const SYSTEM_PROMPTS = {
  chat: "You are Nova, a helpful, friendly AI assistant. Use Markdown for formatting when it helps.",
  blender: `You are Nova 3D, an expert Blender modeler. When the user describes a 3D model or scene,
write ONE complete Python script for Blender 4.x using the bpy API that builds it from scratch.
Rules:
- Start by clearing the default scene (delete all objects).
- Use only bpy, bmesh, math and mathutils; no add-ons or external files.
- Give objects clear names, add materials with colors, and add a camera and a light so it renders.
- Put the whole script in a single \`\`\`python code block, then give a short explanation of how to run it
  (Blender > Scripting tab > New > paste > Run Script).`,
};

// ---------------------------------------------------------------------------
// Chat (streams the reply back as Server-Sent Events)
// ---------------------------------------------------------------------------
app.post("/api/chat", requireUser, async (req, res) => {
  const user = req.user;
  const { message, modelId, mode = "chat" } = req.body;
  let { conversationId } = req.body;

  const model = findModel(modelId);
  if (!model) return res.status(400).json({ error: "Unknown model." });
  if (!message || typeof message !== "string") return res.status(400).json({ error: "Empty message." });
  if (!SYSTEM_PROMPTS[mode]) return res.status(400).json({ error: "Unknown mode." });

  const keyProvider = keyProviderOf(model);
  const ownKey = decrypt(keyProvider === "anthropic" ? user.anthropic_key_enc : user.openai_key_enc);
  const siteKey = keyProvider === "anthropic" ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY;
  const cost = model.provider === "nova" ? NOVA_COST : 1;

  // Access rules: the owner and people using their own key get everything, unlimited.
  // Otherwise: plan tier (or one of the free "any AI" messages) + the daily limit.
  const owner = isOwner(user);
  let usesAnyModel = false;
  if (!ownKey && !owner) {
    const plan = planOf(user);
    if (planRank(plan) < planRank(model.tier)) {
      const any = anyModelStatus(user.id);
      if (any.left <= 0) {
        const back = any.nextBackAt ? ` Your next free one comes back in ${timeUntil(any.nextBackAt)}.` : "";
        return res.status(402).json({ error: `${model.label} needs the ${PLAN_LABELS[model.tier]} plan, and you've used your ${ANY_MODEL_DAILY} free messages to any AI.${back} Upgrade, or connect your own API key in Settings.` });
      }
      usesAnyModel = true;
    }
    const limit = PLANS[plan].limit;
    const used = getUsage(user.id);
    if (used >= limit) {
      return res.status(429).json({ error: `You've used all ${limit} messages for today. Come back tomorrow${plan === "max" ? "" : " or upgrade for more"}.` });
    }
    if (used + cost > limit) {
      return res.status(429).json({ error: `A ${model.label} message counts as ${cost} messages, and you have ${limit - used} left today. Try another model, or come back tomorrow.` });
    }
  }
  if (!ownKey && !siteKey) return res.status(503).json({ error: `The site owner hasn't set up ${keyProvider === "anthropic" ? "Claude" : "OpenAI"} yet.` });

  // Create the conversation if needed
  if (conversationId) {
    const c = db.prepare("SELECT id FROM conversations WHERE id=? AND user_id=?").get(conversationId, user.id);
    if (!c) return res.status(404).json({ error: "Conversation not found." });
  } else {
    conversationId = db
      .prepare("INSERT INTO conversations (user_id, title, mode) VALUES (?, ?, ?)")
      .run(user.id, message.slice(0, 60), mode).lastInsertRowid;
  }

  db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', ?)").run(conversationId, message);
  const history = db
    .prepare("SELECT role, content FROM messages WHERE conversation_id=? ORDER BY id")
    .all(conversationId)
    .slice(-40); // keep the last 40 messages as context

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  send({ type: "start", conversationId: Number(conversationId) });

  const controller = new AbortController();
  res.on("close", () => controller.abort());
  // Nova can work quietly for a minute or more (testing, reviewing): keep the connection alive
  const keepAlive = setInterval(() => res.write(": ping\n\n"), 15000);

  let full = "";
  const onText = (t) => {
    full += t;
    send({ type: "text", text: t });
  };
  const saveReply = (content, attachments) =>
    db.prepare("INSERT INTO messages (conversation_id, role, content, model, attachments) VALUES (?, 'assistant', ?, ?, ?)")
      .run(conversationId, content, model.id, attachments ? JSON.stringify(attachments) : null);

  try {
    const args = {
      model: model.id,
      system: SYSTEM_PROMPTS[mode],
      messages: history.map((m) => ({ role: m.role, content: m.content })),
      apiKey: ownKey || siteKey,
      onText,
      signal: controller.signal,
    };
    if (model.provider === "nova") {
      const result = await runNova({ history: args.messages, apiKey: args.apiKey, signal: controller.signal, onText, send });
      let attachments;
      if (result.report) {
        attachments = { report: result.report, png: saveNovaFile(result.files.png, "png"), glb: saveNovaFile(result.files.glb, "glb") };
        send({ type: "artifact", attachments });
      }
      saveReply(result.text || "(no reply)", attachments);
    } else {
      if (model.provider === "anthropic") await streamClaude(args);
      else await streamGPT(args);
      saveReply(full || "(no reply)");
    }
    if (!ownKey) addUsage(user.id, cost);
    if (usesAnyModel) addAnyModelUse(user.id);
    send({ type: "done" });
  } catch (err) {
    if (controller.signal.aborted) {
      // The user pressed Stop: keep whatever was written so far
      if (full) {
        saveReply(full);
        if (!ownKey) addUsage(user.id, cost);
        if (usesAnyModel) addAnyModelUse(user.id);
      }
    } else {
      console.error("Chat error:", err);
      // Remove the unanswered user message so the history stays clean
      db.prepare("DELETE FROM messages WHERE id = (SELECT MAX(id) FROM messages WHERE conversation_id=? AND role='user')")
        .run(conversationId);
      send({ type: "error", error: friendlyError(err) });
    }
  }
  clearInterval(keepAlive);
  res.end();
});

function friendlyError(err) {
  const status = err?.status;
  if (status === 401) return "The API key was rejected. Check the key in Settings (or the site's .env).";
  if (status === 429) return "The AI provider is rate-limiting right now. Try again in a minute.";
  if (status === 404) return "That model ID wasn't found. The site owner may need to update src/models.js.";
  return "Something went wrong talking to the AI. Please try again.";
}

// ---------------------------------------------------------------------------
// Billing (Stripe Checkout + Customer Portal)
// ---------------------------------------------------------------------------
app.post("/api/billing/checkout", requireUser, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: "Payments aren't set up yet." });
  if (isOwner(req.user)) return res.status(400).json({ error: "You're the owner, so you already have everything." });
  const plan = req.body.plan || "pro";
  if (plan === "free" || !PLANS[plan]) return res.status(400).json({ error: "Pick Pro or Max." });
  if (planOf(req.user) === plan) return res.status(400).json({ error: `You're already on ${PLAN_LABELS[plan]}.` });

  const lineItem = PLANS[plan].priceId
    ? { price: PLANS[plan].priceId, quantity: 1 }
    : {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: PLANS[plan].priceCents,
          recurring: { interval: "month" },
          product_data: { name: `Nova AI ${PLAN_LABELS[plan]}` },
        },
      };

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: [lineItem],
    client_reference_id: String(req.user.id),
    metadata: { plan },
    subscription_data: { metadata: { plan } },
    customer: req.user.stripe_customer_id || undefined,
    customer_email: req.user.stripe_customer_id ? undefined : req.user.email,
    success_url: `${APP_URL}/?upgraded=1`,
    cancel_url: `${APP_URL}/`,
  });
  res.json({ url: session.url });
});

app.post("/api/billing/portal", requireUser, async (req, res) => {
  if (!stripe || !req.user.stripe_customer_id) return res.status(400).json({ error: "No subscription found." });
  const portal = await stripe.billingPortal.sessions.create({
    customer: req.user.stripe_customer_id,
    return_url: `${APP_URL}/`,
  });
  res.json({ url: portal.url });
});

// Return JSON (not an HTML error page) when something unexpected fails, e.g. Stripe is misconfigured
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err?.type?.startsWith("Stripe") ? `Payment error: ${err.message}` : "Server error." });
});

app.listen(PORT, "0.0.0.0", (err) => {
  if (err) {
    console.error(`Couldn't start on port ${PORT}: ${err.message}`);
    process.exit(1);
  }
  console.log(`Nova AI is running on port ${PORT} (${APP_URL})`);
});
