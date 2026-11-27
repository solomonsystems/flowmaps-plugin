// Claude Code hooks. Each returns the hook's JSON output, or null for no output. None ever blocks a tool:
// no permissionDecision is set, so Claude Code's own permission rules decide as usual.
// Only the server's own hint lines reach the agent, after hintLine's shape check; the plugin adds no text of its own.
import { HINT_TIMEOUT_MS, HOOK_BUDGET_MS, SIGN_IN_MESSAGE, STOP_BUDGET_MS, STOP_NUDGE, selectServer } from "./config.mjs";
import { KeychainUnavailable, keychainFor } from "./keychain.mjs";
import { editLines, readLines } from "./lines.mjs";
import { callTool, UnauthorizedError } from "./mcp.mjs";
import { tokenState } from "./oauth.mjs";
import { killChildren } from "./proc.mjs";
import { spawnRefresher } from "./refresh.mjs";
import { repoIdentity } from "./repo.mjs";
import { pruneSessions, sessionStore, unknownRepos } from "./state.mjs";
import { hintLine, withinBudget } from "./text.mjs";
import { sessionWork } from "./transcript.mjs";

// The server sends at most 3; this only bounds what a misbehaving answer could add.
const MAX_FLOWS = 3;
const MAX_ID = 100;
// A refresh asked for this long ago that still left the token expired has failed: stop for the session.
const REFRESH_GRACE_MS = 30_000;

function contextOutput(lines) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: lines.join("\n") } };
}

function defaults(deps) {
  const env = deps.env ?? process.env;
  const started = Date.now();
  return {
    env,
    server: deps.server === undefined ? selectServer(env) : deps.server,
    keychain: deps.keychain === undefined ? keychainFor() : deps.keychain,
    fetchImpl: deps.fetchImpl ?? fetch,
    spawnRefresher: deps.spawnRefresher ?? spawnRefresher,
    home: deps.home,
    deadline: started + (deps.budgetMs ?? HOOK_BUDGET_MS),
    hintTimeoutMs: deps.hintTimeoutMs ?? HINT_TIMEOUT_MS,
  };
}

// Abort the whole exchange (initialize and the call) at the hint's limit or the hook's deadline, whichever is first.
async function askHint(context, token, args) {
  const controller = new AbortController();
  const wait = Math.max(0, Math.min(context.hintTimeoutMs, context.deadline - Date.now()));
  const timer = setTimeout(() => controller.abort(), wait);
  try {
    return await callTool({ url: context.server.mcpUrl, token, name: "hint", args, signal: controller.signal, fetchImpl: context.fetchImpl });
  } finally {
    clearTimeout(timer);
  }
}

function parseAnswer(text) {
  if (typeof text !== "string") return null;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  if (body.known === false) return { known: false, flows: [] };
  if (!Array.isArray(body.flows)) return null;
  const flows = body.flows
    .filter((f) => typeof f?.flowId === "string" && f.flowId !== "" && f.flowId.length <= MAX_ID)
    .map((f) => ({ flowId: f.flowId, line: hintLine(f.line) }))
    .filter((f) => f.line !== null);
  return { known: true, flows };
}

// Signed out: tell the person once per session, and only in a repo Flowmaps could map.
async function signInNotice(store, state) {
  if (state.signInShown) return null;
  await store.save({ ...state, signInShown: true });
  return { systemMessage: SIGN_IN_MESSAGE };
}

// An expired token: start one background refresh and stay quiet; if it hasn't helped by a later hook, stop.
async function onExpired(context, store, state) {
  const asked = state.refreshRequestedAt;
  if (asked && Date.now() - asked > REFRESH_GRACE_MS) return store.save({ ...state, halted: true });
  if (asked) return null;
  context.spawnRefresher({ env: context.env });
  return store.save({ ...state, refreshRequestedAt: Date.now() });
}

async function readToken(context, store, state) {
  try {
    return await tokenState({ server: context.server, keychain: context.keychain });
  } catch (error) {
    if (error instanceof KeychainUnavailable) await store.save({ ...state, keychainUnavailable: true });
    return {};
  }
}

// A 401 on a token that looked fresh: stop for the session, and let a background refresh find out why.
async function fetchAnswer(context, store, token, args) {
  try {
    return parseAnswer(await askHint(context, token, args));
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) return null;
    context.spawnRefresher({ env: context.env, force: true });
    await store.save({ ...(await store.load()), halted: true });
    return null;
  }
}

function hintArgs(identity, event, lines) {
  const args = { repo: identity.repo, path: identity.path, event };
  if (lines) args.lines = lines;
  if (identity.commit) args.commit = identity.commit;
  return args;
}

