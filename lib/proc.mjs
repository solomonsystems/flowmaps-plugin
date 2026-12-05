// Running git and the keychain tools: every child has a timeout, and a hook that runs out of time kills them all.
import { spawn } from "node:child_process";

const live = new Set();

// GIT_DIR, GIT_WORK_TREE and friends would let the environment point git somewhere else.
function cleanEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("GIT_")) out[key] = value;
  }
  return out;
}

// { code, stdout, missing, timedOut }; never throws. extraEnv is set after the environment is cleaned.
export function runChild(command, args, { input, timeoutMs, env = process.env, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env: { ...cleanEnv(env), ...extraEnv }, windowsHide: true });
    } catch {
      return resolve({ code: -1, stdout: "", missing: true });
    }
    live.add(child);
    const chunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ code: -1, stdout: "", missing: error.code === "ENOENT" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ code: timedOut ? -1 : code, stdout: Buffer.concat(chunks).toString("utf8"), timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

export function killChildren() {
  for (const child of live) child.kill("SIGKILL");
  live.clear();
}
