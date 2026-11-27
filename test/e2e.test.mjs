// The real command, as Claude Code runs it: hook JSON on stdin, against a tiny fake Flowmaps MCP server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { keychainFor } from "../lib/keychain.mjs";
import { fakeServer, hookEnv, makeRepo, readInput, SENTINEL, tempDir } from "./helpers.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "flowmaps.mjs");
const LINE = "Flowmaps: SubmitOrder s3 cites these lines (2 agent steps, 1 trusted). Call get_step for detail.";

function run(args, { env, stdin = "" }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

async function signedInEnv(t, server) {
  const env = { ...hookEnv(t, server), FLOWMAPS_TEST_KEYCHAIN: tempDir(t, "fm-keychain-") };
  const record = { server: server.mcpUrl, tokenEndpoint: `${server.base}/token`, access: SENTINEL, refresh: "refresh-1", expiry: Date.now() + 3_600_000 };
  await keychainFor(env).set(server.mcpUrl, record);
  return env;
}

test("the read hook end to end: hint JSON out, Bearer token to the server only, exit 0", async (t) => {
  const server = await fakeServer(t, { hint: () => ({ flows: [{ flowId: "f1", name: "SubmitOrder", steps: ["s3"], line: LINE }], stale: false }) });
  const repo = makeRepo(t);
  const env = await signedInEnv(t, server);
  const input = readInput(path.join(repo.dir, "src/orders.ts"), { offset: 5, limit: 10 });
  const result = await run(["hook", "read"], { env, stdin: JSON.stringify(input) });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: LINE } });
  assert.ok(!result.stdout.includes(SENTINEL) && !result.stderr.includes(SENTINEL));
  const mcpCalls = server.calls.filter((c) => c.path === "/mcp");
  const methods = mcpCalls.map((c) => JSON.parse(c.body).method);
  assert.equal(methods[0], "initialize");
  assert.deepEqual([...methods].sort(), ["initialize", "notifications/initialized", "tools/call"]);
  for (const call of mcpCalls) {
    assert.equal(call.headers.authorization, `Bearer ${SENTINEL}`);
    assert.equal(call.headers.origin, undefined);
  }
  const args = JSON.parse(server.hintCalls()[0].body).params.arguments;
  assert.deepEqual(args, { repo: "acme/shop", path: "src/orders.ts", event: "read", lines: "5-14", commit: repo.commit });
  // Never file contents: the request carries the path and lines, not the text of the file.
  assert.ok(!server.hintCalls()[0].body.includes("line 5"));

  const again = await run(["hook", "read"], { env, stdin: JSON.stringify(input) });
  assert.equal(again.stdout, "");
  assert.equal(server.hintCalls().length, 1);
});

test("the hook exits 0 with no output on bad input, an unknown event or a dead server", async (t) => {
  const server = await fakeServer(t);
  const repo = makeRepo(t);
  const env = await signedInEnv(t, server);
  for (const [args, stdin] of [[["hook", "read"], "not json"], [["hook", "bogus"], "{}"], [["hook", "stop"], ""]]) {
    const result = await run(args, { env, stdin });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
  }
  const dead = { ...env, FLOWMAPS_TEST_MCP_URL: "http://127.0.0.1:9/mcp" };
  const deadRecord = { server: dead.FLOWMAPS_TEST_MCP_URL, tokenEndpoint: "http://127.0.0.1:9/token", access: SENTINEL, expiry: Date.now() + 3_600_000 };
  await keychainFor(dead).set(dead.FLOWMAPS_TEST_MCP_URL, deadRecord);
  const result = await run(["hook", "read"], { env: dead, stdin: JSON.stringify(readInput(path.join(repo.dir, "src/orders.ts"))) });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
});

test("status and logout never print the token, and logout deletes it", async (t) => {
  const server = await fakeServer(t);
  const env = await signedInEnv(t, server);
  const status = await run(["status"], { env });
  assert.match(status.stderr, /Signed in to Flowmaps/);
  const logout = await run(["logout"], { env });
  assert.match(logout.stderr, /Signed out of Flowmaps/);
  assert.match(logout.stderr, /disconnect it on the Flowmaps MCP page/);
  for (const r of [status, logout]) assert.ok(!r.stdout.includes(SENTINEL) && !r.stderr.includes(SENTINEL));
  assert.equal(await keychainFor(env).get(server.mcpUrl), null);
});

test("the fake keychain is refused outside node --test", () => {
  assert.notEqual(keychainFor({ FLOWMAPS_TEST_KEYCHAIN: "/tmp/x" }, "win32"), keychainFor({ FLOWMAPS_TEST_KEYCHAIN: "/tmp/x", NODE_TEST_CONTEXT: "child" }, "win32"));
  assert.equal(keychainFor({ FLOWMAPS_TEST_KEYCHAIN: "/tmp/x" }, "win32"), null);
});
