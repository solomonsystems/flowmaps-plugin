// The real command, as Claude Code runs it: hook JSON on stdin, against a tiny fake Flowmaps MCP server.
// Fakes come in through main's io and deps parameters; the shipped command has no test switches.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../lib/cli.mjs";
import { fakeServer, hookDeps, makeRepo, readInput, SENTINEL, tempDir } from "./helpers.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "flowmaps.mjs");
const LINE = 'Flowmaps: "SubmitOrder" s3 cites these lines (2 agent steps). Call get_step with flow_id f1 for detail.';

function sink() {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      done();
    },
  });
  return { stream, text: () => text };
}

async function runMain(argv, deps, stdin = "") {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdin: Readable.from([stdin]), stdout: stdout.stream, stderr: stderr.stream }, deps);
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

test("the read hook end to end: hint JSON out, Bearer token to the server only", async (t) => {
  const fake = await fakeServer(t, { hint: () => ({ flows: [{ flowId: "f1", name: '"SubmitOrder"', steps: ["s3"], line: LINE }], stale: false, mappedCommit: "abc1234" }) });
  const repo = makeRepo(t);
  const deps = hookDeps(t, fake);
  const input = readInput(path.join(repo.dir, "src/orders.ts"), { offset: 5, limit: 10 });
  const result = await runMain(["hook", "read"], deps, JSON.stringify(input));
  assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: LINE } });
  assert.ok(!result.stdout.includes(SENTINEL) && !result.stderr.includes(SENTINEL));
  const mcpCalls = fake.calls.filter((c) => c.path === "/mcp");
  const methods = mcpCalls.map((c) => JSON.parse(c.body).method);
  assert.equal(methods[0], "initialize");
  assert.deepEqual([...methods].sort(), ["initialize", "notifications/initialized", "tools/call"]);
  for (const call of mcpCalls) {
    assert.equal(call.headers.authorization, `Bearer ${SENTINEL}`);
    assert.equal(call.headers.origin, undefined);
  }
  const args = JSON.parse(fake.hintCalls()[0].body).params.arguments;
  assert.deepEqual(args, { repo: "acme/shop", path: "src/orders.ts", event: "read", lines: "5-14", commit: repo.commit });
  // Never file contents: the request carries the path and lines, not the text of the file.
  assert.ok(!fake.hintCalls()[0].body.includes("line 5"));

  const again = await runMain(["hook", "read"], deps, JSON.stringify(input));
  assert.equal(again.stdout, "");
  assert.equal(fake.hintCalls().length, 1);
});

test("status and logout never print the token, and logout deletes it", async (t) => {
  const fake = await fakeServer(t);
  const deps = hookDeps(t, fake);
  const status = await runMain(["status"], deps);
  assert.match(status.stderr, /Signed in to Flowmaps/);
  const logout = await runMain(["logout"], deps);
  assert.match(logout.stderr, /Signed out of Flowmaps/);
  assert.match(logout.stderr, /disconnect the Flowmaps plugin on the Flowmaps MCP page/);
  for (const r of [status, logout]) assert.ok(!r.stdout.includes(SENTINEL) && !r.stderr.includes(SENTINEL));
  assert.equal(deps.keychain.items.size, 0);
});

function runBinary(args, stdin = "") {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(stdin);
  });
}

test("commands refuse any option, so nothing can name another server", async (t) => {
  const fake = await fakeServer(t);
  const { server, ...deps } = hookDeps(t, fake);
  for (const command of ["login", "logout", "status", "refresh"]) {
    const result = await runMain([command, "--server-url", "https://evil.example/mcp"], deps);
    assert.equal(result.code, 1, command);
    assert.match(result.stderr, /takes no options/, command);
  }
  assert.equal(fake.calls.length, 0);
  assert.ok(server);
});

// The shipped binary with no fakes at all, on inputs that never reach the keychain or the network.
test("the binary exits 0 with no output on bad input, unknown events and files outside a repo", async (t) => {
  const plain = tempDir(t);
  const outside = JSON.stringify(readInput(path.join(plain, "a.ts")));
  for (const [args, stdin] of [[["hook", "read"], "not json"], [["hook", "bogus"], "{}"], [["hook", "stop"], ""], [["hook", "read"], outside]]) {
    const result = await runBinary(args, stdin);
    assert.equal(result.code, 0, args.join(" "));
    assert.equal(result.stdout, "", args.join(" "));
  }
});
