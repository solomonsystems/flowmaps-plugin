// The files a plain shell read names, so a Bash read gets the hints a Read would. Nothing here runs anything: the
// command is only split into words. Any shape it can't read plainly (substitution, variables, globs, backslashes,
// unbalanced quotes) names no files, and the hook stays silent.
import os from "node:os";
import path from "node:path";

// At most this many files per command; the hook asks about the first one not yet read in the session.
export const MAX_SHELL_FILES = 3;
const MAX_COMMAND = 4000;
const READERS = new Set(["cat", "nl", "less", "more"]);
const SED_RANGE = /^(\d{1,9})(?:,(\d{1,9}))?p$/;
const COUNT = /^\d{1,9}$/;
const UNSAFE = /[`\\]|\$\(|<\(|>\(/;
const GLOB_OR_VAR = /[*?[\]{}$~]/;
const OPERATORS = new Set(["&&", "||", ";", "|", "&"]);

// Words and operators, or null when the command isn't plain: unbalanced quotes, or $ or ` inside double quotes.
export function words(command) {
  const out = [];
  let word = null;
  let i = 0;
  const push = () => {
    if (word !== null) out.push(word);
    word = null;
  };
  while (i < command.length) {
    const c = command[i];
    if (c === " " || c === "\t") {
      push();
      i += 1;
    } else if (c === "\n") {
      push();
      out.push({ op: ";" });
      i += 1;
    } else if (c === "'" || c === '"') {
      const end = command.indexOf(c, i + 1);
      if (end < 0) return null;
      const inner = command.slice(i + 1, end);
      if (c === '"' && /[$`]/.test(inner)) return null;
      word = (word ?? "") + inner;
      i = end + 1;
    } else if ("&|;".includes(c)) {
      push();
      const two = command.slice(i, i + 2);
      const op = OPERATORS.has(two) ? two : c;
      out.push({ op });
      i += op.length;
    } else {
      word = (word ?? "") + c;
      i += 1;
    }
  }
  push();
  return out;
}

// Commands split at operators, each a list of plain words with redirections dropped.
function commands(list) {
  const out = [[]];
  for (let i = 0; i < list.length; i += 1) {
    const w = list[i];
    if (typeof w === "object") {
      out.push([]);
      continue;
    }
    // "> file", "2>&1", ">/dev/null", "< in": a bare operator takes the next word with it.
    if (/^\d*[<>]/.test(w)) {
      if (/^\d*[<>]{1,2}&?$/.test(w)) i += 1;
      continue;
    }
    out.at(-1).push(w);
  }
  return out.filter((c) => c.length);
}

function home(word, homeDir) {
  return word === "~" ? homeDir : word.startsWith("~/") ? path.join(homeDir, word.slice(2)) : word;
}

// A word as a path, or null for an option, a glob, a variable or a control character.
function pathWord(word, cwd, homeDir) {
  const w = home(word, homeDir);
  if (!w || w.startsWith("-") || GLOB_OR_VAR.test(w) || /[\u0000-\u001f\u007f]/.test(w)) return null;
  return path.resolve(cwd, w);
}

function lineRange(start, end) {
  return start === end ? `${start}` : `${start}-${end}`;
}

// head: "-n 40", "-n40", "-40" or "--lines=40" read lines 1 to 40; a byte count reads no lines in particular.
function headRead(args) {
  const files = [];
  let lines;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "-n" && COUNT.test(args[i + 1] ?? "")) lines = Number(args[(i += 1)]);
    else if (/^-n\d{1,9}$/.test(a)) lines = Number(a.slice(2));
    else if (/^-\d{1,9}$/.test(a)) lines = Number(a.slice(1));
    else if (/^--lines=\d{1,9}$/.test(a)) lines = Number(a.slice(8));
    else if (a === "-c") i += 1;
    else files.push(a);
  }
  return { files, lines: lines > 0 ? lineRange(1, lines) : undefined };
}

// tail: whole files, since how long a file is isn't known here.
function tailRead(args) {
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-n" || args[i] === "-c") i += 1;
    else files.push(args[i]);
  }
  return { files };
}

// sed -n 'A,Bp' files: lines A to B. Any other sed (an edit, a script, -i) is no read.
function sedRead(args) {
  if (!args.includes("-n") || args.some((a) => a.startsWith("-i") || a === "--in-place" || a === "-f")) return null;
  const rest = args.filter((a) => a !== "-n" && a !== "-e");
  const script = rest.find((a) => SED_RANGE.test(a));
  if (!script) return null;
  const [, a, b] = SED_RANGE.exec(script);
  const start = Number(a);
  const end = Number(b ?? a);
  if (start < 1 || end < start) return null;
  return { files: rest.filter((x) => x !== script), lines: lineRange(start, end) };
}

function readOf(name, args) {
  if (READERS.has(name)) return { files: args };
  if (name === "head") return headRead(args);
  if (name === "tail") return tailRead(args);
  if (name === "sed") return sedRead(args);
  return null;
}

// [{ file, lines? }] for the files plain read commands name, resolved against the hook's cwd and any plain cd before
// them; [] for anything else.
export function shellReads(command, cwd, { homeDir = os.homedir() } = {}) {
  if (typeof command !== "string" || command.length > MAX_COMMAND || UNSAFE.test(command)) return [];
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return [];
  const list = words(command);
  if (!list) return [];
  let dir = cwd;
  const out = [];
  for (const [name, ...args] of commands(list)) {
    if (name === "cd") {
      const to = args.length === 1 ? pathWord(args[0], dir, homeDir) : null;
      if (!to) return out;
      dir = to;
      continue;
    }
    const read = readOf(name, args);
    if (!read) continue;
    for (const word of read.files) {
      const file = pathWord(word, dir, homeDir);
      if (file && out.length < MAX_SHELL_FILES) out.push(read.lines ? { file, lines: read.lines } : { file });
    }
  }
  return out;
}
