// Refreshing the access token, away from any hook: a detached process, one at a time per server.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AUTH_POLICY } from "./config.mjs";
import { isFresh, recordFor, RefusedError, refreshRecord, sameRecord } from "./oauth.mjs";

const BIN = fileURLToPath(new URL("../bin/flowmaps.mjs", import.meta.url));
// A lock older than this belongs to a refresher that died; the refresher's own deadline is shorter.
const STALE_LOCK_MS = 60_000;
const READ_TIMEOUT_MS = 5000;

let saving = false;

// The refresher's deadline waits while a keychain write is under way.
export function isSaving() {
  return saving;
}

async function whileSaving(work) {
  saving = true;
  try {
    return await work();
  } finally {
    saving = false;
  }
}

// Start `flowmaps refresh` detached and return at once; the hook doesn't wait for it.
export function spawnRefresher({ env = process.env, force = false } = {}) {
  try {
    const args = [BIN, "refresh", ...(force ? ["--force"] : [])];
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", env });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Silence: the next hook will ask again.
  }
}

function lockPath(dataDir, server) {
  const id = createHash("sha256").update(server.mcpUrl).digest("hex").slice(0, 16);
  return path.join(dataDir, `refresh-${id}.lock`);
}

async function takeLock(file) {
  try {
    const handle = await open(file, "wx", 0o600);
    await handle.writeFile(String(process.pid));
    await handle.close();
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") return false;
  }
  return takeStaleLock(file);
}

async function takeStaleLock(file) {
  const info = await stat(file).catch(() => null);
  if (info && Date.now() - info.mtimeMs < STALE_LOCK_MS) return false;
  await rm(file, { force: true });
  try {
    const handle = await open(file, "wx", 0o600);
    await handle.close();
    return true;
  } catch {
    return false;
  }
}

async function readRecord(keychain, server) {
  return recordFor(await keychain.get(server.mcpUrl, { timeoutMs: READ_TIMEOUT_MS }), server);
}

// Save, then read back: a keychain tool can report success for a write it didn't make.
async function saveVerified(keychain, server, record) {
  await whileSaving(() => keychain.set(server.mcpUrl, record));
  const saved = await readRecord(keychain, server);
  return sameRecord(saved, record);
}

async function underLock({ server, keychain, fetchImpl, policy, force, now }) {
  const record = await readRecord(keychain, server);
  if (!record) return "signed-out";
  if (!force && isFresh(record, now)) return "fresh";
  try {
    const next = await refreshRecord({ server, record, fetchImpl, policy, now });
    return (await saveVerified(keychain, server, next)) ? "refreshed" : "failed";
  } catch (error) {
    if (!(error instanceof RefusedError)) return "failed";
    return removeIfUnchanged(keychain, server, record);
  }
}

// Only the very record that was refused goes: one another sign-in saved meanwhile stays.
async function removeIfUnchanged(keychain, server, refused) {
  const current = await readRecord(keychain, server);
  if (!sameRecord(current, refused)) return "changed";
  await whileSaving(() => keychain.remove(server.mcpUrl));
  return "removed";
}

// "refreshed", "fresh", "removed", "changed", "signed-out", "busy" or "failed".
export async function refreshNow({ server, keychain, dataDir, fetchImpl = fetch, policy = AUTH_POLICY, force = false, now = Date.now() }) {
  if (!dataDir || !path.isAbsolute(dataDir)) return "failed";
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const lock = lockPath(dataDir, server);
  if (!(await takeLock(lock))) return "busy";
  try {
    return await underLock({ server, keychain, fetchImpl, policy, force, now });
  } catch {
    return "failed";
  } finally {
    await rm(lock, { force: true });
  }
}
