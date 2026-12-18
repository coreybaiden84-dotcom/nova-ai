// Fake backend for the design preview only. The real site uses src/server.js.
(() => {
  // Filled in by build-preview.mjs from the real site's files
  const D = window.NOVA_DATA;
  const MODELS = D.models;
  const PLANS = [
    { id: "free", label: "Free", priceCents: 0, limit: 20 },
    { id: "pro", label: "Pro", priceCents: 4000, limit: 300 },
    { id: "max", label: "Max", priceCents: 10000, limit: 500 },
  ];

  const CABIN = D.sampleScript;
  const SAMPLE_REPORT = { tested: true, ok: true, blender: "5.3.1", fixes: [], improvements: [], warnings: [],
    stats: { objects: 29, faces: 1040, materials: 9, size_m: [18, 18, 4.283] } };
  const SAMPLE_FILES = { png: "nova-sample/preview.png", glb: D.sampleGlb };

  const blenderReply = (intro) => `${intro}

\`\`\`python
${CABIN}
\`\`\`

To use it in Blender: open the **Scripting** tab, click **New**, paste the script, and press **Run Script**. Press **F12** to render a picture.

Ideas for next: *make the roof red*, *add a porch with railings*, *put snow on the roof*.`;

  // Nova writes "from nova_helpers import *" and the server swaps in the toolkit
  const expandHelpers = (text) => text.replace(/^[ \t]*from nova_helpers import \*[^\n]*$/m, () => D.helpers);
  const PREVIEW_NOTE = "This preview can't run Blender. On your live site, Nova 1.0 runs this script in Blender, fixes any errors, checks renders from four sides and shows the model in 3D.";

  const db = {
    loggedIn: false,
    me: { email: "you@example.com", plan: "pro", connected: { anthropic: false, openai: false }, usedToday: 3, limit: 300, anyModel: { total: 5, left: 5, nextBackAt: null } },
    nextId: 3,
    convos: [
      { id: 2, title: "Plan a weekend in Lisbon", mode: "chat", messages: [
        { role: "user", content: "Plan a relaxed weekend in Lisbon for two people" },
        { role: "assistant", model: "claude-sonnet-5-5", content: "Here's an easy-going plan:\n\n### Saturday\n- **Morning:** coffee and a pastel de nata in Belém, then the Jerónimos Monastery\n- **Afternoon:** ride tram 28 through Alfama and stop at a viewpoint\n- **Evening:** dinner and live fado in Alfama\n\n### Sunday\n- **Morning:** LX Factory for shops and brunch\n- **Afternoon:** train to Cascais for the beach\n- **Evening:** sunset at the Miradouro de Santa Catarina\n\nWant me to add restaurant ideas or a budget?" },
      ] },
      { id: 1, title: "Cozy log cabin with pine trees", mode: "blender", messages: [
        { role: "user", content: "Build me a cozy log cabin with a chimney and some pine trees" },
        { role: "assistant", model: "nova-1.0", attachments: { ...SAMPLE_FILES, report: SAMPLE_REPORT },
          content: blenderReply("Here's a cozy log cabin with a gable roof, a stone chimney, glowing windows, a porch step and three pine trees. The cabin is 4 m wide and 3 m deep, on an 18 m patch of grass.") },
      ] },
    ],
  };

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Real answers: the preview asks Claude through the viewer's own Claude account.
  // Opened outside claude.ai, this is null and the preview falls back to sample replies.
  let samplePromise = null;
  const getSample = () => (samplePromise ??= window.claude?.use
    ? window.claude.use("sample").catch(() => null)
    : Promise.resolve(null));

  const SYSTEM = {
    chat: "You are Nova, a helpful, friendly AI assistant on the Nova AI website. Answer the user's latest message directly and naturally. Use Markdown (headings, lists, **bold**, code blocks) when it helps. Keep casual replies short.",
    nova: D.novaSystem,
    blender: "You are Nova 3D, an expert Blender modeler. When the user describes a 3D model or scene, write ONE complete Python script for Blender 4.x using the bpy API that builds it from scratch. Rules: start by deleting all objects in the scene; use only bpy, bmesh, math and mathutils; give objects clear names; add materials with colors; add a camera and a light. Put the whole script in a single ```python code block, then explain in a few short steps how to run it (Blender > Scripting tab > New > paste > Run Script). If the message isn't a 3D request, reply briefly and ask what they'd like to build.",
  };

  // Claude wants alternating user/assistant turns that end on the user.
  function toTurns(messages, mode) {
    messages = messages.map(({ role, content }) => ({ role, content: content.split(D.helpers).join("from nova_helpers import *") }));
    const turns = [];
    for (const m of messages) {
      const last = turns[turns.length - 1];
      if (last && last.role === m.role) last.content += "\n\n" + m.content;
      else turns.push({ role: m.role, content: m.content });
    }
    while (turns.length && turns[0].role !== "user") turns.shift();
    if (turns.length) turns[0].content = `[Instructions]\n${SYSTEM[mode]}\n\n[User message]\n${turns[0].content}`;
    return turns.slice(-30);
  }
  const fail = (msg) => { throw new Error(msg); };
  const find = (id) => db.convos.find((c) => c.id === Number(id));

  window.NOVA_DEMO = {
    openConversation: 1,

    async api(url, opts = {}) {
      await wait(120);
      const method = opts.method || (opts.body ? "POST" : "GET");
      const body = opts.body || {};
      if (url === "/api/login" || url === "/api/signup") {
        if (!body.email) fail("Enter your email.");
        if (String(body.password || "").length < 8) fail("Password must be at least 8 characters.");
        db.loggedIn = true; db.me.email = body.email; return { ok: true };
      }
      if (url === "/api/logout") { db.loggedIn = false; return { ok: true }; }
      if (url === "/api/models") return { models: MODELS, default: "nova-1.0", plans: PLANS, anyModelDaily: 5, nova: { testing: false, cost: 3 } };
      if (!db.loggedIn) { const e = new Error("Please log in."); e.status = 401; throw e; }
      if (url === "/api/me") return structuredClone(db.me);
      if (url === "/api/conversations") return { conversations: db.convos.map(({ id, title, mode }) => ({ id, title, mode })) };
      const m = url.match(/^\/api\/conversations\/(\d+)$/);
      if (m && method === "DELETE") { db.convos = db.convos.filter((c) => c.id !== Number(m[1])); return { ok: true }; }
      if (m) { const c = find(m[1]) || fail("Not found"); return { conversation: c, messages: c.messages }; }
      if (url === "/api/keys") { db.me.connected[body.provider] = !!body.key; return { ok: true }; }
      if (url.startsWith("/api/billing")) fail("Payments are off in this preview. On your live site this opens Stripe's secure checkout.");
      fail("Unknown request");
    },

    async chat(body, onEvent, signal) {
      let c = body.conversationId && find(body.conversationId);
      if (!c) { c = { id: db.nextId++, title: body.message.slice(0, 60), mode: body.mode, messages: [] }; db.convos.unshift(c); }
      c.messages.push({ role: "user", content: body.message });
      onEvent({ type: "start", conversationId: c.id });
      const model = MODELS.find((x) => x.id === body.modelId);
      // A model above the plan uses one of the free "any AI" messages
      const rankOf = (id) => PLANS.findIndex((p) => p.id === id);
      if (model && rankOf(model.tier) > rankOf(db.me.plan)) {
        const any = db.me.anyModel;
        if (any.left <= 0) { const e = new Error(`${model.label} needs the Max plan, and you've used your 5 free messages to any AI. Your next free one comes back in 24 hours.`); e.status = 402; throw e; }
        any.left--;
        any.nextBackAt ??= Date.now() + 24 * 3600 * 1000;
      }
      const label = model?.label || "The model";

      const nova = model?.provider === "nova";
      const sample = await getSample();
      if (sample) {
        try {
          if (nova) onEvent({ type: "status", text: "Designing your model…" });
          const opts = { signal, cache: false, onText: ({ text }) => onEvent({ type: "set", text }) };
          if (model?.provider === "anthropic") opts.model = model.id; // falls back automatically if unavailable
          if (nova) opts.model = "claude-opus-5-5"; // Nova 1.0 runs on Claude Opus 5.5
          const res = await sample(toTurns(c.messages, nova ? "nova" : body.mode), opts);
          let text = nova ? expandHelpers(res.text) : res.text;
          if (nova && /```python/.test(text)) {
            const attachments = { report: { tested: false, note: PREVIEW_NOTE } };
            onEvent({ type: "set", text });
            onEvent({ type: "artifact", attachments });
            c.messages.push({ role: "assistant", model: body.modelId, content: text, attachments });
            db.me.usedToday += 3;
            onEvent({ type: "done" });
            return;
          }
          if (model?.provider === "openai") text += "\n\n*Preview note: GPT isn't available in the preview, so Claude answered. Your live site uses real GPT.*";
          onEvent({ type: "set", text });
          c.messages.push({ role: "assistant", model: body.modelId, content: text });
          db.me.usedToday++;
          onEvent({ type: "done" });
          return;
        } catch (err) {
          if (signal.aborted) {
            if (err?.text) c.messages.push({ role: "assistant", model: body.modelId, content: err.text });
            throw new DOMException("Stopped", "AbortError");
          }
          if (err?.code === "rate_limited") throw new Error("Claude is busy right now. Wait a minute and try again.");
          if (err?.code !== "not_granted") throw new Error(err?.message || "Couldn't get a reply. Try again.");
          // not_granted: fall through to the sample reply below
        }
      }
      const reply = nova || body.mode === "blender"
        ? blenderReply(`This preview can't reach Claude right now, so it always shows the same sample cabin. On your live site, ${label} builds a model for your exact request.`)
        : `This is a sample reply, because this preview can't reach Claude right now (open it on claude.ai and allow it to ask Claude for real answers). On your live site, **${label}** answers here in real time.`;
      await wait(500);
      let sent = "";
      for (let i = 0; i < reply.length; i += 7) {
        if (signal.aborted) break;
        const chunk = reply.slice(i, i + 7);
        sent += chunk;
        onEvent({ type: "text", text: chunk });
        await wait(14);
      }
      const attachments = nova && !signal.aborted ? { ...SAMPLE_FILES, report: { ...SAMPLE_REPORT, note: "This is the preview's sample model." } } : undefined;
      if (attachments) onEvent({ type: "artifact", attachments });
      if (sent) c.messages.push({ role: "assistant", model: body.modelId, content: sent, attachments });
      db.me.usedToday += nova ? 3 : 1;
      if (signal.aborted) throw new DOMException("Stopped", "AbortError");
      onEvent({ type: "done" });
    },
  };
})();
