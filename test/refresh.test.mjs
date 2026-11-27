import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { serverFor } from "../lib/config.mjs";
import { refreshNow } from "../lib/refresh.mjs";
import { fakeServer, memoryKeychain, recordFor, signedIn, tempDir, TEST_POLICY } from "./helpers.mjs";

async function setup(t, options = {}) {
  const fake = await fakeServer(t, options);
  return { fake, server: serverFor(fake.mcpUrl), dataDir: tempDir(t, "fm-data-") };
}

test("refresh under the lock: refresh, save, read back; the lock is released", async (t) => {
  const { fake, server, dataDir } = await setup(t);
  const keychain = signedIn(fake, { expiry: Date.now() - 1000 });
  assert.equal(await refreshNow({ server, keychain, dataDir, policy: TEST_POLICY }), "refreshed");
  const record = keychain.items.get(fake.mcpUrl);
  assert.equal(record.refresh, "refresh-1-next");
  assert.ok(record.expiry > Date.now());
  assert.deepEqual(readdirSync(dataDir).filter((n) => n.endsWith(".lock")), []);
});

test("a fresh token isn't refreshed unless forced", async (t) => {
  const { fake, server, dataDir } = await setup(t);
  const keychain = signedIn(fake);
  assert.equal(await refreshNow({ server, keychain, dataDir, policy: TEST_POLICY }), "fresh");
  assert.equal(await refreshNow({ server, keychain, dataDir, policy: TEST_POLICY, force: true }), "refreshed");
});

test("a refused refresh removes only the very record that was refused", async (t) => {
  const { fake, server, dataDir } = await setup(t, { refuseRefresh: true });
  const stale = signedIn(fake, { expiry: Date.now() - 1000 });
  assert.equal(await refreshNow({ server, keychain: stale, dataDir, policy: TEST_POLICY }), "removed");
  assert.equal(stale.items.size, 0);

  // Another sign-in lands between the refusal and the re-read: it stays.
  const keychain = signedIn(fake, { expiry: Date.now() - 1000 });
  const get = keychain.get;
  let reads = 0;
  keychain.get = async (account) => {
    reads += 1;
    if (reads === 2) keychain.items.set(account, recordFor(fake, { access: "new-sign-in", refresh: "new" }));
    return get(account);
  };
  assert.equal(await refreshNow({ server, keychain, dataDir, policy: TEST_POLICY }), "changed");
  assert.equal(keychain.items.get(fake.mcpUrl).access, "new-sign-in");
});

test("a save that doesn't read back is a failure, not a success", async (t) => {
  const { fake, server, dataDir } = await setup(t);
  const keychain = signedIn(fake, { expiry: Date.now() - 1000 });
  keychain.set = async () => {};
  assert.equal(await refreshNow({ server, keychain, dataDir, policy: TEST_POLICY }), "failed");
});

function lockFile(dataDir, server) {
  return path.join(dataDir, `refresh-${createHash("sha256").update(server.mcpUrl).digest("hex").slice(0, 16)}.lock`);
}

test("one refresher at a time; a stale lock is taken over", async (t) => {
  const { fake, server, dataDir } = await setup(t);
  // Another refresher's lock: busy while recent, taken over once old enough that its owner must have died.
  const lock = lockFile(dataDir, server);
  writeFileSync(lock, "99999");
  const expired = signedIn(fake, { expiry: Date.now() - 1000 });
  assert.equal(await refreshNow({ server, keychain: expired, dataDir, policy: TEST_POLICY }), "busy");
  const old = new Date(Date.now() - 120_000);
  utimesSync(lock, old, old);
  assert.equal(await refreshNow({ server, keychain: expired, dataDir, policy: TEST_POLICY }), "refreshed");
});

test("a token endpoint off the declared hosts is never called", async (t) => {
  const { fake, server, dataDir } = await setup(t);
  const keychain = signedIn(fake, { expiry: Date.now() - 1000 });
  assert.equal(await refreshNow({ server, keychain, dataDir }), "failed");
  assert.equal(fake.calls.filter((c) => c.path === "/token").length, 0);
  assert.equal(keychain.items.size, 1);
});

test("signed out or no data folder: nothing to do", async (t) => {
  const { server, dataDir } = await setup(t);
  assert.equal(await refreshNow({ server, keychain: memoryKeychain(), dataDir, policy: TEST_POLICY }), "signed-out");
  assert.equal(await refreshNow({ server, keychain: memoryKeychain(), dataDir: undefined, policy: TEST_POLICY }), "failed");
});
