// A shell command split into its top-level commands the way bash reads them, without running anything: quoted strings,
// $( ) and backtick substitutions, ${ } and heredoc bodies are stepped over whole. A word holding any of them, a
// variable or a backslash comes out as null, so only plain words can ever match. Null when the command doesn't lex
// (an unclosed quote or substitution); the caller then reads only its leading words.

const MAX_LEX = 200_000;
const BLANKS = " \t";
const OPERATORS = "&|;";
// Characters that end a bare heredoc delimiter.
const DELIMITER_END = /[\s;&|<>()]/;

// [[word | null, …], …] for each top-level command, or null.
export function topCommands(text) {
  if (typeof text !== "string" || text.length > MAX_LEX) return null;
  const lx = { text, i: 0, commands: [[]], word: null, plain: true, heredocs: [] };
  while (lx.i < text.length) {
    if (!step(lx)) return null;
  }
  endWord(lx);
  return lx.commands.filter((words) => words.length > 0);
}

function step(lx) {
  const c = lx.text[lx.i];
  if (BLANKS.includes(c)) return blank(lx);
  if (c === "\n") return newline(lx);
  if (c === "#" && lx.word === null) return comment(lx);
  if (OPERATORS.includes(c)) return operator(lx);
  if (isHeredoc(lx.text, lx.i)) return heredoc(lx);
  const end = skipConstruct(lx.text, lx.i);
  if (end < 0) return false;
  if (end === lx.i) append(lx, c, true);
  else appendConstruct(lx, lx.text.slice(lx.i, end));
  lx.i = Math.max(end, lx.i + 1);
  return true;
}

// A simple quoted string keeps its value, as bash gives it ('a b', "a b"); anything that expands makes the word null.
function appendConstruct(lx, construct) {
  const quote = construct[0];
  const inner = construct.slice(1, -1);
  const simple = quote === "'" || (quote === '"' && !/[$`\\]/.test(inner));
  if (simple) append(lx, inner, true);
  else append(lx, construct, false);
}

function append(lx, chars, plain) {
  lx.word = (lx.word ?? "") + chars;
  if (!plain) lx.plain = false;
}

function endWord(lx) {
  if (lx.word !== null) lx.commands.at(-1).push(lx.plain ? lx.word : null);
  lx.word = null;
  lx.plain = true;
}

function blank(lx) {
  endWord(lx);
  lx.i += 1;
  return true;
}

// A line break ends a command; heredoc bodies waiting on it are stepped over.
function newline(lx) {
  endWord(lx);
  const docs = lx.heredocs.splice(0);
  lx.i = docs.length ? skipBodies(lx.text, lx.i + 1, docs) : lx.i + 1;
  lx.commands.push([]);
  return true;
}

function comment(lx) {
  const end = lx.text.indexOf("\n", lx.i);
  lx.i = end < 0 ? lx.text.length : end;
  return true;
}

// &&, ||, ;, | and & end a command; the & of a redirection (2>&1, &>) doesn't.
function operator(lx) {
  const c = lx.text[lx.i];
  const redirect = c === "&" && (/[<>]$/.test(lx.word ?? "") || lx.text[lx.i + 1] === ">");
  if (redirect) {
    append(lx, c, true);
    lx.i += 1;
    return true;
  }
  endWord(lx);
  const doubled = lx.text[lx.i + 1] === c;
  lx.i += doubled ? 2 : 1;
  lx.commands.push([]);
  return true;
}

function heredoc(lx) {
  const doc = heredocAt(lx.text, lx.i);
  if (!doc) return false;
  endWord(lx);
  lx.heredocs.push(doc);
  lx.i = doc.end;
  return true;
}

const isHeredoc = (text, i) => text.startsWith("<<", i) && !text.startsWith("<<<", i);

// { delimiter, strip, end } for the heredoc operator at i: <<EOF, <<-EOF, <<'EOF' or <<"EOF".
function heredocAt(text, i) {
  let j = i + 2;
  const strip = text[j] === "-";
  if (strip) j += 1;
  while (BLANKS.includes(text[j] ?? "")) j += 1;
  const quote = text[j] === "'" || text[j] === '"' ? text[j] : null;
  if (quote) {
    const close = text.indexOf(quote, j + 1);
    return close > j + 1 ? { delimiter: text.slice(j + 1, close), strip, end: close + 1 } : null;
  }
  let end = j;
  while (end < text.length && !DELIMITER_END.test(text[end])) end += 1;
  const delimiter = text.slice(j, end).replace(/\\/g, "");
  return delimiter ? { delimiter, strip, end } : null;
}

// The position after each heredoc's closing line, in order; an unclosed heredoc runs to the end, as in bash.
function skipBodies(text, start, docs) {
  let i = start;
  for (const doc of docs) {
    i = afterBody(text, i, doc);
  }
  return i;
}

function afterBody(text, start, doc) {
  let i = start;
  while (i < text.length) {
    const lineEnd = text.indexOf("\n", i);
    const end = lineEnd < 0 ? text.length : lineEnd;
    const line = text.slice(i, end);
    i = end + 1;
    if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delimiter) return Math.min(i, text.length);
  }
  return text.length;
}

// The position after a quoted or substituted construct starting at i; i itself when there is none there; -1 when it
// never closes. A $ alone (a variable), a backslash, and ( ) { } count as one-character constructs.
function skipConstruct(text, i) {
  const c = text[i];
  if (c === "'") return closing(text.indexOf("'", i + 1));
  if (c === '"') return endOfDouble(text, i + 1);
  if (c === "`") return endOfBacktick(text, i + 1);
  if (c === "\\") return Math.min(i + 2, text.length);
  if (text.startsWith("$(", i)) return endOfSubstitution(text, i + 2);
  if (text.startsWith("${", i)) return closing(text.indexOf("}", i + 2));
  if ("$(){}".includes(c)) return i + 1;
  return i;
}

const closing = (index) => (index < 0 ? -1 : index + 1);

function endOfDouble(text, start) {
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') return i + 1;
    if (c === "\\") i += 2;
    else if (c === "`") i = endOfBacktick(text, i + 1);
    else if (text.startsWith("$(", i)) i = endOfSubstitution(text, i + 2);
    else i += 1;
    if (i < 0) return -1;
  }
  return -1;
}

function endOfBacktick(text, start) {
  let i = start;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === "`") return i + 1;
    else i += 1;
  }
  return -1;
}

