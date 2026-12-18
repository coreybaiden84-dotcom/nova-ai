// Builds preview/index.html: the real front end in one file, with the fake backend
// from preview/demo.js, so the design can be shown at a link without a server.
// Run: node preview/build-preview.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MODELS } from "../src/models.js";
import { NOVA_SYSTEM, HELPERS } from "../src/nova/prompt.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

let html = read("../public/index.html");
const css = read("../public/style.css");
const app = read("../public/app.js");
const demo = read("demo.js");
// The sample cabin: the same script Nova would deliver (toolkit + model), tested in Blender 5.3.1
const sampleScript = `${HELPERS}\n\n${read("nova-sample/cabin_body.py").trim()}`;
const data = `window.NOVA_DATA = ${JSON.stringify({ models: MODELS, novaSystem: NOVA_SYSTEM, helpers: HELPERS, sampleScript,
  // The sample 3D model is embedded in the page (the preview host can't serve .glb files)
  sampleGlb: `data:model/gltf-binary;base64,${fs.readFileSync(path.join(here, "nova-sample", "model.glb")).toString("base64")}` })
  .replace(/</g, "\\u003c")};`;
for (const [name, src] of [["app.js", app], ["demo.js", demo], ["data", data]]) {
  if (src.includes("</script")) throw new Error(`${name} contains </script and can't be inlined`);
}

const demoCss = `
.demo-bar{position:fixed;top:0;left:0;right:0;z-index:200;height:30px;display:flex;align-items:center;justify-content:center;
  padding:0 12px;background:#06222e;color:#dff1f7;font-size:13px;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
body{padding-top:30px}.nav{top:30px}html{scroll-padding-top:110px}
@media(max-width:800px){.sidebar{top:30px}}`;

const swap = (from, to) => {
  if (!html.includes(from)) throw new Error(`Missing in index.html: ${from}`);
  html = html.replace(from, () => to);
};
swap("<title>Nova AI</title>", `<title>Nova AI</title>
  <meta name="claude:search" content="Design preview of Nova AI, a chat website for talking to Claude and GPT models, with Pro and Max plans and Nova 1.0, a 3D modeling AI that builds Blender models and shows them in a 3D viewer. Visitors see a landing page with features, pricing and FAQ, then log in to a chat screen with a model menu, saved chats and sample replies. Ice blue and deep teal with hot pink accents, similar to a ChatGPT-style chat app.">`);
swap(`<link rel="stylesheet" href="/style.css" />`, `<style>\n${css}\n${demoCss}\n</style>`);
swap("<body>", `<body>\n  <div class="demo-bar">Preview: real Claude replies, payments off</div>`);
swap(`<script src="/app.js" type="module"></script>`, `<script>\n${data}\n${demo}\n</script>\n<script type="module">\n${app}\n</script>`);

fs.writeFileSync(path.join(here, "index.html"), html);
// The 3D viewer, next to the page (publish preview/ with index.html, vendor/ and nova-sample/)
fs.mkdirSync(path.join(here, "vendor"), { recursive: true });
fs.copyFileSync(path.join(here, "..", "node_modules", "@google", "model-viewer", "dist", "model-viewer.min.js"),
  path.join(here, "vendor", "model-viewer.min.js"));
console.log("Wrote preview/index.html", (html.length / 1024).toFixed(0) + " KB");
