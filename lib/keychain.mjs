// The sign-in record lives in the OS keychain only: never a file, an environment variable or stdout.
// Like any command-line tool's keychain item, it can be read by other programs running as the same user.
import { KEYCHAIN_READ_TIMEOUT_MS, KEYCHAIN_SERVICE, KEYCHAIN_WRITE_TIMEOUT_MS } from "./config.mjs";
import { runChild } from "./proc.mjs";

const LABEL = "Flowmaps plugin";
// macOS `security` exits 44 when the item isn't there.
const MAC_NOT_FOUND = 44;

export class KeychainError extends Error {}
// Locked, timed out or missing its tool: the hooks stop trying for the session.
export class KeychainUnavailable extends Error {}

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

async function macRead(account, timeoutMs) {
  const r = await runChild("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], { timeoutMs });
  if (r.code === 0) return r.stdout.trim();
  if (r.code === MAC_NOT_FOUND) return null;
  throw new KeychainUnavailable("the macOS keychain didn't answer");
}

async function macWrite(account, value) {
  const line = `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${account}" -l "${LABEL}" -w "${value}"\n`;
  const r = await runChild("security", ["-i"], { input: line, timeoutMs: KEYCHAIN_WRITE_TIMEOUT_MS });
  if (r.code !== 0) throw new KeychainError("couldn't save the sign-in to the macOS keychain");
}

async function macDelete(account) {
  const r = await runChild("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account], { timeoutMs: KEYCHAIN_WRITE_TIMEOUT_MS });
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
    async get(account, { timeoutMs = KEYCHAIN_READ_TIMEOUT_MS } = {}) {
      checkAccount(account);
      const head = await macRead(account, timeoutMs);
      const m = /^([1-8])\.(.*)$/s.exec(head ?? "");
      if (!m) return null;
      const parts = [m[2]];
      for (let i = 1; i < Number(m[1]); i += 1) parts.push(await macRead(macPart(account, i), timeoutMs));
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

// Linux: libsecret's `secret-tool`, which reads the secret from stdin. A lookup that finds nothing exits 1 silently.
function linuxKeychain() {
  const attributes = (account) => ["service", KEYCHAIN_SERVICE, "account", account];
  return {
    async get(account, { timeoutMs = KEYCHAIN_READ_TIMEOUT_MS } = {}) {
      checkAccount(account);
      const r = await runChild("secret-tool", ["lookup", ...attributes(account)], { timeoutMs });
      if (r.code === 0) return decode(r.stdout);
      if (r.code === 1 && r.stdout === "") return null;
      throw new KeychainUnavailable("the Secret Service didn't answer");
    },
    async set(account, record) {
      checkAccount(account);
      const args = ["store", `--label=${LABEL}`, ...attributes(account)];
      const r = await runChild("secret-tool", args, { input: encode(record), timeoutMs: KEYCHAIN_WRITE_TIMEOUT_MS });
      if (r.missing) throw new KeychainError("secret-tool isn't installed: install libsecret's tools (for example `apt install libsecret-tools`), then sign in again");
      if (r.code !== 0) throw new KeychainError("couldn't save the sign-in with secret-tool");
    },
    async remove(account) {
      checkAccount(account);
      const r = await runChild("secret-tool", ["clear", ...attributes(account)], { timeoutMs: KEYCHAIN_WRITE_TIMEOUT_MS });
      return r.code === 0;
    },
  };
}

// The keychain for this machine, or null where the plugin has none (then it never signs in, and hooks stay silent).
export function keychainFor(platform = process.platform) {
  if (platform === "darwin") return macKeychain();
  if (platform === "linux") return linuxKeychain();
  return null;
}
