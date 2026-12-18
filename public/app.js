// Nova AI front end. Talks to the server in src/server.js.
// If window.NOVA_DEMO is set (the design preview), it uses that fake backend instead.
const DEMO = window.NOVA_DEMO || null;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
const icon = (name) => `<svg><use href="#i-${name}"/></svg>`;

const state = { me: null, models: [], plans: [], defaultModel: null, model: null, conversationId: null, mode: "chat", busy: false, controller: null, afterAuth: null };

// ---------------------------------------------------------------- backend
async function api(url, opts = {}) {
  if (DEMO) return DEMO.api(url, opts);
  const res = await fetch(url, {
    method: opts.method || (opts.body ? "POST" : "GET"),
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.status = res.status; throw e; }
  return data;
}

// Streams a reply. onEvent gets {type:"start"|"text"|"set"|"status"|"artifact"|"done"|"error", ...}
// "text" adds a piece to the reply; "set" replaces the whole reply so far.
// Nova 1.0 also sends "status" (what it's doing now) and "artifact" (preview, 3D model, test report).
async function chatStream(body, onEvent, signal) {
  if (DEMO) return DEMO.chat(body, onEvent, signal);
  const res = await fetch("/api/chat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const e = new Error(data.error || "Request failed"); e.status = res.status; throw e;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const events = buf.split("\n\n");
    buf = events.pop();
    for (const ev of events) if (ev.startsWith("data: ")) onEvent(JSON.parse(ev.slice(6)));
  }
}

// ---------------------------------------------------------------- toasts
function toast(text) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = text;
  $("toasts").appendChild(t);
  setTimeout(() => t.remove(), 4200);
}

// ---------------------------------------------------------------- dialogs
document.querySelectorAll("dialog").forEach((d) => {
  d.addEventListener("click", (e) => { if (e.target === d || e.target.closest("[data-close]")) d.close(); });
});

// ---------------------------------------------------------------- auth
let signingUp = false;
function openAuth(mode, then) {
  signingUp = mode === "signup";
  state.afterAuth = then || null;
  $("authTitle").textContent = signingUp ? "Create your account" : "Welcome back";
  $("authSubmit").textContent = signingUp ? "Create account" : "Log in";
  $("authToggle").textContent = signingUp ? "Have an account? Log in" : "New here? Create an account";
  $("authPassword").autocomplete = signingUp ? "new-password" : "current-password";
  $("authError").textContent = "";
  $("authDlg").showModal();
  $("authEmail").focus();
}
// Any "Log in" / "Get started" / plan button on the landing page (some are drawn later)
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-auth]");
  if (b) openAuth(b.dataset.auth, b.dataset.plan || null);
});
$("authToggle").onclick = (e) => { e.preventDefault(); openAuth(signingUp ? "login" : "signup", state.afterAuth); };
$("authForm").onsubmit = async (e) => {
  e.preventDefault();
  $("authSubmit").disabled = true;
  try {
    await api(signingUp ? "/api/signup" : "/api/login", { body: { email: $("authEmail").value, password: $("authPassword").value } });
    $("authDlg").close();
    $("authPassword").value = "";
    await start();
    if (state.afterAuth && rank(state.afterAuth) > rank(state.me.plan)) openPricing();
  } catch (err) {
    $("authError").textContent = err.message;
  } finally {
    $("authSubmit").disabled = false;
  }
};
$("logoutBtn").onclick = async () => {
  await api("/api/logout", { body: {} });
  state.conversationId = null;
  state.me = null;
  showLanding();
};

// ---------------------------------------------------------------- startup
function showLanding() {
  $("app").classList.add("hidden");
  $("landing").classList.remove("hidden");
  renderPlanCards();
}

async function start() {
  if (!state.models.length) {
    const { models, default: def, plans, nova, anyModelDaily = 0 } = await api("/api/models");
    Object.assign(state, { models, plans, defaultModel: def, anyModelDaily });
    document.querySelectorAll("[data-any-count]").forEach((el) => { el.textContent = anyModelDaily; });
    if (nova?.cost) document.querySelectorAll("[data-nova-cost]").forEach((el) => { el.textContent = nova.cost; });
  }
  try {
    state.me = await api("/api/me");
  } catch {
    showLanding();
    return;
  }
  $("landing").classList.add("hidden");
  $("app").classList.remove("hidden");

  const saved = store.get("model");
  setModel(state.models.some((m) => m.id === saved) ? saved : state.defaultModel);
  renderPlan();
  setMode(state.mode);
  await loadConversations();
  if (DEMO?.openConversation && !state.conversationId) await openConversation(DEMO.openConversation);

  if (new URLSearchParams(location.search).get("upgraded")) {
    history.replaceState(null, "", "/");
    toast("Payment received. Your new plan will switch on in a few seconds.");
    setTimeout(refreshMe, 3000);
  }
}

