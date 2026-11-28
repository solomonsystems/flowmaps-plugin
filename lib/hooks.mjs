// Claude Code hooks. Each returns the hook's JSON output, or null for no output. None ever blocks a tool or a stop:
// no permissionDecision or block decision is set, so Claude Code's own rules decide as usual.
// Only the server's own hint lines reach the agent, after hintLine's shape check, plus the plugin's one fixed nudge.
import { HINT_TIMEOUT_MS, HOOK_BUDGET_MS, NUDGE, NUDGE_MIN_CODE_FILES, SESSION_BUDGET_MS, SESSION_LOOKBACK_MS, SIGN_IN_MESSAGE, SERVER } from "./config.mjs";
import { KeychainUnavailable, keychainFor } from "./keychain.mjs";
import { editLines, readLines } from "./lines.mjs";
import { callTool, UnauthorizedError } from "./mcp.mjs";
import { tokenState } from "./oauth.mjs";
import { killChildren } from "./proc.mjs";
import { spawnRefresher } from "./refresh.mjs";
import { repoIdentity, repoOfDirectory } from "./repo.mjs";
import { shellReads } from "./shell.mjs";
import { stat } from "node:fs/promises";
import { lastSessions, pruneSessions, sessionStore, unknownRepos } from "./state.mjs";
import { hintLine, withinBudget } from "./text.mjs";
import { currentUse, sessionWork } from "./transcript.mjs";

// The server sends at most 3; this only bounds what a misbehaving answer could add.
const MAX_FLOWS = 3;
const MAX_ID = 100;
// A refresh asked for this long ago that still left the token expired has failed: stop for the session.
const REFRESH_GRACE_MS = 30_000;
// Access tokens last 10 minutes, so most sessions start with an expired one: a hook that starts the background refresh
// waits for its token while enough of the budget is left for the hint itself.
const TOKEN_POLL_MS = 100;
const HINT_ROOM_MS = 700;

function contextOutput(lines, hookEventName = "PreToolUse") {
  return { hookSpecificOutput: { hookEventName, additionalContext: lines.join("\n") } };
}

function defaults(deps) {
  const env = deps.env ?? process.env;
  const started = Date.now();
  return {
    env,
    server: deps.server ?? SERVER,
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
  const write = typeof body.canWrite === "boolean" ? { canWrite: body.canWrite } : {};
  const flows = body.flows
    .filter((f) => typeof f?.flowId === "string" && f.flowId !== "" && f.flowId.length <= MAX_ID)
    .map((f) => ({ flowId: f.flowId, line: hintLine(f.line) }))
    .filter((f) => f.line !== null);
  return { known: true, flows, ...write };
}

// What a hint said about writing, as session flags; nothing when it didn't say.
function writeFlags(answer) {
  return typeof answer.canWrite === "boolean" ? { writeSeen: true, canWrite: answer.canWrite } : {};
}

// Signed out: tell the person once per session, and only in a repo Flowmaps could map.
async function signInNotice(store, state) {
  if (state.signInShown) return null;
  await store.save({ ...state, signInShown: true });
  return { systemMessage: SIGN_IN_MESSAGE };
}

// An expired token: start one background refresh; if a refresh asked for earlier still hasn't brought a fresh token
// after a while, stop. Tokens expire every 10 minutes, so a refresh followed by a fresh token is a new expiry.
async function onExpired(context, store, state) {
  const asked = state.refreshRequestedAt;
  const pending = asked > state.tokenSeenAt;
  if (pending && Date.now() - asked > REFRESH_GRACE_MS) return store.save({ ...state, halted: true });
  if (pending) return null;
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

// The token the background refresher writes, read until too little of the hook's budget is left to use it.
async function refreshedToken(context) {
  while (context.deadline - Date.now() > HINT_ROOM_MS + TOKEN_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, TOKEN_POLL_MS));
    const auth = await tokenState({ server: context.server, keychain: context.keychain }).catch(() => ({}));
    if (auth.token) return auth.token;
    if (auth.signedOut) return null;
  }
  return null;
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
  let token = auth.token;
  if (auth.expired) {
    await onExpired(context, store, state);
    token = await refreshedToken(context);
  }
  if (!token) return null;
  await store.save({ ...plan.markAsked(state, identity), tokenSeenAt: Date.now() });
  const args = hintArgs(identity, plan.event, await plan.lines(identity));
  const answer = await fetchAnswer(context, store, token, args);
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
  await store.save(plan.markShown({ ...state, hintAnswered: true, ...writeFlags(answer) }, shown, identity));
  if (shown.length === 0) return null;
  return contextOutput(shown.map((f) => f.line));
}

