import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Open the database. If the folder in DATABASE_PATH can't be used (for example a host
// disk that isn't attached), fall back to a local file instead of crashing.
function openDatabase() {
  const wanted = process.env.DATABASE_PATH || "nova.db";
  try {
    fs.mkdirSync(path.dirname(path.resolve(wanted)), { recursive: true });
    return new Database(wanted);
  } catch (err) {
    console.error(`WARNING: can't open the database at ${wanted} (${err.message}).`);
    console.error("WARNING: using ./nova.db instead. Accounts and chats are lost whenever the server restarts.");
    return new Database("nova.db");
  }
}
const db = openDatabase();
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_pro INTEGER NOT NULL DEFAULT 0,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  anthropic_key_enc TEXT,
  openai_key_enc TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New chat',
  mode TEXT NOT NULL DEFAULT 'chat',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  model TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS usage (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
`);

// Upgrade older databases: the single "is_pro" flag became a "plan" column (free, pro or max)
if (!db.prepare("PRAGMA table_info(users)").all().some((c) => c.name === "plan")) {
  db.exec("ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'");
  db.exec("UPDATE users SET plan = 'pro' WHERE is_pro = 1");
}

// Nova's results (preview picture, 3D model, test report) are saved with the message
if (!db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === "attachments")) {
  db.exec("ALTER TABLE messages ADD COLUMN attachments TEXT");
}

// "Any AI" free messages: when each one was used (they come back 24 hours later)
db.exec(`CREATE TABLE IF NOT EXISTS any_model_uses (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS any_model_uses_user ON any_model_uses (user_id, used_at);`);

export default db;

// ---- Encryption for users' own API keys (AES-256-GCM, key derived from APP_SECRET) ----
function encKey() {
  return crypto.createHash("sha256").update(String(process.env.APP_SECRET)).digest();
}
export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}
export function decrypt(blob) {
  if (!blob) return null;
  try {
    const [iv, tag, data] = blob.split(".").map((s) => Buffer.from(s, "base64"));
    const decipher = crypto.createDecipheriv("aes-256-gcm", encKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null; // APP_SECRET changed, so this saved key can't be read; the user can paste it again
  }
}

// ---- Daily message counting ----
const today = () => new Date().toISOString().slice(0, 10);
export function getUsage(userId) {
  const row = db.prepare("SELECT count FROM usage WHERE user_id=? AND day=?").get(userId, today());
  return row ? row.count : 0;
}
export function addUsage(userId, amount = 1) {
  db.prepare(
    `INSERT INTO usage (user_id, day, count) VALUES (?, ?, ?)
     ON CONFLICT(user_id, day) DO UPDATE SET count = count + excluded.count`
  ).run(userId, today(), amount);
}

// ---- "Any AI" free messages: a rolling 24-hour window ----
const DAY_MS = 24 * 3600 * 1000;
export function anyModelUses(userId) {
  const since = Date.now() - DAY_MS;
  const rows = db.prepare("SELECT used_at FROM any_model_uses WHERE user_id=? AND used_at>? ORDER BY used_at").all(userId, since);
  return { used: rows.length, nextBackAt: rows.length ? rows[0].used_at + DAY_MS : null };
}
export function addAnyModelUse(userId) {
  db.prepare("INSERT INTO any_model_uses (user_id, used_at) VALUES (?, ?)").run(userId, Date.now());
  db.prepare("DELETE FROM any_model_uses WHERE used_at < ?").run(Date.now() - 2 * DAY_MS); // tidy up old rows
}