async function refreshMe() {
  try { state.me = await api("/api/me"); } catch { return; }
  renderPlan();
  renderModelMenu();
}

// ---------------------------------------------------------------- plans
const rank = (planId) => Math.max(0, state.plans.findIndex((p) => p.id === planId));
const planInfo = (planId) => state.plans.find((p) => p.id === planId) || state.plans[0];
const dollars = (cents) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
const listNames = (names) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

// What each plan gets, worked out from the model list so it never goes out of date
function planFeatures(plan, i) {
  const names = state.models.filter((m) => m.tier === plan.id).map((m) => m.label.replace(/-/g, "‑")); // keep names like GPT-5 on one line
  return [
    i === 0 ? `${listNames(names)}, plus ${state.anyModelDaily} messages a day to any AI, even the best ones` : `Everything in ${state.plans[i - 1].label}, plus ${listNames(names)}`,
    `${plan.limit.toLocaleString()} messages a day`,
    i === 0 ? "3D Blender mode and saved chats" : "Switch plans or cancel any time",
  ];
}

function planCard(plan, i, where) {
  let button;
  if (where === "landing") {
    button = i
      ? `<button class="btn pink big" data-auth="signup" data-plan="${esc(plan.id)}">Get ${esc(plan.label)}</button>`
      : `<button class="btn ghost big" data-auth="signup">Start free</button>`;
  } else if (state.me.plan === plan.id) {
    button = `<button class="btn ghost big" disabled>Your plan</button>`;
  } else {
    const verb = rank(plan.id) > rank(state.me.plan) ? "Upgrade to" : "Switch to";
    button = `<button class="btn pink big" data-checkout="${esc(plan.id)}">${verb} ${esc(plan.label)}</button>`;
  }
  return `<article class="plan ${esc(plan.id)}">
    <h3>${esc(plan.label)}</h3>
    <p class="price"><b>${dollars(plan.priceCents)}</b>${plan.priceCents ? " a month" : ""}</p>
    <ul>${planFeatures(plan, i).map((f) => `<li>${icon("check")}<span>${esc(f)}</span></li>`).join("")}</ul>
    ${button}
  </article>`;
}

function renderPlanCards() {
  if (!state.plans.length) return;
  $("planCards").innerHTML = state.plans.map((p, i) => planCard(p, i, "landing")).join("");
  const top = Math.max(...state.plans.map((p) => p.limit));
  $("planLimits").innerHTML = state.plans.map((p) =>
    `<div class="lim ${esc(p.id)}"><span>${esc(p.label)}</span><i style="width:${Math.max(3, (p.limit / top) * 100)}%"></i><b>${p.limit.toLocaleString()} a day</b></div>`).join("");
  if (state.me) $("planChoices").innerHTML = state.plans.map((p, i) => (i ? planCard(p, i, "app") : "")).join("");
}

function untilText(ms) {
  const mins = Math.max(1, Math.ceil((ms - Date.now()) / 60000));
  return mins < 60 ? `${mins} min` : `${Math.round(mins / 60)} h`;
}

