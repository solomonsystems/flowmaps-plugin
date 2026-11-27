// What a session has already been told, kept on this machine (Flowmaps keeps no per-session state).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_ENTRIES = 5000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const LISTS = ["readFiles", "mentioned", "editMentioned"];
const FLAGS = ["signInShown", "hintAnswered", "nudged"];

function empty() {
  return { readFiles: [], mentioned: [], editMentioned: [], signInShown: false, hintAnswered: false, nudged: false };
}

function normalise(raw) {
  const state = empty();
  if (!raw || typeof raw !== "object") return state;
  for (const key of LISTS) {
    if (Array.isArray(raw[key])) state[key] = raw[key].filter((v) => typeof v === "string").slice(-MAX_ENTRIES);
  }
  for (const key of FLAGS) state[key] = raw[key] === true;
  return state;
}

// Lists merge as sets and flags stay set, so two hooks saving at once lose nothing that matters.
function merge(a, b) {
  const state = empty();
  for (const key of LISTS) state[key] = [...new Set([...a[key], ...b[key]])].slice(-MAX_ENTRIES);
  for (const key of FLAGS) state[key] = a[key] || b[key];
  return state;
}

function sessionsDir(env) {
  const data = env.CLAUDE_PLUGIN_DATA;
  return data && path.isAbsolute(data) ? path.join(data, "sessions") : null;
}

// Null without Claude Code's plugin data folder or a session id: no memory means no hints, rather than repeated ones.
export function sessionStore(env, sessionId) {
  const dir = sessionsDir(env);
  if (!dir || typeof sessionId !== "string" || sessionId === "") return null;
  const file = path.join(dir, `${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`);

  async function load() {
    try {
      return normalise(JSON.parse(await readFile(file, "utf8")));
    } catch {
      return empty();
    }
  }

  async function save(state) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const merged = merge(await load(), normalise(state));
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, JSON.stringify(merged), { mode: 0o600 });
    await rename(temp, file);
    return merged;
  }

  return { load, save };
}

// Drop sessions untouched for a week.
export async function pruneSessions(env, now = Date.now()) {
  const dir = sessionsDir(env);
  if (!dir) return;
  const names = await readdir(dir).catch(() => []);
  for (const name of names) {
    const file = path.join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info && now - info.mtimeMs > KEEP_MS) await rm(file, { force: true });
  }
}