const fileKey = (identity) => `${identity.repo}:${identity.path}`;
const pairKey = (flow, identity) => `${flow.flowId}\u0000${fileKey(identity)}`;

// Before Read: once per file per session, and each flow once per session.
export async function readHook(input, deps = {}, shellLines = undefined) {
  const lines = shellLines ?? readLines(input?.tool_input);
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

// Before a Bash command: a plain read of files (cat, head, tail, nl, sed -n A,Bp) asks as a Read would, about the first
// regular file it names that the session hasn't read yet. Anything else is silence.
export async function bashHook(input, deps = {}) {
  const store = sessionStore(deps.env ?? process.env, input?.session_id);
  const state = store ? await store.load() : null;
  for (const read of shellReads(input?.tool_input?.command, input?.cwd)) {
    if (!(await isRegularFile(read.file))) continue;
    const identity = await repoIdentity(read.file, deps.home ? { home: deps.home } : {});
    if (!identity || state?.readFiles.includes(fileKey(identity))) continue;
    return readHook({ session_id: input.session_id, tool_input: { file_path: read.file } }, deps, read.lines);
  }
  return null;
}

async function isRegularFile(file) {
  const info = await stat(file).catch(() => null);
  return info?.isFile() === true;
}

// At a session's start: one line on what changed in the repo since the last session there (else the last week), from
// Flowmaps' own words. Silent when nothing changed, when signed out, or when Flowmaps doesn't answer in time.
// Old sessions' state is pruned meanwhile.
export async function sessionHook(input, deps = {}) {
  const pruning = pruneSessions(deps.env ?? process.env).catch(() => {});
  try {
    return await changedLine(input, deps);
  } finally {
    await pruning;
  }
}

async function changedLine(input, deps) {
  const context = defaults(deps);
  const started = Date.now();
  if (!context.server || !context.keychain) return null;
  const identity = await repoOfDirectory(input?.cwd, context.home ? { home: context.home } : {});
  if (!identity) return null;
  const unknown = unknownRepos(context.env);
  const last = lastSessions(context.env);
  if (!last || (await unknown?.has(identity.repo))) return null;
  const auth = await tokenState({ server: context.server, keychain: context.keychain }).catch(() => ({}));
  if (auth.expired) context.spawnRefresher({ env: context.env });
  const token = auth.token ?? (auth.expired ? await refreshedToken(context) : null);
  if (!token) return null;
  const since = new Date((await last.get(identity.repo)) ?? started - SESSION_LOOKBACK_MS).toISOString();
  const answer = parseSession(await askHint(context, token, { repo: identity.repo, event: "session", since }).catch(() => null));
  if (!answer) return null;
  if (!answer.known) {
    await unknown?.add(identity.repo);
    return null;
  }
  await last.set(identity.repo, started);
  await sessionStore(context.env, input?.session_id)?.save(writeFlags(answer));
  return answer.line ? contextOutput([answer.line], "SessionStart") : null;
}

function parseSession(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  if (body.known === false) return { known: false };
  const write = typeof body.canWrite === "boolean" ? { canWrite: body.canWrite } : {};
  if (body.summary === undefined) return { known: true, line: null, ...write };
  const line = hintLine(body.summary);
  return line ? { known: true, line, ...write } : null;
}

// One nudge per session to add agent steps, riding on the before-tool hook that takes the session to a few code files.
// It is never a blocked stop: Claude Code shows those as a problem, and each costs the agent a whole extra turn.
async function withNudge(input, deps, output) {
  if (output?.systemMessage) return output;
  const store = sessionStore(deps.env ?? process.env, input?.session_id);
  if (!store) return output;
  const state = await store.load();
  if (!nudgeAllowed(state)) return output;
  const work = await sessionWork(input?.transcript_path, currentUse(input));
  if (work.codeFiles < NUDGE_MIN_CODE_FILES || work.addedAgentStep) return output;
  await store.save({ ...state, nudged: true });
  const lines = output?.hookSpecificOutput?.additionalContext ? [output.hookSpecificOutput.additionalContext] : [];
  return contextOutput([...lines, NUDGE]);
}

// Only where Flowmaps answered this session, and not where it said none of the person's agents can add agent steps.
function nudgeAllowed(state) {
  if (state.nudged || !state.hintAnswered) return false;
  return !(state.writeSeen && !state.canWrite);
}

function nudging(hook) {
  return async (input, deps = {}) => withNudge(input, deps, await hook(input, deps));
}

const HOOKS = {
  read: [nudging(readHook), HOOK_BUDGET_MS],
  edit: [nudging(editHook), HOOK_BUDGET_MS],
  bash: [nudging(bashHook), HOOK_BUDGET_MS],
  session: [sessionHook, SESSION_BUDGET_MS],
};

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