// The steps both before-tool hooks share: who, where, signed in, then the server's answer.
async function hintFor(input, deps, plan) {
  const context = defaults(deps);
  const store = sessionStore(context.env, input?.session_id);
  if (!context.server || !store || !context.keychain) return null;
  const state = await store.load();
  if (state.halted || state.keychainUnavailable) return null;
  const identity = await repoIdentity(input?.tool_input?.file_path, context.home ? { home: context.home } : {});
  if (!identity || plan.skip(state, identity)) return null;
  const unknown = unknownRepos(context.env);
  if (await unknown?.has(identity.repo)) return null;
  const auth = await readToken(context, store, state);
  if (auth.signedOut) return signInNotice(store, state);
  if (auth.expired) {
    await onExpired(context, store, state);
    return null;
  }
  if (!auth.token) return null;
  await store.save(plan.markAsked(state, identity));
  const args = hintArgs(identity, plan.event, await plan.lines(identity));
  const answer = await fetchAnswer(context, store, auth.token, args);
  if (!answer) return null;
  if (!answer.known) {
    await unknown?.add(identity.repo);
    return null;
  }
  return report(store, plan, identity, answer);
}

async function report(store, plan, identity, answer) {
  const state = await store.load();
  const fresh = answer.flows.filter((f) => !plan.seen(state, f, identity)).slice(0, MAX_FLOWS);
  const shown = fresh.slice(0, withinBudget(fresh.map((f) => f.line)).length);
  await store.save(plan.markShown({ ...state, hintAnswered: true }, shown, identity));
  if (shown.length === 0) return null;
  return contextOutput(shown.map((f) => f.line));
}

const fileKey = (identity) => `${identity.repo}:${identity.path}`;
const pairKey = (flow, identity) => `${flow.flowId}\u0000${fileKey(identity)}`;

// Before Read: once per file per session, and each flow once per session.
export async function readHook(input, deps = {}) {
  const lines = readLines(input?.tool_input);
  return hintFor(input, deps, {
    event: "read",
    skip: (state, identity) => state.readFiles.includes(fileKey(identity)),
    markAsked: (state, identity) => ({ ...state, readFiles: [fileKey(identity)] }),
    lines: () => lines,
    seen: (state, flow) => state.mentioned.includes(flow.flowId),
    markShown: (state, flows) => ({ ...state, mentioned: flows.map((f) => f.flowId) }),
  });
}

// Before an edit: every edit asks, and each flow is named once per file per session.
export async function editHook(input, deps = {}) {
  const toolName = input?.tool_name;
  return hintFor(input, deps, {
    event: "edit",
    skip: () => false,
    markAsked: (state) => state,
    lines: (identity) => editLines(toolName, input?.tool_input, identity.realFile),
    seen: (state, flow, identity) => state.editMentioned.includes(pairKey(flow, identity)),
    markShown: (state, flows, identity) => ({ ...state, mentioned: flows.map((f) => f.flowId), editMentioned: flows.map((f) => pairKey(f, identity)) }),
  });
}

// End of task: one nudge per session, only where Flowmaps answered, the session touched code, and it added nothing.
export async function stopHook(input, deps = {}) {
  const context = defaults(deps);
  await pruneSessions(context.env).catch(() => {});
  if (input?.stop_hook_active === true) return null;
  const store = sessionStore(context.env, input?.session_id);
  if (!store) return null;
  const state = await store.load();
  if (state.nudged || !state.hintAnswered) return null;
  const work = await sessionWork(input?.transcript_path);
  if (!work.touchedCode || work.addedAgentStep) return null;
  await store.save({ ...state, nudged: true });
  return { decision: "block", reason: STOP_NUDGE };
}

const HOOKS = { read: [readHook, HOOK_BUDGET_MS], edit: [editHook, HOOK_BUDGET_MS], stop: [stopHook, STOP_BUDGET_MS] };

function timeout(ms) {
  return new Promise((resolve) => setTimeout(() => resolve(null), ms).unref());
}

// One wall-clock budget per hook; past it the answer is silence and any git or keychain child is killed.
// Any failure is silence too: a hook must never get in the agent's way.
export async function runHook(event, input, deps = {}) {
  const entry = Object.hasOwn(HOOKS, event) ? HOOKS[event] : null;
  if (!entry) return null;
  const [hook, defaultBudget] = entry;
  const budgetMs = deps.budgetMs ?? defaultBudget;
  const work = hook(input, { ...deps, budgetMs }).catch(() => null);
  const result = await Promise.race([work, timeout(budgetMs)]);
  killChildren();
  return result ?? null;
}
