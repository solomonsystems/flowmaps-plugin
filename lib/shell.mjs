// The files a plain shell read names, so a Bash read gets the hints a Read would. Nothing here runs anything: the
// command is only split into words. Any shape it can't read plainly (substitution, variables, globs, backslashes,
// unbalanced quotes) names no files, and the hook stays silent.
import os from "node:os";
import path from "node:path";
import { topCommands } from "./command-lexer.mjs";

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

// A push or a PR create is read from each top-level command's leading plain words: Claude Code writes commit messages
// and PR bodies as "$(cat <<'EOF' …)", which the lexer steps over whole. A command the lexer can't read is read only up
// to its first quote, substitution, variable, backslash, heredoc, subshell or comment. Nothing here runs anything.
const LEADING_STOP = /['"`$\\(){}]|<<|(?:^|\s)#/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Words that can open a command without being it: `for …; do git push; done`, `if git push; then …`.
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "time"]);
const REDIRECTION = /^(?:\d*|&)[<>]/;
const BARE_REDIRECTION = /^(?:\d*|&)[<>]{1,2}&?$/;
// git's own options before the subcommand that keep the repo where it is; any other option is no match.
const GIT_FLAGS = new Set(["--no-pager", "-P", "--no-optional-locks", "--no-replace-objects", "--literal-pathspecs"]);

const isPlain = (word) => typeof word === "string";

// Environment prefixes (FOO=1 git push) and opening keywords are skipped; the prefixes are never passed on.
function commandWords(words) {
  const start = words.findIndex((w) => !isPlain(w) || !(ASSIGNMENT.test(w) || KEYWORDS.has(w)));
  return start < 0 ? [] : words.slice(start);
}

// Redirections dropped: a bare operator takes the next word with it.
function withoutRedirections(words) {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (isPlain(w) && REDIRECTION.test(w)) {
      if (BARE_REDIRECTION.test(w)) i += 1;
      continue;
    }
    out.push(w);
  }
  return out;
}

function leadingWords(command) {
  const stop = command.search(LEADING_STOP);
  const prefix = stop < 0 ? command : command.slice(0, stop);
  return prefix.length > MAX_COMMAND ? null : words(prefix);
}

function commandList(command) {
  const lexed = topCommands(command);
  if (lexed) return lexed.map(withoutRedirections);
  const list = leadingWords(command);
  return list ? commands(list) : [];
}

// The folder a git command runs in after its own options, and the words after them; null for an option that moves the
// repo (--git-dir, --work-tree) or one it doesn't know.
function gitCommand(args, dir, homeDir) {
  let here = dir;
  let i = 0;
  while (i < args.length && isPlain(args[i]) && args[i].startsWith("-")) {
    if (args[i] === "-C") {
      here = isPlain(args[i + 1]) ? pathWord(args[i + 1], here, homeDir) : null;
      if (!here) return null;
      i += 2;
    } else if (args[i] === "-c") {
      i += 2;
    } else if (GIT_FLAGS.has(args[i])) {
      i += 1;
    } else {
      return null;
    }
  }
  return { dir: here, rest: args.slice(i) };
}

// Pushes that put no new work on the remote, or only show help: a dry run, a delete, tags only. A bundled short option
// (-nu) counts by its letters. Words after -- are refspecs.
const NO_WORK_PUSH = new Set(["--dry-run", "--help", "--delete", "--tags"]);
const NO_WORK_PUSH_LETTERS = /^-[A-Za-z]*[ndh][A-Za-z]*$/;
const NO_PR = new Set(["--help", "-h", "--dry-run"]);
// gh pr create --web pushes, then leaves the pull request to the browser: a push, with no pull request known yet.
const WEB = new Set(["--web", "-w"]);

function optionsOf(args) {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).filter(isPlain);
}

function ghPush(args, dir) {
  if (args[0] !== "pr" || args[1] !== "create") return null;
  const options = optionsOf(args.slice(2));
  if (options.some((a) => NO_PR.has(a))) return null;
  return { kind: options.some((a) => WEB.has(a)) ? "push" : "pr", dir };
}

function gitPush(args, dir, homeDir) {
  const git = gitCommand(args, dir, homeDir);
  if (git?.rest[0] !== "push") return null;
  const options = optionsOf(git.rest.slice(1));
  return options.some((a) => NO_WORK_PUSH.has(a) || NO_WORK_PUSH_LETTERS.test(a)) ? null : { kind: "push", dir: git.dir };
}

function pushOf(name, args, dir, homeDir) {
  if (name === "gh") return ghPush(args, dir);
  return name === "git" ? gitPush(args, dir, homeDir) : null;
}

// { kind: "push" | "pr", dir } for the first top-level `git push` or `gh pr create`, with the folder it runs in (after
// a plain cd or git -C); null for anything else, look-alikes such as `echo git push` included.
export function pushCommand(command, cwd, { homeDir = os.homedir() } = {}) {
  if (typeof command !== "string" || typeof cwd !== "string" || !path.isAbsolute(cwd)) return null;
  let dir = cwd;
  for (const words of commandList(command)) {
    const [name, ...args] = commandWords(words);
    if (name === "cd") {
      dir = args.length === 1 && isPlain(args[0]) ? pathWord(args[0], dir, homeDir) : null;
      if (!dir) return null;
      continue;
    }
    const push = pushOf(name, args, dir, homeDir);
    if (push) return push;
  }
  return null;
}
