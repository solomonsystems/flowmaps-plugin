// What a session did, read from Claude Code's transcript (JSON lines) on this machine.
import { open } from "node:fs/promises";
import path from "node:path";

// The tail is enough to see a session's work; a huge transcript isn't read whole inside a hook's timeout.
const MAX_BYTES = 20 * 1024 * 1024;
const FILE_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"]);
const CODE_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cs", ".cts", ".dart", ".ex", ".exs", ".go", ".h", ".hpp", ".java", ".js", ".jsx", ".kt", ".kts",
  ".lua", ".m", ".mjs", ".cjs", ".mts", ".php", ".proto", ".py", ".rb", ".rs", ".scala", ".sql", ".svelte", ".swift", ".ts",
  ".tsx", ".vue", ".graphql", ".gql",
]);

async function tail(file) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, MAX_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

function toolUses(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  const content = entry?.message?.content;
  if (entry?.type !== "assistant" || !Array.isArray(content)) return [];
  return content.filter((block) => block?.type === "tool_use" && typeof block.name === "string");
}

function isCodeFile(input) {
  const file = input?.file_path ?? input?.notebook_path;
  return typeof file === "string" && CODE_EXTENSIONS.has(path.extname(file).toLowerCase());
}

// MCP tools arrive as mcp__<server>__<tool>, so any server's add_agent_step counts.
function isAddAgentStep(name) {
  return name === "add_agent_step" || name.endsWith("__add_agent_step");
}

export async function sessionWork(transcriptPath) {
  const work = { touchedCode: false, addedAgentStep: false };
  if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)) return work;
  const text = await tail(transcriptPath);
  for (const line of text.split("\n")) {
    for (const use of toolUses(line)) {
      if (FILE_TOOLS.has(use.name) && isCodeFile(use.input)) work.touchedCode = true;
      if (isAddAgentStep(use.name)) work.addedAgentStep = true;
    }
  }
  return work;
}
