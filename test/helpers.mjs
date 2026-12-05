// Test helpers: a temporary git repo, a fake Flowmaps server (MCP and sign-in), and a fake keychain.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { KeychainUnavailable } from "../lib/keychain.mjs";

export const SENTINEL = `sentinel-token-${randomBytes(8).toString("hex")}`;

export function tempDir(t, prefix = "fm-plugin-") {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, "-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
}

// A repo with one committed file and the given origin (none when origin is null).
export function makeRepo(t, { origin = "https://github.com/acme/shop.git", files = { "src/orders.ts": numbered(40) } } = {}) {
  const dir = tempDir(t, "fm-repo-");
  git(dir, "init", "-q");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  if (origin) git(dir, "remote", "add", "origin", origin);
  return { dir, commit: git(dir, "rev-parse", "HEAD") };
}

export function numbered(n) {
  return Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sse(res, body) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
}

const sha = (v) => createHash("sha256").update(v).digest("base64url");

// options.hint(args) returns the hint tool's answer object; options.refuse(args) makes it a tool error; options.delayMs,
// options.status, options.sse shape the reply.
export async function fakeServer(t, options = {}) {
  const calls = [];
  const tokens = { access: SENTINEL, refresh: "refresh-1", issued: new Map() };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const body = await readBody(req);
    calls.push({ method: req.method, path: url.pathname, headers: req.headers, body });
    route(url, req, res, body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  function route(url, req, res, body) {
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [`${base}/as`], scopes_supported: ["flows:read"] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server/as") {
      return json(res, 200, {
        issuer: `${base}/as`,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["flows:read", "offline_access"],
        ...(options.issSupported ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    }
    if (url.pathname === "/token") return token(res, new URLSearchParams(body));
    if (url.pathname === "/mcp") return mcp(req, res, body);
    json(res, 404, {});
  }

  function token(res, form) {
    if (form.get("grant_type") === "authorization_code") {
      const issued = tokens.issued.get(form.get("code"));
      const ok = issued && sha(form.get("code_verifier") ?? "") === issued.challenge && form.get("resource") === `${base}/mcp` && form.get("redirect_uri") === issued.redirectUri;
      if (!ok) return json(res, 400, { error: "invalid_grant" });
      return json(res, 200, { access_token: tokens.access, refresh_token: tokens.refresh, token_type: "Bearer", expires_in: 3600 });
    }
    if (form.get("grant_type") === "refresh_token") {
      if (options.refuseRefresh || form.get("refresh_token") !== tokens.refresh) return json(res, 400, { error: "invalid_grant" });
      tokens.refresh = `${tokens.refresh}-next`;
      return json(res, 200, { access_token: tokens.access, refresh_token: tokens.refresh, token_type: "Bearer", expires_in: 3600 });
    }
    json(res, 400, { error: "unsupported_grant_type" });
  }

  async function mcp(req, res, body) {
    if (options.status) return json(res, options.status, { error: "nope" });
    if (req.headers.authorization !== `Bearer ${tokens.access}`) return json(res, 401, { error: "invalid_token" });
    const message = JSON.parse(body);
    if (!("id" in message)) {
      res.writeHead(202);
      return res.end();
    }
    if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
    if (res.destroyed) return;
    const reply = { jsonrpc: "2.0", id: message.id, result: result(message) };
    return options.sse ? sse(res, reply) : json(res, 200, reply);
  }

  function result(message) {
    if (message.method === "initialize") return { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } };
    const args = message.params.arguments;
    // A tool error, as an older server answers an event it doesn't know.
    if (options.refuse?.(args)) return { isError: true, content: [{ type: "text", text: "Invalid arguments" }] };
    const answer = options.hint ? options.hint(args) : { flows: [], stale: false };
    return { content: [{ type: "text", text: JSON.stringify(answer) }] };
  }

  // The sign-in page: remembers the challenge for the code it hands back.
  function authorize(authUrl) {
    const u = new URL(authUrl);
    const code = randomBytes(8).toString("hex");
    tokens.issued.set(code, { challenge: u.searchParams.get("code_challenge"), redirectUri: u.searchParams.get("redirect_uri") });
    return { code, params: u.searchParams };
  }

  return { base, mcpUrl: `${base}/mcp`, calls, tokens, authorize, hintCalls: () => calls.filter((c) => c.path === "/mcp" && c.body.includes('"tools/call"')) };
}

// A server object for the local fake. Only tests build one: the shipped plugin knows just one server.
export function serverFor(mcpUrl) {
  return { mcpUrl, clientId: new URL("/oauth/flowmaps-plugin.json", mcpUrl).href };
}

// An in-memory keychain for in-process tests. options.delayMs slows reads; options.unavailable makes them fail.
export function memoryKeychain(initial = {}, options = {}) {
  const items = new Map(Object.entries(initial));
  const counts = { get: 0, set: 0, remove: 0 };
  return {
    items,
    counts,
    async get(account) {
      counts.get += 1;
      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      if (options.unavailable) throw new KeychainUnavailable("locked");
      return items.get(account) ?? null;
    },
    async set(account, record) {
      counts.set += 1;
      items.set(account, record);
    },
    async remove(account) {
      counts.remove += 1;
      return items.delete(account);
    },
  };
}

export function recordFor(fake, overrides = {}) {
  return { server: fake.mcpUrl, tokenEndpoint: `${fake.base}/token`, access: SENTINEL, refresh: "refresh-1", expiry: Date.now() + 3_600_000, ...overrides };
}

export function signedIn(fake, overrides = {}, options = {}) {
  return memoryKeychain({ [fake.mcpUrl]: recordFor(fake, overrides) }, options);
}

// Loopback http is allowed only because these fakes run on 127.0.0.1.
export const TEST_POLICY = Object.freeze({ hosts: ["127.0.0.1"], allowLoopbackHttp: true });

// Everything a hook needs, pointed at the fake server; the refresher is a spy, never a real process.
export function hookDeps(t, fake, extra = {}) {
  const refreshes = [];
  return {
    env: { CLAUDE_PLUGIN_DATA: tempDir(t, "fm-data-") },
    server: serverFor(fake.mcpUrl),
    keychain: signedIn(fake),
    spawnRefresher: (o) => refreshes.push(o),
    refreshes,
    home: "/nonexistent-home-for-tests",
    ...extra,
  };
}

export function readInput(file, extra = {}, transcriptPath = undefined) {
  const input = { session_id: "session-1", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: file, ...extra } };
  return transcriptPath ? { ...input, transcript_path: transcriptPath } : input;
}
