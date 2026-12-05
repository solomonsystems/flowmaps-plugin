// What a session has already been told, kept on this machine (Flowmaps keeps no per-session state).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const MAX_ENTRIES = 5000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const UNKNOWN_REPO_MS = 24 * 60 * 60 * 1000;
// A session tree (a main agent and its subagents, which share its session_id) has one file for what they share, and
// each agent one file for what it was told. A main agent's own file is the tree's file.
// Per agent: files read, flows and agent steps named, flows asked about after a push, its asks (one id each).
// Per tree: every ask (one id each, for the ceiling), repos a hint found known, and the repos' mapped commits.
const LISTS = ["readFiles", "mentioned", "editMentioned", "shownAgentSteps", "askedFlows", "asks", "treeAsks", "knownRepos", "mappedCommits"];
// halted: a 401 or a refresh that didn't help; keychainUnavailable: locked or slow. Both stop hints for the tree.
// planningHinted, riderShown: the planning line and the Read and write line, once an agent.
const FLAGS = ["signInShown", "halted", "keychainUnavailable", "planningHinted", "riderShown"];
const MAX_AGENT_ID = 200;

function empty() {
  // tokenSeenAt: when a hook last had a fresh token, so a refresh asked before it is known to have worked.
  const state = { refreshRequestedAt: 0, tokenSeenAt: 0 };
  for (const key of LISTS) state[key] = [];
  for (const key of FLAGS) state[key] = false;
  return state;
}

function normalise(raw) {
  const state = empty();
  if (!raw || typeof raw !== "object") return state;
  for (const key of LISTS) {
    if (Array.isArray(raw[key])) state[key] = raw[key].filter((v) => typeof v === "string").slice(-MAX_ENTRIES);
  }
  for (const key of FLAGS) state[key] = raw[key] === true;
  if (Number.isFinite(raw.refreshRequestedAt)) state.refreshRequestedAt = raw.refreshRequestedAt;
  if (Number.isFinite(raw.tokenSeenAt)) state.tokenSeenAt = raw.tokenSeenAt;
  return state;
}

// Lists merge as sets and flags stay set, so two hooks saving at once lose nothing that matters.
function merge(a, b) {
  const state = empty();
  for (const key of LISTS) state[key] = [...new Set([...a[key], ...b[key]])].slice(-MAX_ENTRIES);
  for (const key of FLAGS) state[key] = a[key] || b[key];
  state.refreshRequestedAt = Math.max(a.refreshRequestedAt, b.refreshRequestedAt);
  state.tokenSeenAt = Math.max(a.tokenSeenAt, b.tokenSeenAt);
  return state;
}

export function dataDir(env) {
  const data = env.CLAUDE_PLUGIN_DATA;
  return data && path.isAbsolute(data) ? data : null;
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

// Write to a temporary file, then rename: a reader never sees half a file.
async function writeJson(dir, file, value) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, file);
}

function storeFile(dir, key) {
  return path.join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
}

// Null without Claude Code's plugin data folder or a session id: no memory means no hints, rather than repeated ones.
export function sessionStore(env, sessionId, agentId = undefined) {
  const base = dataDir(env);
  if (!base || typeof sessionId !== "string" || sessionId === "") return null;
  const dir = path.join(base, "sessions");
  const file = storeFile(dir, agentId === undefined ? sessionId : `${sessionId}\u0000${agentId}`);
  const load = async () => normalise(await readJson(file));
  async function save(state) {
    const merged = merge(await load(), normalise(state));
    await writeJson(dir, file, merged);
    return merged;
  }
  return { load, save };
}

// A subagent's hooks carry its parent's session_id plus its own agent_id; a main agent's carry no agent_id.
function agentIdOf(input) {
  const id = input?.agent_id;
  return typeof id === "string" && id !== "" && id.length <= MAX_AGENT_ID ? id : undefined;
}

// { tree, agent } for a hook's input, or null when there is no memory to keep.
export function sessionStores(env, input) {
  const tree = sessionStore(env, input?.session_id);
  if (!tree) return null;
  const agentId = agentIdOf(input);
  const agent = agentId === undefined ? tree : sessionStore(env, input.session_id, agentId);
  return { tree, agent };
}

// A repo's mapped commit is kept as "owner/name commit time" entries, since lists only grow; the newest wins.
export function withMappedCommit(state, repo, commit, at = Date.now()) {
  return { ...state, mappedCommits: [`${repo} ${commit} ${at}`] };
}

export function mappedCommitOf(state, repo) {
  let best;
  for (const entry of state.mappedCommits) {
    const [name, commit, at] = entry.split(" ");
    if (name !== repo || !Number.isFinite(Number(at))) continue;
    if (!best || Number(at) > best.at) best = { commit, at: Number(at) };
  }
  return best?.commit;
}

// Repos Flowmaps said it doesn't know: not asked about again for a day.
export function unknownRepos(env) {
  const base = dataDir(env);
  if (!base) return null;
  const file = path.join(base, "unknown-repos.json");
  async function current(now) {
    const raw = (await readJson(file)) ?? {};
    return Object.fromEntries(Object.entries(raw).filter(([, at]) => Number.isFinite(at) && now - at < UNKNOWN_REPO_MS));
  }
  return {
    async has(repo, now = Date.now()) {
      return Object.hasOwn(await current(now), repo);
    },
    async add(repo, now = Date.now()) {
      await writeJson(base, file, { ...(await current(now)), [repo]: now });
    },
  };
}

// When a session last started in each repo with an answer from Flowmaps, so the next start asks what changed since.
const MAX_REPOS = 200;
export function lastSessions(env) {
  const base = dataDir(env);
  if (!base) return null;
  const file = path.join(base, "last-sessions.json");
  async function all() {
    const raw = (await readJson(file)) ?? {};
    return Object.fromEntries(Object.entries(raw).filter(([, at]) => Number.isFinite(at)));
  }
  return {
    async get(repo) {
      const at = (await all())[repo];
      return Number.isFinite(at) ? at : undefined;
    },
    async set(repo, at) {
      const kept = Object.entries({ ...(await all()), [repo]: at }).sort((a, b) => b[1] - a[1]).slice(0, MAX_REPOS);
      await writeJson(base, file, Object.fromEntries(kept));
    },
  };
}

// Drop sessions untouched for a week.
export async function pruneSessions(env, now = Date.now()) {
  const base = dataDir(env);
  if (!base) return;
  const dir = path.join(base, "sessions");
  const names = await readdir(dir).catch(() => []);
  for (const name of names) {
    const file = path.join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info && now - info.mtimeMs > KEEP_MS) await rm(file, { force: true });
  }
}