function renderPlan() {
  const me = state.me, info = planInfo(me.plan);
  if (me.owner) {
    $("planLabel").textContent = "Owner";
    $("usageLabel").textContent = "Every AI, unlimited";
    $("usageBar").style.width = "100%";
    $("anyLabel").textContent = "";
    $("upgradeBtn").classList.add("hidden");
    $("settingsPlan").textContent = "This is the owner account: every AI on the site, with no daily limit.";
    $("changePlan").classList.add("hidden");
    $("manageBilling").classList.add("hidden");
    $("anthStatus").innerHTML = me.connected.anthropic ? `${icon("check")}Connected` : "";
    $("oaiStatus").innerHTML = me.connected.openai ? `${icon("check")}Connected` : "";
    renderPlanCards();
    return;
  }
  $("changePlan").classList.remove("hidden");
  $("planLabel").textContent = me.plan === "free" ? "Free plan" : `Nova ${info.label}`;
  $("usageLabel").textContent = `${me.usedToday} of ${me.limit} today`;
  $("usageBar").style.width = Math.min(100, (me.usedToday / me.limit) * 100) + "%";
  const any = me.anyModel;
  $("anyLabel").innerHTML = !any?.total || me.plan === "max" ? ""
    : any.left ? `${icon("spark")}<span><b>${any.left} of ${any.total}</b> free messages to any AI left</span>`
    : `${icon("spark")}<span>Free messages to any AI: next one back in ${untilText(any.nextBackAt)}</span>`;
  const next = state.plans[rank(me.plan) + 1];
  $("upgradeBtn").classList.toggle("hidden", !next);
  if (next) $("upgradeBtn").innerHTML = `${icon("spark")}Get ${esc(next.label)}, ${dollars(next.priceCents)}/mo`;
  $("settingsPlan").textContent = me.plan === "free"
    ? "You're on the free plan. Pro and Max unlock more models and more messages a day."
    : `You're on ${info.label} (${dollars(info.priceCents)} a month) with ${info.limit.toLocaleString()} messages a day.`;
  $("changePlan").textContent = me.plan === "free" ? "See plans" : "Change plan";
  $("manageBilling").classList.toggle("hidden", me.plan === "free");
  $("anthStatus").innerHTML = me.connected.anthropic ? `${icon("check")}Connected` : "";
  $("oaiStatus").innerHTML = me.connected.openai ? `${icon("check")}Connected` : "";
  renderPlanCards();
}

function openPricing() { renderPlanCards(); $("pricingDlg").showModal(); }
$("upgradeBtn").onclick = openPricing;
$("changePlan").onclick = () => { $("settings").close(); openPricing(); };
$("planChoices").onclick = async (e) => {
  const b = e.target.closest("[data-checkout]");
  if (!b) return;
  b.disabled = true;
  try {
    const { url } = await api("/api/billing/checkout", { body: { plan: b.dataset.checkout } });
    location.href = url; // Stripe's secure checkout page
  } catch (err) {
    toast(err.message);
  } finally {
    b.disabled = false;
  }
};
$("manageBilling").onclick = async () => {
  try {
    const { url } = await api("/api/billing/portal", { body: {} });
    location.href = url;
  } catch (err) { toast(err.message); }
};

// ---------------------------------------------------------------- settings / own keys
$("settingsBtn").onclick = () => $("settings").showModal();
$("saveKeys").onclick = async () => {
  try {
    let n = 0;
    if ($("anthKey").value) { await api("/api/keys", { body: { provider: "anthropic", key: $("anthKey").value } }); n++; }
    if ($("oaiKey").value) { await api("/api/keys", { body: { provider: "openai", key: $("oaiKey").value } }); n++; }
    $("anthKey").value = $("oaiKey").value = "";
    await refreshMe();
    toast(n ? "Keys saved." : "Paste a key first.");
  } catch (err) { toast(err.message); }
};
$("clearKeys").onclick = async () => {
  await api("/api/keys", { body: { provider: "anthropic", key: "" } });
  await api("/api/keys", { body: { provider: "openai", key: "" } });
  await refreshMe();
  toast("Both keys disconnected.");
};

// ---------------------------------------------------------------- model menu
const keyProvider = (m) => (m.provider === "openai" ? "openai" : "anthropic"); // Nova runs on Claude
// Allowed by the plan (or the owner account, or the user's own key)?
const planAllows = (m) => state.me.owner || state.me.connected[keyProvider(m)] || rank(state.me.plan) >= rank(m.tier);
// Or with one of the free "any AI" messages
const anyLeft = () => state.me.anyModel?.left || 0;
const canUse = (m) => planAllows(m) || anyLeft() > 0;

function setModel(id) {
  state.model = state.models.find((m) => m.id === id) || state.models[0];
  store.set("model", state.model.id);
  $("modelName").textContent = state.model.label;
  renderModelMenu();
  if (state.model.provider === "nova" && state.mode !== "blender") setMode("blender");
}

