// Claude Code hooks. Each returns the hook's JSON output, or null for no output. None ever blocks a tool or a stop:
// no permissionDecision or block decision is set, so Claude Code's own rules decide as usual.
// Only the server's own hint lines reach the agent, after a shape check, plus agent steps in a fixed shape under a data
// header and the plugin's own fixed lines (the planning line, the ask after a push, the Read and write line).
import {
  AGENT_STEPS_HEADER, HINT_TIMEOUT_MS, HOOK_BUDGET_MS, MAX_ASKS_PER_AGENT, MAX_ASKS_PER_TREE, PLANNING_LINE,
  PUSH_BUDGET_MS, RIDER_LINE, SESSION_BUDGET_MS, SESSION_LOOKBACK_MS, SIGN_IN_MESSAGE, SERVER,
} from "./config.mjs";
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { askLine, parsePush } from "./ask.mjs";
import { KeychainUnavailable, keychainFor } from "./keychain.mjs";
import { editLines, readLines } from "./lines.mjs";
import { callTool, UnauthorizedError } from "./mcp.mjs";
import { tokenState } from "./oauth.mjs";
import { inPlanMode, isPlanningAgent, planFileOf } from "./planning.mjs";
import { killChildren } from "./proc.mjs";
import { pushChanges, rangesFrom, remoteRefs } from "./push.mjs";
import { spawnRefresher } from "./refresh.mjs";
import { repoIdentity, repoOfDirectory } from "./repo.mjs";
import { pushCommand, shellReads } from "./shell.mjs";
import { LockTimeout, lastSessions, mappedCommitOf, pruneSessions, refSnapshots, sessionStores, unknownRepos, withMappedCommit } from "./state.mjs";
import { agentStepLine, hintLine, isId, MAX_OUTPUT } from "./text.mjs";

// The server sends at most 3 flows and 2 agent steps; these only bound what a misbehaving answer could add.
const MAX_FLOWS = 3;
const MAX_AGENT_STEPS = 2;
const COMMIT = /^[0-9a-f]{7,64}$/;
// A refresh asked for this long ago that still left the token expired has failed: stop for the session.
const REFRESH_GRACE_MS = 30_000;
// Access tokens last 10 minutes, so most sessions start with an expired one: a hook that starts the background refresh
// waits for its token while enough of the budget is left for the hint itself.
const TOKEN_POLL_MS = 100;
const HINT_ROOM_MS = 700;

// What a hint shows is recorded when the state's lock can be had; when it can't, the hint still goes out and may come
// again. A store whose lock wasn't had isn't waited on again in the same hook, so the hint keeps its budget. Only the
// asks after a push, which have ceilings, fail closed (they use update, never record).
const lockedFiles = new Set();

async function record(store, state) {
  if (lockedFiles.has(store.file)) return null;
  try {
    return await store.save(state);
  } catch (error) {
    if (!(error instanceof LockTimeout)) throw error;
    lockedFiles.add(store.file);
    return null;
  }
}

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

const homeOption = (deps) => (deps.home ? { home: deps.home } : {});

// Abort the whole exchange at the hint's limit or the hook's deadline, whichever is first.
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

function parseBody(text) {
  if (typeof text !== "string") return null;
  try {
    const body = JSON.parse(text);
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

function parseAnswer(text) {
  const body = parseBody(text);
  if (!body) return null;
  if (body.known === false) return { known: false, flows: [], agentSteps: [] };
  if (!Array.isArray(body.flows)) return null;
  const flows = body.flows
    .filter((f) => isId(f?.flowId))
    .map((f) => ({ flowId: f.flowId, line: hintLine(f.line) }))
    .filter((f) => f.line !== null);
  return { known: true, flows, agentSteps: agentStepsOf(body.agentSteps) };
}

// An older server leaves agentSteps out: then there are none.
function agentStepsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_AGENT_STEPS).map(agentStepLine).filter(Boolean);
}

// Signed out: tell the person once per session tree, and only in a repo Flowmaps could map.
async function signInNotice(store, state) {
  if (state.signInShown) return null;
  await record(store, { signInShown: true });
  return { systemMessage: SIGN_IN_MESSAGE };
}

