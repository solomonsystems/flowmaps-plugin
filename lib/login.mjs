// `flowmaps login` and `flowmaps logout`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { AUTH_POLICY } from "./config.mjs";
import { authorizationUrl, discover, exchangeCode, pkcePair, sameRecord, SignInError, startCallbackServer } from "./oauth.mjs";

// The browser opens the page itself; the URL goes as one argument, never through a shell.
export function openBrowser(url, platform = process.platform) {
  const command = platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : null;
  if (!command || !url.startsWith("https://")) return false;
  try {
    const child = spawn(command, [url], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// The saved record is read back, since `security -i` can report success for a command it didn't run.
async function save(keychain, server, record) {
  await keychain.set(server.mcpUrl, record);
  const saved = await keychain.get(server.mcpUrl, { timeoutMs: 5000 });
  if (!sameRecord(saved, record)) throw new SignInError("couldn't save the sign-in to the keychain");
}

export async function login({ server, keychain, say, fetchImpl = fetch, open = openBrowser, policy = AUTH_POLICY, timeoutMs }) {
  const endpoints = await discover(server, { fetchImpl, policy });
  const callback = startCallbackServer({ timeoutMs });
  try {
    const redirectUri = await callback.ready;
    const state = randomBytes(32).toString("base64url");
    const { verifier, challenge } = pkcePair();
    callback.expect({ state, issuer: endpoints.issuer, issRequired: endpoints.issRequired });
    const url = authorizationUrl({ endpoints, server, redirectUri, state, challenge });
    const opened = open(url);
    say(opened ? "Opening your browser to sign in to Flowmaps." : "Open this page in your browser to sign in to Flowmaps:");
    say(url);
    const code = await callback.code;
    const record = await exchangeCode({ server, endpoints, code, verifier, redirectUri, fetchImpl });
    await save(keychain, server, record);
  } finally {
    callback.close();
  }
}

export async function logout({ server, keychain }) {
  return keychain.remove(server.mcpUrl);
}
