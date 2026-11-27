// The `flowmaps` command: login, logout, status, the background refresh, and the Claude Code hooks.
import { REFRESHER_DEADLINE_MS, selectServer } from "./config.mjs";
import { runHook } from "./hooks.mjs";
import { keychainFor } from "./keychain.mjs";
import { login, logout } from "./login.mjs";
import { isFresh, recordFor } from "./oauth.mjs";
import { isSaving, refreshNow } from "./refresh.mjs";
import { dataDir } from "./state.mjs";

const MAX_STDIN = 1024 * 1024;
// Claude Code closes stdin at once; a stdin left open must not keep a hook running.
const STDIN_WAIT_MS = 1000;

const HELP = `Usage: flowmaps <command>

  login     Sign in to Flowmaps in your browser
  logout    Sign out and delete the saved sign-in
  status    Say whether you're signed in

login, logout and status take --server-url <https address> for a self-hosted or test server.
`;

function readStream(stream) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    stream.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_STDIN) chunks.push(Buffer.from(chunk));
    });
    stream.on("end", () => resolve(size <= MAX_STDIN ? Buffer.concat(chunks).toString("utf8") : ""));
    stream.on("error", () => resolve(""));
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Exit 0 always: hook output is only ever the JSON Claude Code reads. runHook keeps to its own time budget.
async function hook(event, io, deps) {
  const waited = new Promise((resolve) => setTimeout(() => resolve(""), STDIN_WAIT_MS).unref());
  const text = await Promise.race([readStream(io.stdin), waited]);
  io.stdin.destroy?.();
  const input = parseJson(text);
  const output = input ? await runHook(event, input, deps) : null;
  if (output) io.stdout.write(`${JSON.stringify(output)}\n`);
}

function serverUrlArg(args) {
  const at = args.indexOf("--server-url");
  return at === -1 ? undefined : (args[at + 1] ?? "");
}

function setup(args, deps) {
  const env = deps.env ?? process.env;
  const server = deps.server ?? selectServer(env, serverUrlArg(args));
  if (!server) throw new Error("The server address must be an https address.");
  const keychain = deps.keychain === undefined ? keychainFor() : deps.keychain;
  if (!keychain) throw new Error("Flowmaps sign-in needs the macOS keychain or Linux's secret-tool; this system has neither.");
  return { env, server, keychain };
}

async function loginCommand(args, io, deps) {
  const { server, keychain } = setup(args, deps);
  const say = (text) => io.stderr.write(`${text}\n`);
  await login({ server, keychain, say, fetchImpl: deps.fetchImpl, open: deps.open, policy: deps.policy });
  say("Signed in to Flowmaps. Flow hints start in your next session, or the next file you read.");
}

async function logoutCommand(args, io, deps) {
  const { server, keychain } = setup(args, deps);
  const removed = await logout({ server, keychain });
  io.stderr.write(removed ? "Signed out of Flowmaps.\n" : "You weren't signed in to Flowmaps.\n");
  io.stderr.write("To revoke the plugin's access everywhere, disconnect the Flowmaps plugin on the Flowmaps MCP page.\n");
}

async function statusCommand(args, io, deps) {
  const { server, keychain } = setup(args, deps);
  const record = recordFor(await keychain.get(server.mcpUrl, { timeoutMs: 5000 }), server);
  if (!record) return io.stderr.write("Not signed in to Flowmaps. Run `flowmaps login`.\n");
  const freshness = isFresh(record) ? "" : " The access token has expired and will be refreshed on next use.";
  io.stderr.write(`Signed in to Flowmaps.${freshness}\n`);
}

// Runs detached, started by a hook. Its deadline never ends it during a keychain write.
async function refreshCommand(args, io, deps) {
  armDeadline(deps.deadlineMs ?? REFRESHER_DEADLINE_MS);
  const { env, server, keychain } = setup(args, deps);
  await refreshNow({ server, keychain, dataDir: dataDir(env), fetchImpl: deps.fetchImpl, policy: deps.policy, force: args.includes("--force") });
}

function armDeadline(ms) {
  const timer = setTimeout(function check() {
    if (isSaving()) {
      setTimeout(check, 500).unref();
      return;
    }
    process.exit(0);
  }, ms);
  timer.unref();
}

const COMMANDS = { login: loginCommand, logout: logoutCommand, status: statusCommand, refresh: refreshCommand };

// io and deps let tests run the real command with fakes; the shipped command uses the process and the OS keychain.
export async function main(argv, io = process, deps = {}) {
  const [command, ...args] = argv;
  if (command === "hook") return hook(args[0], io, deps).catch(() => {});
  if (!Object.hasOwn(COMMANDS, command ?? "")) {
    io.stderr.write(HELP);
    return command === undefined || command === "help" || command === "--help" ? 0 : 1;
  }
  try {
    await COMMANDS[command](args, io, deps);
    return 0;
  } catch (error) {
    io.stderr.write(`flowmaps ${command}: ${error instanceof Error ? error.message : "failed"}\n`);
    return 1;
  }
}
