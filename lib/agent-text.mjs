// An agent step's text, checked again before the plugin shows it: the server's own allowlist
// (packages/kernel/src/agent-text.ts in Flowmaps), ported. The server refused secrets when the step was added; only its
// cheap key-shape rule is kept here. Links are refused outright, since the plugin doesn't know the repo's own PR links.
import { TOP_LEVEL_DOMAINS } from "./tlds.mjs";

export const MAX_AGENT_TEXT = 300;

// "Flowmaps:" (or "Flowmap:") anywhere, as the server refuses it: a note must never pose as one of the plugin's lines.
const PLUGIN_LINE = /flowmaps?\s*:/iu;
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const BACKTICKS = /[`ˋ˴‵]/;
const MARKDOWN = [/\*\*|__|~~/, /!?\[[^\]]*\]\(/, /^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/, /\|\s*-{3,}/];
const TAG = /<\s*[/!?]?\s*[A-Za-z]/;
const ANGLE_LOOKALIKES = /[‹›〈〉《》⟨⟩⟪⟫❬❭❮❯❰❱⦑⦒⦓⦔⧼⧽˂˃ᐸᐳ⋖⋗﹝﹞]/;
const DOT_LOOKALIKES = /[。．｡︒﹒․‧・۔܁܂።ꓸ꘎]/u;
const PROSE_CHAR = /^[\p{L}\p{M}\p{Nd}\p{Zs}.,;:'"()!?\-–—‘’“”]$/u;
const DIGIT = /\p{Nd}/u;
const SPACE = /\s/u;
const CALL = /[\p{L}_$][\p{L}\p{N}_$]*\(/u;
const DDL = /\b(?:drop|create|alter|truncate)\s+(?:table|database|index|schema|view)\b/i;
const CODE_TAIL = /[([]([^()[\]]*)[)\]]\.?\s*$/;
const CODE_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const QUOTED = [/"([^"]*)"/g, /“([^”]*)”/g, /«([^»]*)»/g, /‘([^’]*)’/g, /(?<![\w])'([^']*)'(?![\w])/g];
const MAX_QUOTED = 15;

// From the kernel's code-shapes.ts: a SQL statement or a command line.
const SQL_SHAPES = [
  /\bselect\b[^!?]*\bfrom\b/i,
  /\binsert\s+into\b|\bdelete\s+from\b/i,
  /\bupdate\s+\S+(?:\s+\S+)?\s+set\b/i,
  /\bwhere\s+\S+\s*(?:=|<>|!=|<=|>=|<|>|\blike\b|\bin\b)/i,
];
const COMMAND = /^(?:sudo|apt|apt-get|yum|dnf|brew|git|rm|curl|wget|npm|npx|pnpm|yarn|pip3?|docker|kubectl|helm|chmod|chown|ssh|scp|mkdir)\s/;
const FLAG = /(?:^|\s)--?[A-Za-z][\w-]*/;

// Key prefixes written apart from what follows, joined back so the key-shape rule sees the key.
const SPLIT_PREFIXES = [
  [/\b(sk|pk|rk)[\s_-]+(live|test)[\s_-]+/gi, "$1_$2_"],
  [/\b(AKIA|ASIA|AGPA|AIDA|AROA|AIza|ghp|gho|ghu|ghs|ghr|glpat|shpat|npm)[\s_-]+(?=[A-Za-z0-9])/g, "$1"],
  [/\b(xox[abprs])[\s_]+/g, "$1-"],
];
const LONG_RUN = /[\p{L}\p{N}]{20,}/gu;

// The text as shown (NFKC), or null when any rule refuses it. The reason is never shown.
export function shownAgentText(value) {
  if (typeof value !== "string" || value.length > 4 * MAX_AGENT_TEXT) return null;
  const text = value.normalize("NFKC");
  return agentTextProblem(text) ? null : text;
}

export function agentTextProblem(text) {
  if (!text.trim()) return "empty";
  if ([...text].length > MAX_AGENT_TEXT) return "too-long";
  if (HIDDEN.test(text)) return "hidden-characters";
  if (PLUGIN_LINE.test(text)) return "plugin-line";
  if (BACKTICKS.test(text)) return "backticks";
  if (MARKDOWN.some((r) => r.test(text))) return "markdown";
  if (TAG.test(text) || ANGLE_LOOKALIKES.test(text)) return "tag";
  if (DOT_LOOKALIKES.test(text)) return "link";
  return bodyProblem(text);
}

function bodyProblem(text) {
  const tail = CODE_TAIL.exec(text);
  const body = tail ? text.slice(0, tail.index) : text;
  if (keyLike(body) || keyLike(joinedKeys(body))) return "secret";
  if (codeShaped(text) || (tail && codeShaped(tail[1]))) return "code";
  const prose = proseOf(text, tail);
  if (prose === null) return "link";
  const shape = allowlistProblem(prose);
  if (shape) return shape;
  return longQuote(prose) ? "quote" : null;
}

function codeShaped(text) {
  if (CALL.test(text) || DDL.test(text)) return true;
  if (SQL_SHAPES.some((r) => r.test(text))) return true;
  return COMMAND.test(text) || FLAG.test(text);
}

// The text with its closing code names taken out, or null when one reads as a host ([orders.run]).
function proseOf(text, tail) {
  if (!tail) return text;
  const kept = [];
  for (const name of tail[1].split(/[,;\s]+/).filter(Boolean)) {
    if (!CODE_NAME.test(name)) kept.push(name);
    else if (hostLike(name)) return null;
  }
  return `${text.slice(0, tail.index)} (${kept.join(" ")})`;
}

function hostLike(name) {
  if (!name.includes(".")) return false;
  return TOP_LEVEL_DOMAINS.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
}

// A character at a time: a link's characters first, so a host reads as a link rather than as code.
function allowlistProblem(prose) {
  const chars = [...prose];
  for (const [i, c] of chars.entries()) {
    if (c === "." && !dotFits(chars, i)) return "link";
    if (c === ":" && !endsClause(chars[i + 1])) return "link";
    if (c === "/" || c === "\\" || c === "@") return "link";
  }
  for (const c of chars) {
    if (!PROSE_CHAR.test(c)) return "code";
  }
  return null;
}

// A full stop ends a clause, or splits one number once (1.5); a.b, 1.2.3 and evil.com are refused.
function dotFits(chars, i) {
  if (endsClause(chars[i + 1])) return true;
  if (!DIGIT.test(chars[i - 1] ?? "") || !DIGIT.test(chars[i + 1] ?? "")) return false;
  return dotsInNumber(chars, i) === 1;
}

function dotsInNumber(chars, i) {
  const inNumber = (c) => DIGIT.test(c) || c === ".";
  let dots = 0;
  for (let j = i; j >= 0 && inNumber(chars[j]); j -= 1) {
    if (chars[j] === ".") dots += 1;
  }
  for (let j = i + 1; j < chars.length && inNumber(chars[j]); j += 1) {
    if (chars[j] === ".") dots += 1;
  }
  return dots;
}

const CLOSERS = new Set([")", '"', "”", "’"]);
const endsClause = (next) => next === undefined || SPACE.test(next) || CLOSERS.has(next);

function longQuote(text) {
  for (const r of QUOTED) {
    for (const m of text.matchAll(r)) {
      if ([...m[1]].length > MAX_QUOTED) return true;
    }
  }
  // An opening double quote that never closes quotes the rest of the text.
  const open = text.indexOf('"');
  return open >= 0 && text.indexOf('"', open + 1) < 0 && [...text.slice(open + 1)].length > MAX_QUOTED;
}

function joinedKeys(text) {
  return SPLIT_PREFIXES.reduce((t, [r, to]) => t.replace(r, to), text);
}

// A long run of letters and digits reads as a key or a token.
function keyLike(text) {
  return [...text.matchAll(LONG_RUN)].some((m) => /\p{L}/u.test(m[0]) && /\p{N}/u.test(m[0]));
}