function renderModelMenu() {
  const groups = [["nova", "Made by Nova"], ["anthropic", "Claude by Anthropic"], ["openai", "GPT by OpenAI"]];
  $("modelMenu").innerHTML = groups.map(([p, title]) => `<h4>${title}</h4>` + state.models
    .filter((m) => m.provider === p)
    .map((m) => {
      const sel = m.id === state.model?.id;
      const tag = sel ? `<span class="tag sel">${icon("check")}</span>`
        : planAllows(m) ? ""
        : anyLeft() ? `<span class="tag free-left">${icon("spark")}${anyLeft()} free</span>`
        : `<span class="tag ${esc(m.tier)}">${icon("lock")}${esc(planInfo(m.tier).label)}</span>`;
      return `<button class="opt${m.provider === "nova" ? " nova" : ""}" role="option" aria-selected="${sel}" data-id="${esc(m.id)}"><b>${esc(m.label)}</b><small>${esc(m.desc || "")}</small>${tag}</button>`;
    }).join("")).join("");
}

function toggleMenu(open) {
  const menu = $("modelMenu");
  const show = open ?? menu.classList.contains("hidden");
  menu.classList.toggle("hidden", !show);
  $("modelBtn").setAttribute("aria-expanded", show);
}
$("modelBtn").onclick = (e) => { e.stopPropagation(); toggleMenu(); };
$("modelMenu").onclick = (e) => {
  const opt = e.target.closest(".opt");
  if (!opt) return;
  const m = state.models.find((x) => x.id === opt.dataset.id);
  toggleMenu(false);
  if (!canUse(m)) { openPricing(); return; }
  setModel(m.id);
  if (!planAllows(m)) toast(`Each message to ${m.label} uses 1 of your ${anyLeft()} free messages to any AI. They come back 24 hours after you use them.`);
};
document.addEventListener("click", (e) => { if (!e.target.closest(".model-pick")) toggleMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { toggleMenu(false); closeSide(); } });

// ---------------------------------------------------------------- mode + suggestions
const SUGGESTIONS = {
  chat: [
    ["Explain something", "like how black holes form, simply"],
    ["Write for me", "a friendly email asking for a day off"],
    ["Help me code", "a JavaScript function that sorts by date"],
    ["Make a plan", "for a 3-day trip to Tokyo on a budget"],
  ],
  blender: [
    ["Low-poly cabin", "with a pink roof and a pine tree"],
    ["Cartoon robot", "with round eyes and antenna"],
    ["Coffee mug", "with a handle and a saucer"],
    ["Little island", "with palm trees and a dock"],
  ],
};
function renderSuggestions() {
  $("emptyTitle").textContent = state.mode === "blender" ? "What should we build in 3D?" : "What can I help with?";
  $("suggestions").innerHTML = SUGGESTIONS[state.mode]
    .map(([a, b]) => `<button class="sugg" data-text="${esc(`${a} ${b}`)}"><b>${esc(a)}</b><span>${esc(b)}</span></button>`).join("");
}
$("suggestions").onclick = (e) => {
  const s = e.target.closest(".sugg");
  if (!s) return;
  const t = s.dataset.text;
  $("input").value = state.mode === "blender" ? `Make a ${t.charAt(0).toLowerCase()}${t.slice(1)}` : t;
  $("composer").requestSubmit();
};

document.querySelectorAll(".mode-toggle button").forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });
function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll(".mode-toggle button").forEach((x) => x.classList.toggle("active", x.dataset.mode === mode));
  $("input").placeholder = mode === "blender" ? "Describe a 3D model" : "Message Nova";
  renderSuggestions();
}

// ---------------------------------------------------------------- sidebar (mobile drawer)
function closeSide() { $("app").classList.remove("side-open"); }
$("openSide").onclick = () => $("app").classList.add("side-open");
$("closeSide").onclick = closeSide;
$("scrim").onclick = closeSide;

// ---------------------------------------------------------------- conversations
async function loadConversations() {
  const { conversations } = await api("/api/conversations");
  $("convoList").innerHTML = conversations.length
    ? "<h4>Recent</h4>" + conversations.map((c) => `
      <div class="convo${c.id === state.conversationId ? " active" : ""}" data-id="${Number(c.id)}" role="button" tabindex="0">
        ${icon(c.mode === "blender" ? "cube" : "chat")}<span>${esc(c.title)}</span>
        <button class="icon del" data-del="${Number(c.id)}" aria-label="Delete chat">${icon("trash")}</button>
      </div>`).join("")
    : `<p class="convo-empty">Your chats will show up here.</p>`;
}
$("convoList").onclick = async (e) => {
  const del = e.target.closest("[data-del]");
  if (del) {
    e.stopPropagation();
    const id = Number(del.dataset.del);
    await api(`/api/conversations/${id}`, { method: "DELETE" });
    if (state.conversationId === id) newChat();
    loadConversations();
    toast("Chat deleted.");
    return;
  }
  const c = e.target.closest(".convo");
  if (c) { openConversation(Number(c.dataset.id)); closeSide(); }
};
$("convoList").onkeydown = (e) => { if (e.key === "Enter" && e.target.classList.contains("convo")) e.target.click(); };

