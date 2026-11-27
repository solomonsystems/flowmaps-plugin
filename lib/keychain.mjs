// The sign-in record lives in the OS keychain only: never a file, an environment variable or stdout.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { KEYCHAIN_SERVICE, isTestRun } from "./config.mjs";

const TIMEOUT_MS = 3000;
const LABEL = "Flowmaps plugin";

export class KeychainError extends Error {}

function run(command, args, input) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const chunks = [];
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", () => resolve({ code: -1, stdout: "", missing: true }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

// Base64url keeps the stored text to [A-Za-z0-9_-], so it is safe inside the quoted command `security -i` reads.
function encode(record) {
  return Buffer.from(JSON.stringify(record), "utf8").toString("base64url");
}

function decode(text) {
  try {
    const record = JSON.parse(Buffer.from(text.trim(), "base64url").toString("utf8"));
    return record && typeof record === "object" ? record : null;
  } catch {
    return null;
  }
}

function checkAccount(account) {
  if (!/^[A-Za-z0-9:/._#-]{1,200}$/.test(account)) throw new KeychainError("unexpected keychain account name");
}

// macOS: `security`. The secret goes over stdin (`security -i`), never in arguments another process could list.
// `security -i` cuts a line at about 4 KB, so a long record is split across a few items: the first holds the count.
const MAC_CHUNK = 3000;
const MAC_MAX_CHUNKS = 8;

function macPart(account, index) {
  return index === 0 ? account : `${account}#${index}`;
}

async function macRead(account) {
  const r = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function macWrite(account, value) {
  const line = `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${account}" -l "${LABEL}" -w "${value}"\n`;
  const r = await run("security", ["-i"], line);
  if (r.code !== 0) throw new KeychainError("couldn't save the sign-in to the macOS keychain");
}

async function macDelete(account) {
  const r = await run("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account]);
  return r.code === 0;
}

function chunks(text) {
  const parts = [];
  for (let at = 0; at < text.length; at += MAC_CHUNK) parts.push(text.slice(at, at + MAC_CHUNK));
  if (parts.length > MAC_MAX_CHUNKS) throw new KeychainError("the sign-in is too large for the keychain");
  return parts;
}

function macKeychain() {
  return {
    async get(account) {
      checkAccount(account);
      const head = await macRead(account);
      const m = /^([1-8])\.(.*)$/s.exec(head ?? "");
      if (!m) return null;
      const parts = [m[2]];
      for (let i = 1; i < Number(m[1]); i += 1) parts.push(await macRead(macPart(account, i)));
      return parts.includes(null) ? null : decode(parts.join(""));
    },
    async set(account, record) {
      checkAccount(account);
      const parts = chunks(encode(record));
      // The rest first, then the head, so a reader never finds a head without its parts.
      for (let i = 1; i < parts.length; i += 1) await macWrite(macPart(account, i), parts[i]);
      await macWrite(account, `${parts.length}.${parts[0]}`);
    },
    async remove(account) {
      checkAccount(account);
      const removed = await macDelete(account);
      for (let i = 1; i < MAC_MAX_CHUNKS; i += 1) await macDelete(macPart(account, i));
      return removed;
    },
  };
}

// Linux: libsecret's `secret-tool`, which reads the secret from stdin.
function linuxKeychain() {
  const attributes = (account) => ["service", KEYCHAIN_SERVICE, "account", account];
  return {
    async get(account) {
      checkAccount(account);
      const r = await run("secret-tool", ["lookup", ...attributes(account)]);
      return r.code === 0 ? decode(r.stdout) : null;
    },
    async set(account, record) {
      checkAccount(account);
      const r = await run("secret-tool", ["store", `--label=${LABEL}`, ...attributes(account)], encode(record));
      if (r.missing) throw new KeychainError("secret-tool isn't installed: install libsecret's tools (for example `apt install libsecret-tools`), then sign in again");
      if (r.code !== 0) throw new KeychainError("couldn't save the sign-in with secret-tool");
    },
    async remove(account) {
      checkAccount(account);
      const r = await run("secret-tool", ["clear", ...attributes(account)]);
      return r.code === 0;
    },
  };
}

// Tests only: a folder standing in for the keychain. Refused outside `node --test`.
function fakeKeychain(dir) {
  const file = (account) => path.join(dir, `${createHash("sha256").update(account).digest("hex")}.json`);
  return {
    async get(account) {
      try {
        return decode(await readFile(file(account), "utf8"));
      } catch {
        return null;
      }
    },
    async set(account, record) {
      await mkdir(dir, { recursive: true });
      await writeFile(file(account), encode(record), { mode: 0o600 });
    },
    async remove(account) {
      await rm(file(account), { force: true });
      return true;
    },
  };
}

// The keychain for this machine, or null where the plugin has none (then it never signs in, and hooks stay silent).
export function keychainFor(env = process.env, platform = process.platform) {
  if (env.FLOWMAPS_TEST_KEYCHAIN && isTestRun(env)) return fakeKeychain(env.FLOWMAPS_TEST_KEYCHAIN);
  if (platform === "darwin") return macKeychain();
  if (platform === "linux") return linuxKeychain();
  return null;
}
