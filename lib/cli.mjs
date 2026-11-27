// The `flowmaps` command: login, logout, status, and the Claude Code hooks.
import { SERVERS, selectServer } from "./config.mjs";
import { runHook } from "./hooks.mjs";
import { keychainFor } from "./keychain.mjs";
import { login, logout } from "./login.mjs";
import { isFresh } from "./oauth.mjs";

const MAX_STDIN = 1024 * 1024;
// The hook's own deadline, under Claude Code's timeout, so a stuck call ends in silence rather than an error.
const HOOK_DEADLINE_MS = 4000;

const HELP = `Usage: flowmaps <command>

  login [production|staging]   Sign in to Flowmaps in your browser
  logout [production|staging]  Sign out and delete the saved sign-in
  status [production|staging]  Say whether you're signed in
`;

function say(text) {
  process.stderr.write(`${text}\n`);
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    process.stdin.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_STDIN) chunks.push(chunk);
    });
    process.stdin.on("end", () => resolve(size <= MAX_STDIN ? Buffer.concat(chunks).toString("utf8") : ""));
    process.stdin.on("error", () => resolve(""));
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Exit 0 always, whatever happens: hook output is only ever the JSON Claude Code reads.
async function hook(event) {
  const deadline = setTimeout(() => process.exit(0), HOOK_DEADLINE_MS);
  deadline.unref();
  const input = parseJson(await readStdin());
  const output = input ? await runHook(event, input) : null;
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = 0;
}

// "--server staging", "staging" or nothing.
function serverArg(args) {
  const named = args.filter((a) => a !== "--server")[0];
  if (named === undefined) return selectServer(process.env);
  if (!Object.hasOwn(SERVERS, named)) return null;
  return selectServer(process.env, named);
}

function requireSetup(args) {
  const server = serverArg(args);
  if (!server) throw new Error("Unknown server. Use production or staging.");
  const keychain = keychainFor();
  if (!keychain) throw new Error("Flowmaps sign-in needs the macOS keychain or Linux's secret-tool; this system has neither.");
  return { server, keychain };
}

async function loginCommand(args) {
  const { server, keychain } = requireSetup(args);
  await login({ server, keychain, say });
  say(`Signed in to Flowmaps (${server.name}). Flow hints start in your next file read.`);
}

async function logoutCommand(args) {
  const { server, keychain } = requireSetup(args);
  const removed = await logout({ server, keychain });
  say(removed ? `Signed out of Flowmaps (${server.name}).` : `You weren't signed in to Flowmaps (${server.name}).`);
  say("To revoke the plugin's access everywhere, disconnect it on the Flowmaps MCP page.");
}

async function statusCommand(args) {
  const { server, keychain } = requireSetup(args);
  const record = await keychain.get(server.mcpUrl);
  if (!record) return say(`Not signed in to Flowmaps (${server.name}). Run \`flowmaps login\`.`);
  const freshness = isFresh(record) ? "" : " The access token has expired and will be refreshed on next use.";
  say(`Signed in to Flowmaps (${server.name}).${freshness}`);
}

const COMMANDS = { login: loginCommand, logout: logoutCommand, status: statusCommand };

export async function main(argv) {
  const [command, ...args] = argv;
  if (command === "hook") return hook(args[0]);
  if (!Object.hasOwn(COMMANDS, command ?? "")) {
    process.stderr.write(HELP);
    process.exitCode = command === undefined || command === "help" || command === "--help" ? 0 : 1;
    return;
  }
  try {
    await COMMANDS[command](args);
  } catch (error) {
    say(`flowmaps ${command}: ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  }
}
