// A minimal MCP Streamable HTTP client: one tools/call, JSON-RPC over POST. Flowmaps' server is stateless, so it needs
// no initialize first, and skipping it saves a round trip on every hook's cold connection.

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

function headersFor({ token }) {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "mcp-protocol-version": PROTOCOL_VERSION,
  };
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

// The text of a tool's answer, or null when the tool reported an error.
function toolText(result) {
  if (!result || result.isError) return null;
  const block = Array.isArray(result.content) ? result.content.find((c) => c?.type === "text") : undefined;
  return typeof block?.text === "string" ? block.text : null;
}

export async function callTool({ url, token, name, args, signal, fetchImpl = fetch }) {
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const { reply } = await request(url, call, { token, signal, fetchImpl });
  return toolText(reply.result);
}
