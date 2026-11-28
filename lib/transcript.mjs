// What a session did, read from Claude Code's transcript (JSON lines) on this machine.
import { open } from "node:fs/promises";
import path from "node:path";
import { shellReads } from "./shell.mjs";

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

// Each tool use with the cwd its entry ran in, which a shell read's relative paths need.
function toolUses(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  const content = entry?.message?.content;
  if (entry?.type !== "assistant" || !Array.isArray(content)) return [];
  return content.filter((block) => block?.type === "tool_use" && typeof block.name === "string").map((block) => ({ ...block, cwd: entry.cwd }));
}

const isCode = (file) => typeof file === "string" && CODE_EXTENSIONS.has(path.extname(file).toLowerCase());

// The code files a tool use read or changed: a file tool's own file, or those a plain shell read (cat, sed -n …) names.
function codeFilesOf(use) {
  if (FILE_TOOLS.has(use.name)) {
    const file = use.input?.file_path ?? use.input?.notebook_path;
    return isCode(file) ? [file] : [];
  }
  if (use.name === "Bash") return shellReads(use.input?.command, use.cwd).map((r) => r.file).filter(isCode);
  return [];
}

// MCP tools arrive as mcp__<server>__<tool>, so any server's add_agent_step counts.
function isAddAgentStep(name) {
  return name === "add_agent_step" || name.endsWith("__add_agent_step");
}

async function transcriptUses(transcriptPath) {
  if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)) return [];
  const text = await tail(transcriptPath).catch(() => "");
  return text.split("\n").flatMap(toolUses);
}

// The tool use a before-tool hook is about, which the transcript may not hold yet.
export function currentUse(input) {
  if (typeof input?.tool_name !== "string") return [];
  return [{ name: input.tool_name, input: input.tool_input, cwd: input.cwd }];
}

export async function sessionWork(transcriptPath, extraUses = []) {
  // codeFiles: how many distinct code files the session read or changed; touchedCode: any.
  const work = { touchedCode: false, codeFiles: 0, addedAgentStep: false };
  const files = new Set();
  for (const use of [...(await transcriptUses(transcriptPath)), ...extraUses]) {
    for (const file of codeFilesOf(use)) files.add(file);
    if (isAddAgentStep(use.name)) work.addedAgentStep = true;
  }
  work.codeFiles = files.size;
  work.touchedCode = files.size > 0;
  return work;
}
