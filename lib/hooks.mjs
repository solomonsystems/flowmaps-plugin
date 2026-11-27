// Claude Code hooks. Each returns the hook's JSON output, or null for no output. None ever blocks a tool:
// no permissionDecision is set, so Claude Code's own permission rules decide as usual.
import { HINT_TIMEOUT_MS, SIGN_IN_MESSAGE, STOP_NUDGE, selectServer } from "./config.mjs";
import { keychainFor } from "./keychain.mjs";
import { editLines, readLines } from "./lines.mjs";
import { callTool, UnauthorizedError } from "./mcp.mjs";
import { accessToken, afterUnauthorized } from "./oauth.mjs";
import { repoIdentity } from "./repo.mjs";
import { pruneSessions, sessionStore } from "./state.mjs";
import { cleanLine, isHexCommit } from "./text.mjs";
import { sessionWork } from "./transcript.mjs";

// The server sends at most 3; this only bounds what a misbehaving answer could add.
const MAX_FLOWS = 3;
const MAX_ID = 100;

function contextOutput(lines) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: lines.join("\n") } };
}

function defaults(deps) {
  const env = deps.env ?? process.env;
  return {
    env,
    keychain: deps.keychain === undefined ? keychainFor(env) : deps.keychain,
    fetchImpl: deps.fetchImpl ?? fetch,
    timeoutMs: deps.timeoutMs ?? HINT_TIMEOUT_MS,
    now: deps.now ?? Date.now(),
  };
}

// Abort the whole exchange (initialize and the call) once the time is up.
async function askHint({ server, token, args, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await callTool({ url: server.mcpUrl, token, name: "hint", args, signal: controller.signal, fetchImpl });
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
  if (!body || typeof body !== "object" || !Array.isArray(body.flows)) return null;
  const flows = body.flows
    .filter((f) => typeof f?.flowId === "string" && f.flowId !== "" && f.flowId.length <= MAX_ID)
    .map((f) => ({ flowId: f.flowId, line: cleanLine(f.line) }))
    .filter((f) => f.line !== "");
  return { flows, stale: body.stale === true, differs: typeof body.differs === "boolean" ? body.differs : undefined, mappedCommit: body.mappedCommit };
}

// Line numbers come from the mapped commit; say so when the developer's copy may not match it.
function differsLine(answer, path) {
  const mismatch = answer.differs === true || (answer.differs === undefined && answer.stale);
  if (!mismatch || !isHexCommit(answer.mappedCommit)) return null;
  const commit = answer.mappedCommit.slice(0, 12);
  return cleanLine(`Flowmaps: these flows were mapped at ${commit}; check \`git diff ${commit} -- ${path}\` before trusting their line numbers.`);
}

// Signed out: tell the person once per session, and only in a repo Flowmaps could map.
async function signInNotice(store, state) {
  if (state.signInShown) return null;
  await store.save({ ...state, signInShown: true });
  return { systemMessage: SIGN_IN_MESSAGE };
}

async function tokenFor(context, server) {
  return accessToken({ server, keychain: context.keychain, fetchImpl: context.fetchImpl, now: context.now });
}

async function fetchAnswer(context, server, token, args) {
  try {
    return parseAnswer(await askHint({ server, token, args, fetchImpl: context.fetchImpl, timeoutMs: context.timeoutMs }));
  } catch (error) {
    if (error instanceof UnauthorizedError) await afterUnauthorized({ server, keychain: context.keychain, fetchImpl: context.fetchImpl, now: context.now });
    return null;
  }
}

// The steps both before-tool hooks share: who, where, signed in, then the server's answer.
async function hintFor(input, deps, plan) {
  const context = defaults(deps);
  const server = selectServer(context.env);
  const store = sessionStore(context.env, input?.session_id);
  if (!server || !store || !context.keychain) return null;
  const identity = await repoIdentity(input?.tool_input?.file_path);
  if (!identity) return null;
  const state = await store.load();
  if (plan.skip(state, identity)) return null;
  await store.save(plan.markAsked(state, identity));
  const auth = await tokenFor(context, server);
  if (auth.signedOut) return signInNotice(store, state);
  if (!auth.token) return null;
  const lines = await plan.lines(identity);
  const args = { repo: identity.repo, path: identity.path, event: plan.event, ...(lines ? { lines } : {}), ...(identity.commit ? { commit: identity.commit } : {}) };
  const answer = await fetchAnswer(context, server, auth.token, args);
  if (!answer) return null;
  return report(store, plan, identity, answer);
}

async function report(store, plan, identity, answer) {
  const state = await store.load();
  const fresh = answer.flows.filter((f) => !plan.seen(state, f, identity)).slice(0, MAX_FLOWS);
  await store.save(plan.markShown({ ...state, hintAnswered: true }, fresh, identity));
  if (fresh.length === 0) return null;
  const lines = fresh.map((f) => f.line);
  const note = differsLine(answer, identity.path);
  if (note) lines.push(note);
  return contextOutput(lines);
}

const fileKey = (identity) => `${identity.repo}:${identity.path}`;
const pairKey = (flow, identity) => `${flow.flowId}\u0000${fileKey(identity)}`;

// Before Read: once per file per session, and each flow once per session.
const READ_PLAN = {
  event: "read",
  skip: (state, identity) => state.readFiles.includes(fileKey(identity)),
  markAsked: (state, identity) => ({ ...state, readFiles: [fileKey(identity)] }),
  lines: () => undefined,
  seen: (state, flow) => state.mentioned.includes(flow.flowId),
  markShown: (state, flows) => ({ ...state, mentioned: flows.map((f) => f.flowId) }),
};

export async function readHook(input, deps = {}) {
  const lines = readLines(input?.tool_input);
  return hintFor(input, deps, { ...READ_PLAN, lines: () => lines });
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
  await pruneSessions(context.env, context.now).catch(() => {});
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

const HOOKS = { read: readHook, edit: editHook, stop: stopHook };

// Any failure is silence: a hook must never get in the agent's way.
export async function runHook(event, input, deps = {}) {
  const hook = Object.hasOwn(HOOKS, event) ? HOOKS[event] : null;
  if (!hook) return null;
  try {
    return await hook(input, deps);
  } catch {
    return null;
  }
}
