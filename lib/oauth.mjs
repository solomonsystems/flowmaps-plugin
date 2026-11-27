// Sign-in: OAuth 2.1 authorization code with PKCE (S256), as a public client, back to a loopback port (RFC 8252).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { EXPIRY_MARGIN_MS, LOGIN_TIMEOUT_MS, REFRESH_TIMEOUT_MS } from "./config.mjs";

export class SignInError extends Error {}
// The server refused the refresh token: only signing in again helps.
export class RefusedError extends Error {}

const MAX_JSON_BYTES = 256 * 1024;
const DISCOVERY_TIMEOUT_MS = 10_000;

function isLoopback(url) {
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

// HTTPS everywhere except a loopback address.
function secureUrl(value, what) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SignInError(`${what} isn't a valid address`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopback(url)) return url;
  throw new SignInError(`${what} must use https`);
}

async function readJson(response) {
  const text = await response.text();
  if (text.length > MAX_JSON_BYTES) throw new SignInError("the answer was too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new SignInError("the answer wasn't JSON");
  }
}

async function getJson(url, fetchImpl) {
  const response = await fetchImpl(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  if (!response.ok) return null;
  return readJson(response);
}

async function firstJson(urls, fetchImpl) {
  for (const url of urls) {
    const body = await getJson(url, fetchImpl).catch(() => null);
    if (body) return body;
  }
  return null;
}

// RFC 9728: the resource's own path first, then the root.
function resourceMetadataUrls(mcpUrl) {
  const url = new URL(mcpUrl);
  const suffix = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return [...new Set([`${url.origin}/.well-known/oauth-protected-resource${suffix}`, `${url.origin}/.well-known/oauth-protected-resource`])];
}

// RFC 8414 and OpenID discovery, in the order the MCP authorization spec gives for an issuer with a path.
function authServerMetadataUrls(issuer) {
  const url = new URL(issuer);
  const suffix = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  const urls = [`${url.origin}/.well-known/oauth-authorization-server${suffix}`, `${url.origin}/.well-known/openid-configuration${suffix}`];
  if (suffix) urls.push(`${url.origin}${suffix}/.well-known/openid-configuration`);
  return urls;
}

function checkResource(meta, mcpUrl) {
  if (!meta || typeof meta.resource !== "string") throw new SignInError("Flowmaps didn't say how to sign in");
  if (meta.resource.replace(/\/$/, "") !== mcpUrl.replace(/\/$/, "")) throw new SignInError("Flowmaps' sign-in details name a different server");
  const issuer = Array.isArray(meta.authorization_servers) ? meta.authorization_servers[0] : undefined;
  if (typeof issuer !== "string") throw new SignInError("Flowmaps didn't name its sign-in server");
  return { issuer: secureUrl(issuer, "the sign-in server").href, scopes: stringList(meta.scopes_supported) };
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string" && /^[\x21-\x7e]{1,100}$/.test(v)) : [];
}

function checkAuthServer(meta, issuer) {
  if (!meta) throw new SignInError("the sign-in server didn't describe itself");
  if (typeof meta.issuer !== "string" || meta.issuer.replace(/\/$/, "") !== issuer.replace(/\/$/, "")) throw new SignInError("the sign-in server named a different issuer");
  // OAuth 2.1 and MCP: refuse a server that doesn't advertise S256.
  if (!stringList(meta.code_challenge_methods_supported).includes("S256")) throw new SignInError("the sign-in server doesn't support PKCE");
  return {
    authorizationEndpoint: secureUrl(meta.authorization_endpoint, "the sign-in page").href,
    tokenEndpoint: secureUrl(meta.token_endpoint, "the token endpoint").href,
    scopes: stringList(meta.scopes_supported),
  };
}

export async function discover(server, fetchImpl = fetch) {
  const resource = checkResource(await firstJson(resourceMetadataUrls(server.mcpUrl), fetchImpl), server.mcpUrl);
  const auth = checkAuthServer(await firstJson(authServerMetadataUrls(resource.issuer), fetchImpl), resource.issuer);
  return { ...auth, resourceScopes: resource.scopes };
}

export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// The resource's scopes, plus offline_access when the sign-in server offers it, so the token can be refreshed.
function scopeFor(endpoints) {
  const scopes = [...endpoints.resourceScopes];
  if (endpoints.scopes.includes("offline_access")) scopes.push("offline_access");
  return scopes.join(" ");
}

export function authorizationUrl({ endpoints, server, redirectUri, state, challenge }) {
  const url = new URL(endpoints.authorizationEndpoint);
  const params = {
    response_type: "code",
    client_id: server.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: server.mcpUrl,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const scope = scopeFor(endpoints);
  if (scope) url.searchParams.set("scope", scope);
  return url.href;
}

const PAGE = (message) =>
  `<!doctype html><meta charset="utf-8"><title>Flowmaps</title><body style="font-family:system-ui,sans-serif;margin:48px"><p>${message}</p></body>`;

function answer(res, status, message) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(PAGE(message));
}

// One callback on 127.0.0.1, on a port the OS picks. Only a request with the right state ends the wait.
export function startCallbackServer({ timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  let settle;
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  // Stopped before anyone waits on it (an earlier step failed): not an unhandled rejection.
  result.catch(() => {});
  let expected = null;
  let done = false;
  const server = http.createServer((req, res) => onRequest(req, res));

  function onRequest(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/callback") return answer(res, 404, "Not found.");
    if (!expected || !sameSecret(url.searchParams.get("state") ?? "", expected)) {
      return answer(res, 400, "This sign-in link doesn't match the one Flowmaps started. Run the sign-in again.");
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (error || !code) {
      answer(res, 400, "Sign-in didn't finish. You can close this tab and try again.");
      return finish(new SignInError("sign-in was cancelled or refused"));
    }
    answer(res, 200, "Signed in to Flowmaps. You can close this tab.");
    finish(null, code);
  }

  function finish(error, code) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    server.close();
    if (error) settle.reject(error);
    else settle.resolve(code);
  }

  const timer = setTimeout(() => finish(new SignInError("sign-in timed out")), timeoutMs);
  timer.unref();
  const ready = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}/callback`));
  });
  return {
    ready,
    expect(state) {
      expected = state;
    },
    code: result,
    close: () => finish(new SignInError("sign-in stopped")),
  };
}

function expiryFrom(body, now) {
  const seconds = Number(body.expires_in);
  const life = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86_400) : 3600;
  return now + life * 1000;
}

function recordFrom(body, { server, tokenEndpoint, previousRefresh, now }) {
  if (typeof body.access_token !== "string" || body.access_token === "") throw new SignInError("the sign-in server sent no token");
  if (body.token_type && String(body.token_type).toLowerCase() !== "bearer") throw new SignInError("the sign-in server sent an unexpected token type");
  return {
    server: server.mcpUrl,
    tokenEndpoint,
    access: body.access_token,
    refresh: typeof body.refresh_token === "string" ? body.refresh_token : previousRefresh,
    expiry: expiryFrom(body, now),
  };
}

async function postForm(url, fields, { fetchImpl, timeoutMs }) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await readJson(response).catch(() => ({}));
  return { status: response.status, ok: response.ok, body };
}

export async function exchangeCode({ server, endpoints, code, verifier, redirectUri, fetchImpl = fetch, now = Date.now() }) {
  const fields = { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: server.clientId, code_verifier: verifier, resource: server.mcpUrl };
  const r = await postForm(endpoints.tokenEndpoint, fields, { fetchImpl, timeoutMs: DISCOVERY_TIMEOUT_MS });
  if (!r.ok) throw new SignInError("the sign-in server refused the sign-in");
  return recordFrom(r.body, { server, tokenEndpoint: endpoints.tokenEndpoint, now });
}

// invalid_grant and friends mean the sign-in was revoked or ran out; anything else (a timeout, a 5xx) may pass.
export async function refreshRecord({ server, record, fetchImpl = fetch, now = Date.now(), timeoutMs = REFRESH_TIMEOUT_MS }) {
  if (!record.refresh) throw new RefusedError("no refresh token");
  const fields = { grant_type: "refresh_token", refresh_token: record.refresh, client_id: server.clientId, resource: server.mcpUrl };
  const r = await postForm(record.tokenEndpoint, fields, { fetchImpl, timeoutMs });
  if (r.status === 400 || r.status === 401) throw new RefusedError("refresh refused");
  if (!r.ok) throw new Error("refresh failed");
  return recordFrom(r.body, { server, tokenEndpoint: record.tokenEndpoint, previousRefresh: record.refresh, now });
}

export function isFresh(record, now = Date.now()) {
  return typeof record?.access === "string" && Number(record.expiry) - EXPIRY_MARGIN_MS > now;
}

function sameRecord(a, b) {
  return a?.access === b?.access && a?.refresh === b?.refresh;
}

// The record must belong to this server and point its refreshes at an address we can trust.
function usableRecord(record, server) {
  if (!record || record.server !== server.mcpUrl || typeof record.access !== "string") return null;
  try {
    secureUrl(record.tokenEndpoint, "the token endpoint");
  } catch {
    return null;
  }
  return record;
}

// An access token for a hook: { token } when signed in, { signedOut: true } when only signing in again helps,
// {} when it can't tell (the network), so the hook stays quiet without nagging.
export async function accessToken({ server, keychain, fetchImpl = fetch, now = Date.now() }) {
  const record = usableRecord(await keychain.get(server.mcpUrl), server);
  if (!record) return { signedOut: true };
  if (isFresh(record, now)) return { token: record.access };
  return refreshAndStore({ server, keychain, record, fetchImpl, now });
}

async function refreshAndStore({ server, keychain, record, fetchImpl, now }) {
  try {
    const next = await refreshRecord({ server, record, fetchImpl, now });
    await keychain.set(server.mcpUrl, next);
    return { token: next.access };
  } catch (error) {
    if (!(error instanceof RefusedError)) return {};
    return afterRefusal({ server, keychain, record, now });
  }
}

// Another hook may have refreshed (and rotated the refresh token) at the same moment: use its record if so.
async function afterRefusal({ server, keychain, record, now }) {
  const current = usableRecord(await keychain.get(server.mcpUrl), server);
  if (current && !sameRecord(current, record) && isFresh(current, now)) return { token: current.access };
  if (current && sameRecord(current, record)) await keychain.remove(server.mcpUrl);
  return { signedOut: true };
}

// A 401 on a token that looked fresh: it was revoked or cut short, so try one refresh now for the next hook.
export async function afterUnauthorized({ server, keychain, fetchImpl = fetch, now = Date.now() }) {
  const record = usableRecord(await keychain.get(server.mcpUrl), server);
  if (!record) return { signedOut: true };
  return refreshAndStore({ server, keychain, record, fetchImpl, now });
}
