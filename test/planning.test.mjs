import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { PLANNING_LINE } from "../lib/config.mjs";
import { runHook } from "../lib/hooks.mjs";
import { fakeServer, hookDeps, makeRepo, readInput, SENTINEL } from "./helpers.mjs";

const LINE = 'Flowmaps: "SubmitOrder" s3 cites these lines. Call get_step with flow_id f1 for detail.';

async function setup(t, known = true) {
  const hint = () => (known ? { flows: [{ flowId: "f1", line: LINE }], known: true } : { flows: [], known: false });
  const fake = await fakeServer(t, { hint });
  const repo = makeRepo(t, { files: { "src/orders.ts": "a\nb\n", "src/cancel.ts": "c\n" } });
  mkdirSync(path.join(repo.dir, "docs/features"), { recursive: true });
  return { fake, repo, deps: hookDeps(t, fake), file: (name) => path.join(repo.dir, name) };
}

const contextOf = (output) => output?.hookSpecificOutput?.additionalContext ?? "";
const planMode = (input, cwd) => ({ ...input, cwd, permission_mode: "plan" });
const subagentStart = (cwd, agentType, agentId) => ({ session_id: "session-1", hook_event_name: "SubagentStart", cwd, agent_id: agentId, agent_type: agentType });
const prompt = (cwd, text) => ({ session_id: "session-1", hook_event_name: "UserPromptSubmit", cwd, permission_mode: "plan", prompt: text });

test("plan mode: the planning line first, then the hint, once per agent", async (t) => {
  const { repo, deps, file } = await setup(t);
  const first = await runHook("read", planMode(readInput(file("src/orders.ts")), repo.dir), deps);
  assert.deepEqual(contextOf(first).split("\n"), [PLANNING_LINE, LINE]);
  assert.equal(await runHook("read", planMode(readInput(file("src/cancel.ts")), repo.dir), deps), null);
  assert.equal(await runHook("prompt", prompt(repo.dir, "plan it"), deps), null);
});

test("a Plan subagent gets the line as its starting context, once; an Explore one only in a session seen in plan mode", async (t) => {
  const { repo, deps, file } = await setup(t);
  await runHook("read", readInput(file("src/orders.ts")), deps);
  const plan = await runHook("subagent", subagentStart(repo.dir, "Plan", "a1"), deps);
  assert.deepEqual(plan, { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: PLANNING_LINE } });
  assert.equal(await runHook("subagent", subagentStart(repo.dir, "Plan", "a1"), deps), null);
  // Explore is also the everyday search agent: nothing until some hook of the session shows plan mode.
  assert.equal(await runHook("subagent", subagentStart(repo.dir, "Explore", "a2"), deps), null);
  assert.equal(await runHook("subagent", subagentStart(repo.dir, "general-purpose", "a3"), deps), null);
  // The main agent hasn't planned yet: its first plan-mode prompt still gets the line, and marks the session.
  assert.equal(contextOf(await runHook("prompt", prompt(repo.dir, "x"), deps)), PLANNING_LINE);
  assert.equal(contextOf(await runHook("subagent", subagentStart(repo.dir, "Explore", "a4"), deps)), PLANNING_LINE);
});

test("plan mode seen on a tool hook counts too, for every later Explore subagent of the tree", async (t) => {
  const { repo, deps, file } = await setup(t);
  await runHook("read", planMode(readInput(file("src/orders.ts")), repo.dir), deps);
  assert.equal(contextOf(await runHook("subagent", subagentStart(repo.dir, "Explore", "e1"), deps)), PLANNING_LINE);
  assert.equal(contextOf(await runHook("subagent", subagentStart(repo.dir, "Explore", "e2"), deps)), PLANNING_LINE);
  const other = await setup(t);
  await runHook("read", readInput(other.file("src/orders.ts")), other.deps);
  assert.equal(await runHook("subagent", subagentStart(other.repo.dir, "Explore", "e1"), other.deps), null);
});

test("with the planning line, the whole output stays within 1,000 characters: the line first, hint lines in what's left", async (t) => {
  const flows = [1, 2, 3].map((i) => ({ flowId: `f${i}`, line: `Flowmaps: ${String(i).repeat(280)}` }));
  const fake = await fakeServer(t, { hint: () => ({ flows, known: true }) });
  const repo = makeRepo(t, { files: { "src/orders.ts": "a\n" } });
  // Without the room kept for it, the three 291-character lines and the planning line would come to 1,135.
  const text = contextOf(await runHook("read", planMode(readInput(path.join(repo.dir, "src/orders.ts")), repo.dir), hookDeps(t, fake)));
  const lines = text.split("\n");
  assert.ok(text.length <= 1000, `${text.length}`);
  assert.equal(lines[0], PLANNING_LINE);
  assert.equal(lines.length, 3);
});

test("writing a plan or spec Markdown file is a planning signal; other writes aren't", async (t) => {
  const { repo, deps, file } = await setup(t);
  await runHook("read", readInput(file("src/orders.ts")), deps);
  const write = (name, agentId) => ({ session_id: "session-1", tool_name: "Write", cwd: "/", agent_id: agentId, tool_input: { file_path: file(name), content: "# x" } });
  const planned = async (name) => contextOf(await runHook("edit", write(name, "w1"), deps)).includes(PLANNING_LINE);
  assert.equal(await planned("docs/notes.md"), false);
  assert.equal(await planned("docs/features/orders-plan.md"), true);
  assert.equal(await planned("docs/specs/refunds.md"), false);
  // With no repo at the working directory, the plan file's own repo counts once its hint finds it known.
  const elsewhere = await setup(t);
  const other = { session_id: "session-1", tool_name: "Write", cwd: "/", tool_input: { file_path: path.join(elsewhere.repo.dir, "PLAN.md"), content: "# x" } };
  assert.equal(contextOf(await runHook("edit", other, elsewhere.deps)).includes(PLANNING_LINE), true);
  assert.ok(repo.dir);
});

test("never for a repo no hint found known", async (t) => {
  const unknown = await setup(t, false);
  assert.equal(await runHook("prompt", prompt(unknown.repo.dir, "x"), unknown.deps), null);
  assert.equal(await runHook("read", planMode(readInput(unknown.file("src/orders.ts")), unknown.repo.dir), unknown.deps), null);
  assert.equal(await runHook("subagent", subagentStart(unknown.repo.dir, "Plan", "a1"), unknown.deps), null);
  const fresh = await setup(t);
  assert.equal(await runHook("subagent", subagentStart(fresh.repo.dir, "Plan", "a1"), fresh.deps), null);
});

test("a prompt never reaches a tool call", async (t) => {
  const { fake, repo, deps, file } = await setup(t);
  const secret = `my prompt mentions ${SENTINEL}`;
  assert.equal(await runHook("prompt", prompt(repo.dir, secret), deps), null);
  assert.equal(fake.calls.length, 0);
  await runHook("read", { ...planMode(readInput(file("src/orders.ts")), repo.dir), prompt: secret }, deps);
  assert.equal(contextOf(await runHook("prompt", prompt(repo.dir, secret), deps)), "");
  for (const call of fake.calls) assert.ok(!call.body.includes(SENTINEL));
});
