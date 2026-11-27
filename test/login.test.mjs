import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as config from "../lib/config.mjs";
import { AUTH_POLICY, DECLARED_HOSTS, SERVER } from "../lib/config.mjs";
import { login } from "../lib/login.mjs";
import { checkedUrl, discover, startCallbackServer } from "../lib/oauth.mjs";
import { fakeServer, memoryKeychain, SENTINEL, serverFor, TEST_POLICY } from "./helpers.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// A browser that first follows a forged link (wrong state), then the real one, with iss as given.
function browser(fake, seen, iss) {
  return (url) => {
    const { code, params } = fake.authorize(url);
    seen.params = params;
    const redirect = params.get("redirect_uri");
    const issParam = iss === undefined ? "" : `&iss=${encodeURIComponent(iss)}`;
    (async () => {
      seen.forgedStatus = (await fetch(`${redirect}?code=${code}&state=forged`)).status;
      seen.realStatus = (await fetch(`${redirect}?code=${code}&state=${params.get("state")}${issParam}`)).status;
    })();
    return true;
  };
}

async function signIn(fake, { iss } = {}) {
  const keychain = memoryKeychain();
  const said = [];
  const seen = {};
  const run = login({ server: serverFor(fake.mcpUrl), keychain, say: (s) => said.push(s), open: browser(fake, seen, iss), policy: TEST_POLICY });
  return { run, keychain, said, seen };
}

test("login: discovery, PKCE S256 to a loopback port, state checked, token saved only to the keychain", async (t) => {
  const fake = await fakeServer(t);
  const { run, keychain, said, seen } = await signIn(fake, { iss: `${fake.base}/as` });
  await run;
  assert.equal(seen.forgedStatus, 400);
  assert.equal(seen.params.get("code_challenge_method"), "S256");
  assert.equal(seen.params.get("client_id"), `${fake.base}/oauth/flowmaps-plugin.json`);
  assert.equal(seen.params.get("resource"), fake.mcpUrl);
  assert.equal(seen.params.get("scope"), "flows:read offline_access");
  assert.match(seen.params.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const record = keychain.items.get(fake.mcpUrl);
  assert.equal(record.access, SENTINEL);
  assert.equal(record.tokenEndpoint, `${fake.base}/token`);
  assert.ok(!said.join("\n").includes(SENTINEL));
});

test("RFC 9207: an iss naming another issuer is refused; a missing one is refused when the server promises it", async (t) => {
  const fake = await fakeServer(t);
  const wrong = await signIn(fake, { iss: "https://evil.example/as" });
  await assert.rejects(wrong.run, /different issuer/);
  assert.equal(wrong.keychain.items.size, 0);

  const promising = await fakeServer(t, { issSupported: true });
  const missing = await signIn(promising);
  await assert.rejects(missing.run, /different issuer/);
});

test("sign-in addresses must be https on a declared host", async (t) => {
  assert.throws(() => checkedUrl("https://evil.example/token", "x"), /doesn't trust/);
  assert.throws(() => checkedUrl("http://api.descope.com/token", "x"), /https/);
  assert.throws(() => checkedUrl("http://127.0.0.1:9/token", "x"), /https/);
  assert.equal(checkedUrl("https://api.descope.com/oauth2/v1/apps/token", "x").hostname, "api.descope.com");
  const fake = await fakeServer(t);
  await assert.rejects(discover(serverFor(fake.mcpUrl)), /https|trust/);
});

test("discovery refuses metadata naming another server or lacking S256", async (t) => {
  const fake = await fakeServer(t);
  await assert.rejects(discover(serverFor(`${fake.base}/other`), { policy: TEST_POLICY }), /sign/);
  const noPkce = (url, init) => {
    if (String(url).includes("oauth-authorization-server")) {
      return Promise.resolve(Response.json({ issuer: `${fake.base}/as`, authorization_endpoint: `${fake.base}/a`, token_endpoint: `${fake.base}/t` }));
    }
    return fetch(url, init);
  };
  await assert.rejects(discover(serverFor(fake.mcpUrl), { fetchImpl: noPkce, policy: TEST_POLICY }), /PKCE/);
});

test("the callback server times out and ignores other paths", async () => {
  const callback = startCallbackServer({ timeoutMs: 200 });
  const url = await callback.ready;
  callback.expect({ state: "s", issuer: "https://api.descope.com/x", issRequired: false });
  assert.equal((await fetch(url.replace("/callback", "/other"))).status, 404);
  await assert.rejects(callback.code, /timed out/);
});

test("the only server is production: no option, no flag, nothing that builds another", () => {
  assert.deepEqual({ ...SERVER }, { mcpUrl: "https://mcp.flowmaps.ai/mcp", clientId: "https://mcp.flowmaps.ai/oauth/flowmaps-plugin.json" });
  assert.ok(Object.isFrozen(SERVER));
  const servers = Object.values(config).filter((v) => v && typeof v === "object" && "mcpUrl" in v);
  assert.deepEqual(servers, [SERVER]);
  assert.deepEqual(Object.keys(config).filter((k) => typeof config[k] === "function"), []);
  const manifest = JSON.parse(readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.userConfig, undefined);
  const mcp = JSON.parse(readFileSync(path.join(ROOT, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.flowmaps.url, SERVER.mcpUrl);
  assert.equal(JSON.parse(readFileSync(path.join(ROOT, "mcp.json"), "utf8")).mcpServers.flowmaps.url, SERVER.mcpUrl);
  for (const dir of ["lib", "bin"]) {
    for (const name of readdirSync(path.join(ROOT, dir))) {
      assert.doesNotMatch(readFileSync(path.join(ROOT, dir, name), "utf8"), /CLAUDE_PLUGIN_OPTION|user_config|server-url|server_url/, name);
    }
  }
});

test("shipped settings: declared hosts match plugin.json, no test switches, no staging, exact login approval", () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  assert.deepEqual(manifest.network.hosts, [...DECLARED_HOSTS]);
  assert.equal(AUTH_POLICY.allowLoopbackHttp, false);
  const command = readFileSync(path.join(ROOT, "commands", "login.md"), "utf8");
  assert.match(command, /^allowed-tools: Bash\(flowmaps login\)$/m);
  assert.doesNotMatch(command, /\*/);
  for (const dir of ["lib", "bin"]) {
    for (const name of readdirSync(path.join(ROOT, dir))) {
      const file = path.join(ROOT, dir, name);
      assert.doesNotMatch(readFileSync(file, "utf8"), /NODE_TEST_CONTEXT|FLOWMAPS_TEST|staging/i, file);
    }
  }
  for (const file of ["README.md", "SECURITY.md", ".mcp.json", "mcp.json", "plugin.json", ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json"]) {
    assert.doesNotMatch(readFileSync(path.join(ROOT, file), "utf8"), /staging/i, file);
  }
});