// The position after the ) that closes a $( opened before start, with nested parentheses, quotes, substitutions,
// comments and heredoc bodies stepped over.
function endOfSubstitution(text, start) {
  const sub = { depth: 1, i: start, heredocs: [] };
  while (sub.i < text.length) {
    const end = substitutionStep(text, sub);
    if (end !== null) return end;
  }
  return -1;
}

// One step inside a substitution: the closing position when it closes there, -1 on a lexing failure, else null.
function substitutionStep(text, sub) {
  const c = text[sub.i];
  if (c === "\n" && sub.heredocs.length) {
    sub.i = skipBodies(text, sub.i + 1, sub.heredocs.splice(0));
    return null;
  }
  if (c === "#" && /[\s(]/.test(text[sub.i - 1] ?? " ")) {
    const lineEnd = text.indexOf("\n", sub.i);
    sub.i = lineEnd < 0 ? text.length : lineEnd;
    return null;
  }
  if (isHeredoc(text, sub.i)) return heredocInSubstitution(text, sub);
  if (c === "(" || c === ")") return parenthesis(sub, c);
  const end = skipConstruct(text, sub.i);
  if (end < 0) return -1;
  sub.i = end > sub.i ? end : sub.i + 1;
  return null;
}

function heredocInSubstitution(text, sub) {
  const doc = heredocAt(text, sub.i);
  if (!doc) return -1;
  sub.heredocs.push(doc);
  sub.i = doc.end;
  return null;
}

function parenthesis(sub, c) {
  sub.depth += c === "(" ? 1 : -1;
  sub.i += 1;
  return sub.depth === 0 ? sub.i : null;
}
