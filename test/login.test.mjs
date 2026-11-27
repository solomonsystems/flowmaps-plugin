import assert from "node:assert/strict";
import test from "node:test";
import { clientIdFor, selectServer, SERVERS } from "../lib/config.mjs";
import { login } from "../lib/login.mjs";
import { discover, startCallbackServer } from "../lib/oauth.mjs";
import { fakeServer, memoryKeychain, SENTINEL } from "./helpers.mjs";

function testServer(fake) {
  return { name: "test", mcpUrl: fake.mcpUrl, clientId: clientIdFor(fake.mcpUrl) };
}

// A browser that first follows a forged link (wrong state), then the real one.
function browser(fake, seen) {
  return (url) => {
    const { code, params } = fake.authorize(url);
    seen.params = params;
    const redirect = params.get("redirect_uri");
    (async () => {
      const forged = await fetch(`${redirect}?code=${code}&state=forged`);
      seen.forgedStatus = forged.status;
      await fetch(`${redirect}?code=${code}&state=${params.get("state")}`);
    })();
    return true;
  };
}

test("login: discovery, PKCE S256 to a loopback port, state checked, token saved only to the keychain", async (t) => {
  const fake = await fakeServer(t);
  const keychain = memoryKeychain();
  const said = [];
  const seen = {};
  await login({ server: testServer(fake), keychain, say: (s) => said.push(s), open: browser(fake, seen) });
  assert.equal(seen.forgedStatus, 400);
  assert.equal(seen.params.get("code_challenge_method"), "S256");
  assert.equal(seen.params.get("client_id"), `${fake.base}/oauth/flowmaps-plugin.json`);
  assert.equal(seen.params.get("resource"), fake.mcpUrl);
  assert.equal(seen.params.get("scope"), "flows:read offline_access");
  assert.match(seen.params.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const record = keychain.items.get(fake.mcpUrl);
  assert.equal(record.access, SENTINEL);
  assert.equal(record.refresh, "refresh-1");
  assert.equal(record.tokenEndpoint, `${fake.base}/token`);
  assert.ok(record.expiry > Date.now());
  assert.ok(!said.join("\n").includes(SENTINEL));
});

test("discovery refuses metadata naming another server or lacking S256", async (t) => {
  const fake = await fakeServer(t);
  await assert.rejects(discover({ mcpUrl: `${fake.base}/other` }), /sign/);
  const noPkce = (url, init) => {
    if (String(url).includes("oauth-authorization-server")) {
      return Promise.resolve(Response.json({ issuer: `${fake.base}/as`, authorization_endpoint: `${fake.base}/a`, token_endpoint: `${fake.base}/t` }));
    }
    return fetch(url, init);
  };
  await assert.rejects(discover(testServer(fake), noPkce), /PKCE/);
});

test("the callback server times out and ignores other paths", async () => {
  const callback = startCallbackServer({ timeoutMs: 200 });
  const url = await callback.ready;
  callback.expect("s");
  assert.equal((await fetch(url.replace("/callback", "/other"))).status, 404);
  await assert.rejects(callback.code, /timed out/);
});

test("the client id is the MCP origin's /oauth/flowmaps-plugin.json", () => {
  assert.equal(SERVERS.production.clientId, "https://mcp.flowmaps.ai/oauth/flowmaps-plugin.json");
  assert.equal(SERVERS.staging.clientId, "https://staging.mcp.flowmaps.ai/oauth/flowmaps-plugin.json");
});

test("server choice: production by default, staging by name or option, unknown names pick nothing", () => {
  assert.equal(selectServer({}), SERVERS.production);
  assert.equal(selectServer({ FLOWMAPS_SERVER: "staging" }), SERVERS.staging);
  assert.equal(selectServer({ CLAUDE_PLUGIN_OPTION_SERVER_URL: "https://staging.mcp.flowmaps.ai/mcp" }), SERVERS.staging);
  assert.equal(selectServer({ CLAUDE_PLUGIN_OPTION_SERVER_URL: "https://evil.example/mcp" }), null);
  assert.equal(selectServer({ FLOWMAPS_SERVER: "constructor" }), null);
  assert.equal(selectServer({}, "staging"), SERVERS.staging);
  // The test address is honoured only inside node --test.
  assert.equal(selectServer({ FLOWMAPS_TEST_MCP_URL: "http://127.0.0.1:1/mcp" }), SERVERS.production);
});
