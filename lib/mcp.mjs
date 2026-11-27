// A minimal MCP Streamable HTTP client: initialize, then one tools/call. JSON-RPC over POST.
import { VERSION } from "./config.mjs";

const PROTOCOL_VERSION = "2025-06-18";
const MAX_BYTES = 512 * 1024;

export class UnauthorizedError extends Error {}

async function readCapped(response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("answer too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// A streamed answer is server-sent events; the message we want is the data line that carries our id.
function fromEventStream(text, id) {
  const events = text.split(/\r?\n\r?\n/);
  for (const event of events) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    const message = JSON.parse(data);
    if (message?.id === id) return message;
  }
  throw new Error("no answer in the stream");
}

function headersFor({ token, sessionId, protocolVersion }) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  return headers;
}

async function post(url, message, context) {
  const response = await context.fetchImpl(url, {
    method: "POST",
    headers: headersFor(context),
    body: JSON.stringify(message),
    signal: context.signal,
    redirect: "error",
  });
  if (response.status === 401) throw new UnauthorizedError("unauthorized");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function request(url, message, context) {
  const response = await post(url, message, context);
  const text = await readCapped(response);
  const type = response.headers.get("content-type") ?? "";
  const reply = type.includes("text/event-stream") ? fromEventStream(text, message.id) : JSON.parse(text);
  if (reply?.error) throw new Error("the server refused the call");
  return { reply, response };
}

async function notify(url, message, context) {
  const response = await post(url, message, context);
  await response.body?.cancel();
}

// The text of a tool's answer, or null when the tool reported an error.
function toolText(result) {
  if (!result || result.isError) return null;
  const block = Array.isArray(result.content) ? result.content.find((c) => c?.type === "text") : undefined;
  return typeof block?.text === "string" ? block.text : null;
}

export async function callTool({ url, token, name, args, signal, fetchImpl = fetch }) {
  const context = { token, signal, fetchImpl };
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "flowmaps-plugin", version: VERSION } } };
  const { reply, response } = await request(url, init, context);
  context.sessionId = response.headers.get("mcp-session-id") ?? undefined;
  context.protocolVersion = typeof reply.result?.protocolVersion === "string" ? reply.result.protocolVersion : PROTOCOL_VERSION;
  const initialized = notify(url, { jsonrpc: "2.0", method: "notifications/initialized" }, context);
  const call = request(url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, context);
  const [, answer] = await Promise.all([initialized, call]);
  return toolText(answer.reply.result);
}
