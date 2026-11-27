// Every address and fixed setting the plugin uses, in one place.

export const VERSION = "0.1.0";
export const PRODUCTION_MCP_URL = "https://mcp.flowmaps.ai/mcp";

// Sign-in and token addresses must be on these hosts (plugin.json's network.hosts says the same).
export const DECLARED_HOSTS = Object.freeze(["mcp.flowmaps.ai", "api.descope.com"]);
export const AUTH_POLICY = Object.freeze({ hosts: DECLARED_HOSTS, allowLoopbackHttp: false });

// The plugin's Client ID Metadata Document, which Flowmaps serves on the MCP server's own origin, so the plugin
// needs no registration, holds no secret, and one address picks both.
const CLIENT_METADATA_PATH = "/oauth/flowmaps-plugin.json";

export function clientIdFor(mcpUrl) {
  return new URL(CLIENT_METADATA_PATH, mcpUrl).href;
}

export function serverFor(mcpUrl) {
  return Object.freeze({ mcpUrl, clientId: clientIdFor(mcpUrl) });
}

export const KEYCHAIN_SERVICE = "flowmaps-plugin";

// A before-tool hook's whole wall-clock budget, git and the keychain included.
export const HOOK_BUDGET_MS = 400;
export const STOP_BUDGET_MS = 3000;
export const GIT_TIMEOUT_MS = 300;
export const KEYCHAIN_READ_TIMEOUT_MS = 300;
export const KEYCHAIN_WRITE_TIMEOUT_MS = 5000;
export const HINT_TIMEOUT_MS = 300;
export const REFRESH_TIMEOUT_MS = 10_000;
// The background refresher's own limit, far above a hook's.
export const REFRESHER_DEADLINE_MS = 30_000;
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
// Refresh a little before expiry, so a token never runs out mid-request.
export const EXPIRY_MARGIN_MS = 60 * 1000;

export const SIGN_IN_MESSAGE = "Run `flowmaps login` (or /flowmaps:login) to see flow hints";
export const STOP_NUDGE = "If you worked out something a flow doesn't say, add it with add_agent_step, citing the lines.";

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash ? url.href : null;
  } catch {
    return null;
  }
}

// The plugin's server_url option (for self-hosted or test servers), else production. Only https is accepted.
export function selectServer(env, explicitUrl) {
  const chosen = explicitUrl ?? env.CLAUDE_PLUGIN_OPTION_SERVER_URL;
  if (chosen === undefined || chosen === "") return serverFor(PRODUCTION_MCP_URL);
  const url = httpsUrl(chosen);
  return url ? serverFor(url) : null;
}
