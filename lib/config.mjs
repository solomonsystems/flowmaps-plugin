// Every address and fixed setting the plugin uses, in one place.

export const VERSION = "0.1.3";
export const PRODUCTION_MCP_URL = "https://mcp.flowmaps.ai/mcp";

// Sign-in and token addresses must be on these hosts (plugin.json's network.hosts says the same).
export const DECLARED_HOSTS = Object.freeze(["mcp.flowmaps.ai", "api.descope.com"]);
export const AUTH_POLICY = Object.freeze({ hosts: DECLARED_HOSTS, allowLoopbackHttp: false });

// The one server this plugin talks to, and its Client ID Metadata Document, which Flowmaps serves on the MCP
// server's own origin. There is no setting to change it: hooks send repo names and paths, so only Flowmaps gets them.
export const SERVER = Object.freeze({
  mcpUrl: PRODUCTION_MCP_URL,
  clientId: new URL("/oauth/flowmaps-plugin.json", PRODUCTION_MCP_URL).href,
});

export const KEYCHAIN_SERVICE = "flowmaps-plugin";

// A before-tool hook's whole wall-clock budget, git and the keychain included. Every hook is a new process, so the hint
// always opens a new connection: about 0.4 to 0.75 s from the US west coast, more from farther away.
export const HOOK_BUDGET_MS = 1500;
export const STOP_BUDGET_MS = 3000;
// Once per session, and usually after a token refresh: room for both.
export const SESSION_BUDGET_MS = 3000;
export const GIT_TIMEOUT_MS = 300;
export const KEYCHAIN_READ_TIMEOUT_MS = 300;
export const KEYCHAIN_WRITE_TIMEOUT_MS = 5000;
export const HINT_TIMEOUT_MS = 1300;
// A first session in a repo asks what changed in the last week.
export const SESSION_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const REFRESH_TIMEOUT_MS = 10_000;
// The background refresher's own limit, far above a hook's.
export const REFRESHER_DEADLINE_MS = 30_000;
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
// Refresh a little before expiry, so a token never runs out mid-request.
export const EXPIRY_MARGIN_MS = 60 * 1000;

export const SIGN_IN_MESSAGE = "Run `flowmaps login` (or /flowmaps:login) to see flow hints";
// The end-of-task nudge needs a session that read or changed at least this many code files (measured: a one-file edit's
// nudge added about 40% to its cost and produced nothing).
export const NUDGE_MIN_CODE_FILES = 3;
export const STOP_NUDGE = "If you worked out something a flow doesn't say, add it with add_agent_step, citing the lines.";
