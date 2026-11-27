// Every address and fixed setting the plugin uses, in one place.

export const VERSION = "0.1.0";

// The plugin's Client ID Metadata Document, which Flowmaps serves on the MCP server's own origin, so the plugin
// needs no registration, holds no secret, and one address picks both.
const CLIENT_METADATA_PATH = "/oauth/flowmaps-plugin.json";

export function clientIdFor(mcpUrl) {
  return new URL(CLIENT_METADATA_PATH, mcpUrl).href;
}

function server(name, mcpUrl) {
  return Object.freeze({ name, mcpUrl, clientId: clientIdFor(mcpUrl) });
}

// The Flowmaps servers this plugin signs in to.
export const SERVERS = Object.freeze({
  production: server("production", "https://mcp.flowmaps.ai/mcp"),
  staging: server("staging", "https://staging.mcp.flowmaps.ai/mcp"),
});

export const KEYCHAIN_SERVICE = "flowmaps-plugin";

// A hint that takes longer than this is dropped, so a hook never slows the agent noticeably.
export const HINT_TIMEOUT_MS = 300;
export const REFRESH_TIMEOUT_MS = 2000;
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
// Refresh a little before expiry, so a token never runs out mid-request.
export const EXPIRY_MARGIN_MS = 60 * 1000;

export const SIGN_IN_MESSAGE = "Run `flowmaps login` (or /flowmaps:login) to see flow hints";
export const STOP_NUDGE = "If you worked out something a flow doesn't say, add it with add_agent_step, citing the lines.";

// Tests point the plugin at a local fake server. Honoured only inside `node --test`, which sets NODE_TEST_CONTEXT.
export function isTestRun(env) {
  return Boolean(env.NODE_TEST_CONTEXT);
}

function serverByName(name) {
  return Object.hasOwn(SERVERS, name) ? SERVERS[name] : null;
}

function serverByUrl(url) {
  return Object.values(SERVERS).find((s) => s.mcpUrl === url) ?? null;
}

// Which server: an explicit choice, else FLOWMAPS_SERVER, else the plugin's option, else production.
// An unknown value picks nothing, so a typo never sends a token to an address we don't know.
export function selectServer(env, explicit) {
  if (isTestRun(env) && env.FLOWMAPS_TEST_MCP_URL) {
    return server("test", env.FLOWMAPS_TEST_MCP_URL);
  }
  if (explicit) return serverByName(explicit);
  if (env.FLOWMAPS_SERVER) return serverByName(env.FLOWMAPS_SERVER);
  if (env.CLAUDE_PLUGIN_OPTION_SERVER_URL) return serverByUrl(env.CLAUDE_PLUGIN_OPTION_SERVER_URL);
  return SERVERS.production;
}
