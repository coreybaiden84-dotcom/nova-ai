// Runs Nova's Blender scripts in a locked-down child process and collects the results.
//
// Safety: a model script is code the AI wrote, so it never runs with access to the site's
// secrets. Each test runs:
//   - as a separate Linux user (NOVA_SANDBOX_USER, default "nova-sandbox") that can't read
//     the app, the database or the server's environment,
//   - with an empty environment (no API keys), in a fresh temporary folder,
//   - with a time limit, one test at a time,
//   - behind the runner's own guard (no network, no programs, no files outside its folder).
// If the server can't switch users (it isn't running as root, e.g. on your own computer),
// tests are skipped unless NOVA_ALLOW_UNSANDBOXED=1 is set.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(here, "blender_runner.py");
const TIMEOUT_MS = Number(process.env.NOVA_TEST_TIMEOUT_MS || 120000);

// How to start Blender: a Python that has the bpy module, or the blender program itself
function command(scriptPath, outDir, runnerPath) {
  if (process.env.NOVA_BLENDER_PYTHON) return [process.env.NOVA_BLENDER_PYTHON, ["-I", runnerPath, scriptPath, outDir]];
  if (process.env.NOVA_BLENDER) {
    return [process.env.NOVA_BLENDER, ["-b", "--factory-startup", "--offline-mode", "--python-exit-code", "1",
      "--python", runnerPath, "--", scriptPath, outDir]];
  }
  return null;
}

let sandbox; // { uid, gid } or null, worked out once
let sandboxBlocked = false; // the host doesn't let the server switch users
function sandboxUser() {
  if (sandbox !== undefined) return sandbox;
  sandbox = null;
  if (process.getuid?.() === 0) {
    const name = process.env.NOVA_SANDBOX_USER || "nova-sandbox";
    try {
      sandbox = {
        uid: Number(execFileSync("id", ["-u", name]).toString().trim()),
        gid: Number(execFileSync("id", ["-g", name]).toString().trim()),
      };
    } catch {
      console.error(`Nova: the sandbox user "${name}" doesn't exist, so Blender tests are off. See the Dockerfile.`);
    }
  }
  return sandbox;
}

export function blenderStatus() {
  if (!command("x", "y", "z")) return { available: false, reason: "Blender isn't set up (NOVA_BLENDER_PYTHON or NOVA_BLENDER)." };
  if (sandboxBlocked) return { available: false, reason: "This host doesn't let the server start Blender as the sandbox user." };
  if (!sandboxUser() && process.env.NOVA_ALLOW_UNSANDBOXED !== "1") {
    return { available: false, reason: "Blender tests need the sandbox user (run in the Docker image)." };
  }
  return { available: true };
}

// One test at a time: Blender uses a lot of memory
let queue = Promise.resolve();
export function testInBlender(script, signal) {
  const run = queue.then(() => (signal?.aborted ? { ok: false, stage: "stopped", error: "Stopped." } : runOnce(script, signal)));
  queue = run.catch(() => {});
  return run;
}

async function runOnce(script, signal) {
  const status = blenderStatus();
  if (!status.available) return { ok: false, skipped: true, error: status.reason };

  const job = await fs.mkdtemp(path.join(os.tmpdir(), "nova-job-"));
  try {
    const scriptPath = path.join(job, "script.py");
    const runnerPath = path.join(job, "runner.py");
    await fs.writeFile(scriptPath, script);
    await fs.copyFile(RUNNER, runnerPath);
    const user = sandboxUser();
    if (user) {
      for (const f of [job, scriptPath, runnerPath]) await fs.chown(f, user.uid, user.gid);
      await fs.chmod(job, 0o700);
    }
    const [cmd, args] = command(scriptPath, job, runnerPath);
    const out = await new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd: job,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: job, TMPDIR: job, LANG: "C.UTF-8" },
        ...(user || {}),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", (d) => { if (stdout.length < 2e6) stdout += d; });
      child.stderr.on("data", (d) => { if (stderr.length < 2e5) stderr += d; });
      const kill = () => child.kill("SIGKILL");
      const timer = setTimeout(kill, TIMEOUT_MS);
      signal?.addEventListener("abort", kill, { once: true });
      const finish = (r) => { clearTimeout(timer); signal?.removeEventListener("abort", kill); resolve(r); };
      child.on("close", (code, sig) => finish({ code, signal: sig, stdout, stderr }));
      child.on("error", (err) => finish({ code: -1, stdout, stderr: String(err), spawnError: err.code }));
    });

    if (out.spawnError === "EPERM" && user) {
      sandboxBlocked = true;
      console.error("Nova: the server isn't allowed to start Blender as the sandbox user here, so Blender tests are off.");
      return { ok: false, skipped: true, error: blenderStatus().reason };
    }
    if (out.spawnError) return { ok: false, skipped: true, error: `Couldn't start Blender (${out.spawnError}).` };
    const line = out.stdout.split("\n").reverse().find((l) => l.startsWith("NOVA_RESULT:"));
    if (!line) {
      if (signal?.aborted) return { ok: false, stage: "stopped", error: "Stopped." };
      const why = out.signal === "SIGKILL" ? `The script took longer than ${TIMEOUT_MS / 1000} seconds.` : "Blender stopped unexpectedly.";
      return { ok: false, stage: "crash", error: `${why}\n${out.stderr.slice(-1500)}` };
    }
    let result;
    try {
      result = JSON.parse(line.slice("NOVA_RESULT:".length));
    } catch {
      return { ok: false, stage: "crash", error: "Blender's report couldn't be read." };
    }
    // Read the files while the job folder still exists (never follow links the script made)
    const readFile = async (name) => {
      if (typeof name !== "string") return undefined;
      const p = path.join(job, path.basename(name));
      const st = await fs.lstat(p).catch(() => null);
      return st?.isFile() && st.size < 40e6 ? fs.readFile(p) : undefined;
    };
    result.png = await readFile(result.png);
    result.glb = await readFile(result.glb);
    result.views = (await Promise.all((Array.isArray(result.views) ? result.views : []).slice(0, 3).map(readFile))).filter(Boolean);
    return result;
  } finally {
    await fs.rm(job, { recursive: true, force: true });
  }
}

export const blenderConfigured = () => !!command("x", "y", "z") && existsSync(RUNNER);
export const newFileId = () => crypto.randomUUID();