// An expired token: start one background refresh; if a refresh asked for earlier still hasn't brought a fresh token
// after a while, stop. Tokens expire every 10 minutes, so a refresh followed by a fresh token is a new expiry.
async function onExpired(context, store, state) {
  const asked = state.refreshRequestedAt;
  const pending = asked > state.tokenSeenAt;
  if (pending && Date.now() - asked > REFRESH_GRACE_MS) return record(store, { halted: true });
  if (pending) return null;
  context.spawnRefresher({ env: context.env });
  return record(store, { refreshRequestedAt: Date.now() });
}

async function readToken(context, store) {
  try {
    return await tokenState({ server: context.server, keychain: context.keychain });
  } catch (error) {
    if (error instanceof KeychainUnavailable) await record(store, { keychainUnavailable: true });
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

// { token } when there is one to use, { signedOut: true }, or {} for silence.
async function tokenFor(context, store, state) {
  const auth = await readToken(context, store);
  if (auth.signedOut) return { signedOut: true };
  if (auth.token) return { token: auth.token };
  if (!auth.expired) return {};
  await onExpired(context, store, state);
  const token = await refreshedToken(context);
  return token ? { token } : {};
}

// A 401 on a token that looked fresh: stop for the session tree, and let a background refresh find out why.
async function fetchAnswer(context, store, token, args, parse = parseAnswer) {
  try {
    return parse(await askHint(context, token, args));
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) return null;
    context.spawnRefresher({ env: context.env, force: true });
    await record(store, { halted: true });
    return null;
  }
}

function hintArgs(identity, event, lines) {
  const args = { repo: identity.repo, path: identity.path, event };
  if (lines) args.lines = lines;
  if (identity.commit) args.commit = identity.commit;
  return args;
}

// The steps both before-tool hooks share: who, where, signed in, then the server's answer. What a hint found the repo
// to be (known or not) is the session tree's; what was shown is the agent's.
async function hintFor(input, deps, plan) {
  const context = defaults(deps);
  const stores = sessionStores(context.env, input);
  if (!context.server || !stores || !context.keychain) return null;
  const tree = await stores.tree.load();
  if (tree.halted || tree.keychainUnavailable) return null;
  const identity = await repoIdentity(input?.tool_input?.file_path, homeOption(context));
  if (!identity || plan.skip(await stores.agent.load(), identity)) return null;
  const unknown = unknownRepos(context.env);
  if (await unknown?.has(identity.repo)) return null;
  const auth = await tokenFor(context, stores.tree, tree);
  if (auth.signedOut) return signInNotice(stores.tree, tree);
  if (!auth.token) return null;
  await record(stores.tree, { tokenSeenAt: Date.now() });
  await record(stores.agent, plan.markAsked(identity));
  const answer = await fetchAnswer(context, stores.tree, auth.token, hintArgs(identity, plan.event, await plan.lines(identity)));
  if (!answer) return null;
  if (!answer.known) {
    await unknown?.add(identity.repo);
    return null;
  }
  await record(stores.tree, { knownRepos: [identity.repo] });
  return report(stores.agent, plan, identity, answer, MAX_OUTPUT - (deps.reserve ?? 0));
}

const lengthOf = (lines) => lines.reduce((n, line) => n + line.length + 1, 0);

// Flow lines first, then agent steps with text under the data header, then those without, while they fit the budget.
function fitLines(flows, steps, budget) {
  const lines = [];
  const shown = { flows: [], steps: [] };
  const add = (more) => {
    if (lengthOf(lines) + lengthOf(more) > budget) return false;
    lines.push(...more);
    return true;
  };
  for (const flow of flows) {
    if (!add([flow.line])) break;
    shown.flows.push(flow);
  }
  const withText = steps.filter((s) => s.withText);
  for (const [i, step] of withText.entries()) {
    if (!add(i === 0 ? [AGENT_STEPS_HEADER, step.line] : [step.line])) break;
    shown.steps.push(step);
  }
  for (const step of steps.filter((s) => !s.withText)) {
    if (!add([step.line])) break;
    shown.steps.push(step);
  }
  return { lines, shown };
}

// Each flow and each agent step once per agent; agent steps show even when their flow was named before.
// budget: what's left of the 1,000 characters once the planning line, when it may come, has its room.
async function report(store, plan, identity, answer, budget) {
  const state = await store.load();
  const flows = answer.flows.filter((f) => !plan.seen(state, f, identity)).slice(0, MAX_FLOWS);
  const steps = answer.agentSteps.filter((s) => !state.shownAgentSteps.includes(s.id));
  const { lines, shown } = fitLines(flows, steps, budget);
  await record(store, { ...plan.markShown(shown.flows, identity), shownAgentSteps: shown.steps.map((s) => s.id) });
  return lines.length ? contextOutput(lines) : null;
}

const fileKey = (identity) => `${identity.repo}:${identity.path}`;
const pairKey = (flow, identity) => `${flow.flowId}\u0000${fileKey(identity)}`;

// Before Read: once per file per agent, and each flow once per agent.
export async function readHook(input, deps = {}, shellLines = undefined) {
  const lines = shellLines ?? readLines(input?.tool_input);
  return hintFor(input, deps, {
    event: "read",
    skip: (state, identity) => state.readFiles.includes(fileKey(identity)),
    markAsked: (identity) => ({ readFiles: [fileKey(identity)] }),
    lines: () => lines,
    seen: (state, flow) => state.mentioned.includes(flow.flowId),
    markShown: (flows) => ({ mentioned: flows.map((f) => f.flowId) }),
  });
}

// Before an edit: every edit asks, and each flow is named once per file per agent.
export async function editHook(input, deps = {}) {
  const toolName = input?.tool_name;
  return hintFor(input, deps, {
    event: "edit",
    skip: () => false,
    markAsked: () => ({}),
    lines: (identity) => editLines(toolName, input?.tool_input, identity.realFile),
    seen: (state, flow, identity) => state.editMentioned.includes(pairKey(flow, identity)),
    markShown: (flows, identity) => ({ mentioned: flows.map((f) => f.flowId), editMentioned: flows.map((f) => pairKey(f, identity)) }),
  });
}

// Before a Bash command: a plain read of files (cat, head, tail, nl, sed -n A,Bp) asks as a Read would, about the first
// regular file it names that the agent hasn't read yet. Anything else is silence. Before a git push, where the
// remote-tracking refs are is kept, so the hook after it can tell whether the push moved one.
export async function bashHook(input, deps = {}) {
  await snapshotRefs(input, deps).catch(() => {});
  const stores = sessionStores(deps.env ?? process.env, input);
  const state = stores ? await stores.agent.load() : null;
  for (const read of shellReads(input?.tool_input?.command, input?.cwd)) {
    if (!(await isRegularFile(read.file))) continue;
    const identity = await repoIdentity(read.file, homeOption(deps));
    if (!identity || state?.readFiles.includes(fileKey(identity))) continue;
    return readHook({ ...input, tool_name: "Read", tool_input: { file_path: read.file } }, deps, read.lines);
  }
  return null;
}

async function snapshotRefs(input, deps) {
  const command = input?.tool_input?.command;
  const push = pushCommand(command, input?.cwd, deps.home ? { homeDir: deps.home } : {});
  const snapshots = push?.kind === "push" ? refSnapshots(deps.env ?? process.env, input) : null;
  if (!snapshots) return;
  const repo = await repoOfDirectory(push.dir, homeOption(deps));
  const refs = repo ? await remoteRefs(repo.root) : null;
  if (refs) await snapshots.set(input.cwd, command, repo.root, refs);
}

async function isRegularFile(file) {
  const info = await stat(file).catch(() => null);
  return info?.isFile() === true;
}

// The planning line, once per agent, where a hint this session found the repo known: the working directory's repo, or
// the plan file's. Nothing about the prompt or the plan is sent anywhere; this reads only the plugin's own state.
async function planningLine(input, deps, planFile = undefined) {
  const stores = sessionStores(deps.env ?? process.env, input);
  if (!stores || (await stores.agent.load()).planningHinted) return null;
  const known = (await stores.tree.load()).knownRepos;
  if (!known.length || !(await planningRepoKnown(input, deps, known, planFile))) return null;
  await record(stores.agent, { planningHinted: true });
  return PLANNING_LINE;
}

async function planningRepoKnown(input, deps, known, planFile) {
  const here = await repoOfDirectory(input?.cwd, homeOption(deps));
  if (here && known.includes(here.repo)) return true;
  if (!planFile) return false;
  const file = await repoIdentity(planFile, homeOption(deps));
  return Boolean(file && known.includes(file.repo));
}

// Plan mode seen on any hook of the tree, kept for the tree: SubagentStart carries no permission_mode.
async function notePlanMode(input, deps) {
  const tree = inPlanMode(input) ? sessionStores(deps.env ?? process.env, input)?.tree : null;
  if (tree && !(await tree.load()).planModeSeen) await record(tree, { planModeSeen: true });
}

async function planningHinted(input, deps) {
  const stores = sessionStores(deps.env ?? process.env, input);
  return !stores || (await stores.agent.load()).planningHinted;
}

// A before-tool hook with the planning line on either of its signals: plan mode, or a write of a plan file. The line
// comes first, and the hint's lines get what's left of the 1,000 characters.
function planning(hook) {
  return async (input, deps = {}) => {
    const planFile = planFileOf(input);
    const signal = inPlanMode(input) || planFile !== undefined;
    await notePlanMode(input, deps).catch(() => {});
    const reserve = signal && !(await planningHinted(input, deps)) ? PLANNING_LINE.length + 1 : 0;
    const output = await hook(input, { ...deps, reserve });
    if (output?.systemMessage || reserve === 0) return output;
    const line = await planningLine(input, deps, planFile);
    if (!line) return output;
    const rest = output?.hookSpecificOutput?.additionalContext;
    return contextOutput(rest ? [line, rest] : [line]);
  };
}

// When a prompt is sent in plan mode. The prompt itself is never read.
export async function promptHook(input, deps = {}) {
  if (!inPlanMode(input)) return null;
  await notePlanMode(input, deps).catch(() => {});
  const line = await planningLine(input, deps);
  return line ? contextOutput([line], "UserPromptSubmit") : null;
}

// When a Plan subagent starts, or an Explore subagent in a session seen in plan mode (Explore is also the everyday
// search agent): the line goes in as its starting context.
export async function subagentHook(input, deps = {}) {
  if (!isPlanningAgent(input)) return null;
  if (input.agent_type === "Explore" && !(await planModeSeen(input, deps))) return null;
  const line = await planningLine(input, deps);
  return line ? contextOutput([line], "SubagentStart") : null;
}

async function planModeSeen(input, deps) {
  const tree = sessionStores(deps.env ?? process.env, input)?.tree;
  return tree ? (await tree.load()).planModeSeen : false;
}

// After a Bash command succeeds that reads as `git push` or `gh pr create`: name the flows whose cited lines the push
// changes, and ask for agent steps. Only in the working directory's repo; at most 3 asks an agent, 20 a session tree.
// A git push counts only when it moved a remote-tracking ref, by the snapshot the hook before it kept.
export async function pushHook(input, deps = {}) {
  if (input?.tool_response?.interrupted === true) return null;
  // The hint calls get the push hook's whole budget: the server may ask GitHub who reads the repo.
  const context = defaults({ hintTimeoutMs: PUSH_BUDGET_MS, ...deps });
  const command = input?.tool_input?.command;
  const push = pushCommand(command, input?.cwd, context.home ? { homeDir: context.home } : {});
  const stores = push ? sessionStores(context.env, input) : null;
  if (!stores || !context.server || !context.keychain) return null;
  const [tree, agent] = await Promise.all([stores.tree.load(), stores.agent.load()]);
  if (tree.halted || tree.keychainUnavailable || !mayAsk(tree, agent)) return null;
  const repo = await pushedRepo(input.cwd, push.dir, context);
  const unknown = unknownRepos(context.env);
  if (!repo || (await unknown?.has(repo.repo))) return null;
  const refWasAt = push.kind === "push" ? await refSnapshots(context.env, input)?.take(input.cwd, command, repo.root) : null;
  const options = { kind: push.kind, refWasAt };
  const [changes, auth] = await Promise.all([pushChanges(repo.root, mappedCommitOf(tree, repo.repo), options), tokenFor(context, stores.tree, tree)]);
  if (!changes || !auth.token) return null;
  const answer = await pushAnswer(context, stores, auth.token, repo, changes);
  if (!answer) return null;
  if (!answer.known) {
    await unknown?.add(repo.repo);
    return null;
  }
  const line = await askFor(stores, agent, answer, changes.head, push.kind);
  return line ? contextOutput([line], "PostToolUse") : null;
}

// The push answer for lines counted from the mapped commit; when the server says some flow was mapped at another
// commit, asked again with lines counted from where the pushed work starts.
async function pushAnswer(context, stores, token, repo, changes) {
  const ask = (from, files) => fetchAnswer(context, stores.tree, token, { repo: repo.repo, event: "push", head: changes.head, from, files }, parsePush);
  const answer = await ask(changes.from, changes.files);
  if (!answer?.known || !answer.differs || changes.from === changes.base) return answer;
  const files = await rangesFrom(repo.root, changes.base, changes.head, changes.paths);
  return files?.length ? ask(changes.base, files) : null;
}

function mayAsk(tree, agent) {
  return agent.asks.length < MAX_ASKS_PER_AGENT && tree.treeAsks.length < MAX_ASKS_PER_TREE;
}

// The working directory's repo, or the checkout a cd or git -C moved the push to when it is that same GitHub repo
// (agents often push from a worktree while the session stays in the main checkout).
async function pushedRepo(cwd, dir, context) {
  const here = await repoOfDirectory(cwd, homeOption(context));
  if (!here || dir === cwd) return here;
  const there = await repoOfDirectory(dir, homeOption(context));
  return there?.repo === here.repo ? there : null;
}

// None for a push whose flows were all named in this agent's earlier asks, except once after a gh pr create for flows
// an earlier ask named with no open pull request, so the agent learns it may now cite the pull request's head. Where
// nothing can write, the Read and write line instead, once an agent. Both count toward the ceilings, each claimed under
// its state's lock; a claim that can't be had in time means no ask.
async function askFor(stores, agent, answer, head, kind) {
  const prOpen = answer.prHead || kind === "pr";
  const askedBefore = (f) => agent.askedFlows.includes(f.flowId) && !(kind === "pr" && agent.askedWithoutPr.includes(f.flowId) && !agent.askedAfterPr.includes(f.flowId));
  if (answer.flows.every(askedBefore)) return null;
  const id = randomBytes(8).toString("hex");
  if (!answer.canWrite) return riderFor(stores, agent, id);
  const line = askLine(answer, head, prOpen);
  if (!line || !(await claimTreeAsk(stores, id))) return null;
  const flows = answer.flows.map((f) => f.flowId);
  const mark = { asks: [id], askedFlows: flows, askedWithoutPr: prOpen ? [] : flows, askedAfterPr: kind === "pr" ? flows : [] };
  const claimed = await stores.agent.update((state) => (state.asks.length < MAX_ASKS_PER_AGENT ? mark : null));
  return claimed ? line : null;
}

async function riderFor(stores, agent, id) {
  if (agent.riderShown || !(await claimTreeAsk(stores, id))) return null;
  await stores.agent.save({ riderShown: true });
  return RIDER_LINE;
}

const claimTreeAsk = (stores, id) => stores.tree.update((state) => (state.treeAsks.length < MAX_ASKS_PER_TREE ? { treeAsks: [id] } : null));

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
  const identity = await repoOfDirectory(input?.cwd, homeOption(context));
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
  await rememberRepo(context, input, identity.repo, answer.mappedCommit);
  return answer.line ? contextOutput([answer.line], "SessionStart") : null;
}

// The repo is known for the whole session tree, with the commit its flows were mapped at for a later push's diff.
async function rememberRepo(context, input, repo, mappedCommit) {
  const tree = sessionStores(context.env, input)?.tree;
  if (!tree) return;
  const known = { knownRepos: [repo] };
  await record(tree, mappedCommit ? withMappedCommit(known, repo, mappedCommit) : known);
}

function parseSession(text) {
  const body = parseBody(text);
  if (!body) return null;
  if (body.known === false) return { known: false };
  const mappedCommit = typeof body.mappedCommit === "string" && COMMIT.test(body.mappedCommit) ? body.mappedCommit : undefined;
  if (body.summary === undefined) return { known: true, line: null, mappedCommit };
  const line = hintLine(body.summary);
  return line ? { known: true, line, mappedCommit } : null;
}

const HOOKS = {
  read: [planning(readHook), HOOK_BUDGET_MS],
  edit: [planning(editHook), HOOK_BUDGET_MS],
  bash: [planning(bashHook), HOOK_BUDGET_MS],
  push: [pushHook, PUSH_BUDGET_MS],
  prompt: [promptHook, HOOK_BUDGET_MS],
  subagent: [subagentHook, HOOK_BUDGET_MS],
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
