// The lines a Read or an edit touches, as Flowmaps takes them: "12" or "10-20", comma-separated.
import { readFile, stat } from "node:fs/promises";

// Read shows this many lines when it is given an offset and no limit.
const READ_DEFAULT_LIMIT = 2000;
const MAX_RANGES = 20;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function range(start, end) {
  return start === end ? `${start}` : `${start}-${end}`;
}

// A Read with neither offset nor limit reads the whole file, which is no lines at all.
export function readLines(toolInput) {
  const offset = positiveInt(toolInput?.offset);
  const limit = positiveInt(toolInput?.limit);
  if (offset === undefined && limit === undefined) return undefined;
  const start = offset ?? 1;
  return range(start, start + (limit ?? READ_DEFAULT_LIMIT) - 1);
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function countNewlines(text) {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) n += 1;
  }
  return n;
}

function occurrences(text, needle, all) {
  const found = [];
  let at = text.indexOf(needle);
  while (at !== -1 && found.length < MAX_RANGES) {
    found.push(at);
    if (!all) break;
    at = text.indexOf(needle, at + needle.length);
  }
  return found;
}

function rangesFor(text, edit) {
  const needle = edit?.old_string;
  if (typeof needle !== "string" || needle === "") return [];
  const span = countNewlines(needle);
  return occurrences(text, needle, edit.replace_all === true).map((at) => {
    const start = lineAt(text, at);
    return range(start, start + span);
  });
}

function editsOf(toolName, toolInput) {
  if (toolName === "Edit") return [toolInput];
  if (toolName === "MultiEdit" && Array.isArray(toolInput?.edits)) return toolInput.edits;
  return [];
}

async function smallFileText(realFile) {
  try {
    const info = await stat(realFile);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return await readFile(realFile, "utf8");
  } catch {
    return null;
  }
}

// The lines an edit replaces, found in the file as it is now. Read locally to number them; never sent.
// Undefined (the whole file) for a Write, a new file, or text that isn't found.
export async function editLines(toolName, toolInput, realFile) {
  const edits = editsOf(toolName, toolInput);
  if (edits.length === 0) return undefined;
  const text = await smallFileText(realFile);
  if (text === null) return undefined;
  const ranges = [...new Set(edits.flatMap((edit) => rangesFor(text, edit)))].slice(0, MAX_RANGES);
  return ranges.length > 0 ? ranges.join(",") : undefined;
}