async function openConversation(id) {
  if (state.busy) return;
  const { conversation, messages } = await api(`/api/conversations/${id}`);
  state.conversationId = conversation.id;
  setMode(conversation.mode);
  clearMessages();
  for (const m of messages) addMessage(m.role, m.content, m.model, m.attachments);
  // Start at your last question, like scrolling back to where you left off
  const lastQ = [...$("messages").querySelectorAll(".msg.user")].pop();
  $("messages").scrollTop = lastQ ? lastQ.offsetTop - $("messages").offsetTop - 12 : 0;
  loadConversations();
}

function newChat() {
  if (state.busy) state.controller?.abort();
  state.conversationId = null;
  clearMessages();
  $("emptyState").classList.remove("hidden");
  loadConversations();
  closeSide();
  $("input").focus();
}
$("newChat").onclick = newChat;

function clearMessages() {
  $("messages").querySelectorAll(".msg").forEach((n) => n.remove());
  $("emptyState").classList.add("hidden");
}

// ---------------------------------------------------------------- markdown
const inline = (s) => esc(s)
  .replace(/`([^`]+)`/g, "<code>$1</code>")
  .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
  .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>")
  .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

function renderBlocks(text) {
  let html = "", para = [], list = null;
  const flushP = () => { if (para.length) { html += `<p>${inline(para.join("\n")).replace(/\n/g, "<br>")}</p>`; para = []; } };
  const flushL = () => { if (list) { html += `<${list.t}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.t}>`; list = null; } };
  for (const ln of text.split("\n")) {
    let m;
    if (!ln.trim()) { flushP(); flushL(); continue; }
    if ((m = ln.match(/^(#{1,4})\s+(.*)/))) { flushP(); flushL(); const n = Math.min(m[1].length + 2, 5); html += `<h${n}>${inline(m[2])}</h${n}>`; continue; }
    const ul = ln.match(/^\s*[-*•]\s+(.*)/), ol = ln.match(/^\s*\d+[.)]\s+(.*)/);
    if (ul || ol) {
      flushP();
      const t = ul ? "ul" : "ol";
      if (!list || list.t !== t) { flushL(); list = { t, items: [] }; }
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (list) { list.items[list.items.length - 1] += " " + ln.trim(); continue; }
    para.push(ln);
  }
  flushP(); flushL();
  return html;
}

function renderMarkdown(src) {
  const parts = src.split(/```([\w+-]*)[^\n]*\n?([\s\S]*?)(?:```|$)/g);
  let html = "";
  for (let i = 0; i < parts.length; i += 3) {
    html += renderBlocks(parts[i]);
    if (i + 2 < parts.length) {
      const lang = parts[i + 1] || "code", code = parts[i + 2];
      const isBlender = /import\s+bpy|nova_helpers/.test(code);
      html += `<div class="codeblock"><div class="code-head"><span>${esc(isBlender ? "Blender Python script" : lang)}</span>`
        + (isBlender ? `<button class="blend" data-dl>${icon("down")}Download .py</button>` : "")
        + `<button data-copy>${icon("copy")}Copy</button></div><pre><code>${esc(code.replace(/\n$/, ""))}</code></pre></div>`;
    }
  }
  return html;
}

// ---------------------------------------------------------------- messages
function addMessage(role, content, modelId, attachments) {
  $("emptyState").classList.add("hidden");
  const wrap = document.createElement("div");
  wrap.className = `msg ${role}`;
  if (role === "assistant") {
    const m = state.models.find((x) => x.id === modelId);
    wrap.innerHTML = `<div class="who"><svg><use href="#logo"/></svg>${esc(m ? m.label : "Nova")}</div><div class="bubble"></div>
      <div class="msg-actions"><button class="icon" data-copymsg aria-label="Copy reply">${icon("copy")}</button></div>`;
  } else {
    wrap.innerHTML = `<div class="bubble"></div>`;
  }
  $("messages").appendChild(wrap);
  setContent(wrap, content);
  if (attachments) setAttachments(wrap, attachments);
  return wrap;
}

// ---------------------------------------------------------------- Nova 1.0 results
const fmt = (n) => Number(n).toLocaleString("en-US");
const meters = (v) => v.map((x) => (x >= 10 ? Math.round(x) : Math.round(x * 10) / 10)).join(" × ") + " m";

function novaCard(a) {
  const r = a.report || {};
  const [cls, head] = r.ok ? ["ok", `Tested in Blender ${r.blender || ""}`]
    : r.tested ? ["bad", "Couldn't get this script to run in Blender"]
    : ["warn", "Not tested in Blender"];
  const facts = r.stats ? `<p class="facts">${fmt(r.stats.objects)} objects · ${fmt(r.stats.faces)} faces · ${esc(meters(r.stats.size_m))}</p>` : "";
  const items = [
    ...(r.fixes || []).map((t) => ["Fixed", t]),
    ...(r.improvements || []).map((t) => ["Improved", t]),
    ...(r.warnings || []).map((t) => ["Check", t]),
    ...(r.error ? [["Error", r.error]] : []),
    ...(r.note ? [["Note", r.note]] : []),
  ];
  const list = items.length ? `<ul>${items.map(([k, t]) => `<li><b>${k}:</b> ${esc(t)}</li>`).join("")}</ul>` : "";
  const shot = !a.png ? "" : a.glb
    ? `<button type="button" class="nova-shot" data-view3d="${esc(a.glb)}" aria-label="Open the 3D view"><img src="${esc(a.png)}" alt="Rendered preview of the model"><span>${icon("cube")}Tap to turn it in 3D</span></button>`
    : `<div class="nova-shot"><img src="${esc(a.png)}" alt="Rendered preview of the model"></div>`;
  const actions = a.glb ? `<div class="row">
      <button type="button" class="btn pink" data-view3d="${esc(a.glb)}">${icon("cube")}View in 3D</button>
      <a class="btn ghost" href="${esc(a.glb)}${DEMO ? "" : "?download=1"}" download="nova-model.glb" data-glb>${icon("down")}Download .glb</a></div>` : "";
  return `<div class="nova-card ${cls}">${shot}<div class="nova-info">
    <p class="nova-head">${icon(cls === "ok" ? "check" : "spark")}<b>Nova 1.0</b><span>${esc(head)}</span></p>${facts}${list}${actions}</div></div>`;
}

function setAttachments(wrap, a) {
  wrap.querySelector(".nova-card")?.remove();
  if (a) wrap.querySelector(".bubble").insertAdjacentHTML("afterend", novaCard(a));
}

// The live "what Nova is doing" line under a reply
function setStatus(wrap, text) {
  let el = wrap.querySelector(".nova-status");
  if (!text) { el?.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.className = "nova-status";
    el.setAttribute("role", "status");
    wrap.querySelector(".bubble").after(el);
  }
  el.innerHTML = `<span class="spin" aria-hidden="true"></span>${esc(text)}`;
}

// The 3D viewer (Google's <model-viewer>), loaded the first time someone opens a model
let viewerScript = null;
function loadViewer() {
  viewerScript ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.type = "module";
    s.src = "vendor/model-viewer.min.js";
    s.onload = () => customElements.whenDefined("model-viewer").then(resolve);
    s.onerror = () => { viewerScript = null; s.remove(); reject(new Error("load failed")); };
    document.head.appendChild(s);
  });
  return viewerScript;
}
async function openViewer(url) {
  const box = $("viewerBox");
  box.innerHTML = '<p class="viewer-msg"><span class="spin"></span>Loading the 3D viewer…</p>';
  $("viewerDlg").showModal();
  try {
    await loadViewer();
  } catch {
    box.innerHTML = '<p class="viewer-msg">The 3D viewer didn\'t load. Check your connection and try again.</p>';
    return;
  }
  box.innerHTML = `<model-viewer src="${esc(url)}" camera-controls touch-action="pan-y" auto-rotate auto-rotate-delay="0"
    rotation-per-second="20deg" shadow-intensity="1" exposure="1.05" environment-image="neutral"
    ar ar-modes="webxr quick-look" alt="Nova's 3D model"></model-viewer>`;
}
$("viewerDlg").addEventListener("close", () => { $("viewerBox").innerHTML = ""; });

function setContent(wrap, content, streaming = false) {
  wrap.raw = content;
  const bubble = wrap.querySelector(".bubble");
  if (!wrap.classList.contains("assistant")) { bubble.textContent = content; return; }
  bubble.innerHTML = content
    ? renderMarkdown(content) + (streaming ? '<span class="cursor"></span>' : "")
    : '<span class="typing"><i></i><i></i><i></i></span>';
}

// Copy / download buttons (one listener for every message)
$("messages").onclick = async (e) => {
  const view3d = e.target.closest("[data-view3d]"), glb = e.target.closest("[data-glb]");
  if (view3d) { openViewer(view3d.dataset.view3d); return; }
  if (glb && DEMO) { e.preventDefault(); toast("Downloads are off in this preview. On your live site this saves the .glb file."); return; }
  const copyBtn = e.target.closest("[data-copy]"), dl = e.target.closest("[data-dl]"), copyMsg = e.target.closest("[data-copymsg]");
  if (copyBtn || copyMsg) {
    const text = copyBtn ? copyBtn.closest(".codeblock").querySelector("pre").textContent : copyMsg.closest(".msg").raw;
    try { await navigator.clipboard.writeText(text); toast("Copied."); } catch { toast("Couldn't copy. Select the text and copy it instead."); }
  }
  if (dl) {
    if (DEMO) { toast("Downloads are off in this preview. On your live site this saves the .py file. Use Copy for now."); return; }
    const code = dl.closest(".codeblock").querySelector("pre").textContent;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([code], { type: "text/x-python" }));
    a.download = `nova_model_${Date.now()}.py`;
    a.click();
    toast("Saved. In Blender: Scripting tab → Open → Run Script.");
  }
};

function scrollDown(onlyIfNear = true) {
  const el = $("messages");
  if (!onlyIfNear || el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
}

// ---------------------------------------------------------------- composer
const input = $("input");
const autosize = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 220) + "px"; };
input.addEventListener("input", () => { autosize(); store.set("draft", input.value); });
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); }
});
input.value = store.get("draft") || "";

function setBusy(busy) {
  state.busy = busy;
  const b = $("sendBtn");
  b.classList.toggle("stop", busy);
  b.innerHTML = icon(busy ? "stop" : "send");
  b.setAttribute("aria-label", busy ? "Stop" : "Send");
}

$("composer").onsubmit = async (e) => {
  e.preventDefault();
  if (state.busy) { state.controller?.abort(); return; }
  const text = input.value.trim();
  if (!text) return;
  if (!canUse(state.model)) { openPricing(); return; }

  input.value = "";
  store.set("draft", "");
  autosize();
  addMessage("user", text);
  const reply = addMessage("assistant", "", state.model.id);
  scrollDown(false);
  setBusy(true);
  state.controller = new AbortController();

  let full = "";
  try {
    await chatStream(
      { message: text, modelId: state.model.id, mode: state.mode, conversationId: state.conversationId },
      (ev) => {
        if (ev.type === "start") state.conversationId = ev.conversationId;
        if (ev.type === "text" || ev.type === "set") {
          full = ev.type === "set" ? ev.text : full + ev.text;
          setContent(reply, full, true);
          scrollDown();
        }
        if (ev.type === "status") { setStatus(reply, ev.text); scrollDown(); }
        if (ev.type === "artifact") { setAttachments(reply, ev.attachments); scrollDown(); }
        if (ev.type === "error") throw new Error(ev.error);
      },
      state.controller.signal
    );
    setStatus(reply, null);
    setContent(reply, full || "(No reply)");
  } catch (err) {
    setStatus(reply, null);
    if (state.controller.signal.aborted) {
      if (full) setContent(reply, full); else reply.remove();
    } else {
      reply.remove();
      const box = addMessage("error", err.message);
      if (err.status === 402) { const b = document.createElement("button"); b.className = "btn pink"; b.style.marginTop = "10px";
        b.textContent = "See Pro"; b.onclick = openPricing; box.querySelector(".bubble").appendChild(b); }
    }
  } finally {
    setBusy(false);
    scrollDown();
    refreshMe();
    loadConversations();
  }
};

start();
