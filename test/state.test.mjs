import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { LockTimeout, sessionStore } from "../lib/state.mjs";
import { tempDir } from "./helpers.mjs";

const lockOf = (env, key) => path.join(env.CLAUDE_PLUGIN_DATA, "sessions", `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json.lock`);

test("two saves at once, as two parallel subagents' hooks make them, keep each other's entries", async (t) => {
  const env = { CLAUDE_PLUGIN_DATA: tempDir(t) };
  // Two store objects, as two hook processes would have.
  await Promise.all([sessionStore(env, "s").save({ treeAsks: ["a"], knownRepos: ["acme/a"] }), sessionStore(env, "s").save({ treeAsks: ["b"] })]);
  assert.deepEqual((await sessionStore(env, "s").load()).treeAsks.sort(), ["a", "b"]);
  await Promise.all(Array.from({ length: 20 }, (_, i) => sessionStore(env, "s").save({ readFiles: [`f${i}`] })));
  const state = await sessionStore(env, "s").load();
  assert.equal(state.readFiles.length, 20);
  assert.deepEqual(state.knownRepos, ["acme/a"]);
});

test("a check and its write are one step: 25 claims at once against a ceiling of 20 make exactly 20", async (t) => {
  const env = { CLAUDE_PLUGIN_DATA: tempDir(t) };
  const claim = (id) => sessionStore(env, "s").update((s) => (s.treeAsks.length < 20 ? { treeAsks: [id] } : null));
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => claim(`ask-${i}`)));
  assert.equal(results.filter(Boolean).length, 20);
  assert.equal((await sessionStore(env, "s").load()).treeAsks.length, 20);
});

test("a held lock makes a save fail in time; one left by a killed hook goes stale and is taken over", async (t) => {
  const env = { CLAUDE_PLUGIN_DATA: tempDir(t) };
  const lock = lockOf(env, "s");
  mkdirSync(path.dirname(lock), { recursive: true });
  writeFileSync(lock, "held");
  const started = Date.now();
  await assert.rejects(sessionStore(env, "s").save({ halted: true }), LockTimeout);
  assert.ok(Date.now() - started < 1000);
  const old = (Date.now() - 5000) / 1000;
  utimesSync(lock, old, old);
  await sessionStore(env, "s").save({ halted: true });
  assert.equal((await sessionStore(env, "s").load()).halted, true);
});
