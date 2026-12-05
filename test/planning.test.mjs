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

test("plan mode: the planning line after the hint, once per agent", async (t) => {
  const { repo, deps, file } = await setup(t);
  const first = await runHook("read", planMode(readInput(file("src/orders.ts")), repo.dir), deps);
  assert.deepEqual(contextOf(first).split("\n"), [LINE, PLANNING_LINE]);
  assert.equal(await runHook("read", planMode(readInput(file("src/cancel.ts")), repo.dir), deps), null);
  assert.equal(await runHook("prompt", prompt(repo.dir, "plan it"), deps), null);
});

test("a Plan or Explore subagent gets the line as its starting context, once; other agents don't", async (t) => {
  const { repo, deps, file } = await setup(t);
  await runHook("read", readInput(file("src/orders.ts")), deps);
  const plan = await runHook("subagent", subagentStart(repo.dir, "Plan", "a1"), deps);
  assert.deepEqual(plan, { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: PLANNING_LINE } });
  assert.equal(await runHook("subagent", subagentStart(repo.dir, "Plan", "a1"), deps), null);
  assert.equal(contextOf(await runHook("subagent", subagentStart(repo.dir, "Explore", "a2"), deps)), PLANNING_LINE);
  assert.equal(await runHook("subagent", subagentStart(repo.dir, "general-purpose", "a3"), deps), null);
  // The main agent hasn't planned yet: its first plan-mode prompt still gets the line.
  assert.equal(contextOf(await runHook("prompt", prompt(repo.dir, "x"), deps)), PLANNING_LINE);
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
