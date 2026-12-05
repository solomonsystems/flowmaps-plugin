// What the plugin prints into the agent's context: the server's own lines in a plain shape, agent steps in a fixed one
// under a data header, and the plugin's own fixed lines built from checked ids and names.
import { shownAgentText } from "./agent-text.mjs";

// Non-printing characters go first: controls, format characters (bidi, zero-width, soft hyphen, tag characters,
// U+180E), private use, unassigned, surrogates, line and paragraph separators, variation selectors, fillers.
const NON_PRINTING = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}͏ᅟᅠ឴឵⠀ㅤﾠ︀-️\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

// A hint line as the server writes them: "Flowmaps: " then words, numbers, quoted names and plain punctuation.
// No backticks, $, |, \ or <> tag shapes; a line that doesn't fit is dropped, not repaired.
const LINE_SHAPE = /^Flowmaps: [\p{L}\p{N} ._:/(){}\[\],;'"#@*+=?!%&~-]{1,300}$/u;

// Line breaks and tabs become spaces, so words they separated stay apart.
const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;

export const MAX_OUTPUT = 1000;

function normalised(value) {
  return value.normalize("NFKC").replace(BREAKS, " ").replace(NON_PRINTING, "").replace(/\s+/g, " ").trim();
}

// The line as printed, or null when it isn't a plain hint line.
export function hintLine(value) {
  if (typeof value !== "string" || value.length > 2000) return null;
  const line = normalised(value);
  return LINE_SHAPE.test(line) ? line : null;
}

// The plugin's own lines (the ask after a push), built from checked parts: the same plain shape, longer.
const OWN_LINE_SHAPE = /^Flowmaps: [\p{L}\p{N} ._:/(){}\[\],;'"#@*+=?!%&~-]{1,980}$/u;

export function ownLine(value) {
  const line = normalised(value);
  return OWN_LINE_SHAPE.test(line) ? line : null;
}

// Text that could pass for one of the plugin's own lines: "Flowmaps:" (or "Flowmap:", as the server refuses it) with
// any spaces before the colon, once look-alikes are folded (NFKC folds the fullwidth ones, invisible characters go,
// and this small fixed table folds the Cyrillic and Greek letters and colon look-alikes), or a word that mixes Latin
// letters with Cyrillic or Greek ones, which no plain name or note needs. Naming the product is fine.
const LOOKALIKES = new Map(Object.entries({
  а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", ѕ: "s", і: "i",
  ј: "j", ԁ: "d", һ: "h", ӏ: "l", ԛ: "q", ԝ: "w", ѡ: "w", ɑ: "a",
  А: "a", В: "b", Е: "e", К: "k", М: "m", Н: "h", О: "o", Р: "p", С: "c", Т: "t", Х: "x", У: "y", Ѕ: "s", І: "i",
  Ј: "j", Ӏ: "l", Ԝ: "w",
  α: "a", β: "b", ε: "e", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", σ: "o", ς: "s", τ: "t", υ: "u", χ: "x", ω: "w",
  ϲ: "c", ϳ: "j", ϝ: "f",
  Α: "a", Β: "b", Ε: "e", Ζ: "z", Η: "h", Ι: "i", Κ: "k", Μ: "m", Ν: "n", Ο: "o", Ρ: "p", Τ: "t", Υ: "y", Χ: "x",
  Ϲ: "c", Ϝ: "f",
  "∶": ":", "꞉": ":", "˸": ":", "։": ":", "׃": ":", "︓": ":", "﹕": ":",
}));
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
// Fail closed: after the product's name, only an ASCII letter or digit, a space or plain punctuation may follow, so no colon
// look-alike missing from the table above slips through.
// Label shapes too: the name, any run of words joined by spaces or hyphens, then a character outside the plain set.
const MAX_POSING_INPUT = 1000;
const PLUGIN_LINE = /flowmaps?(?:(?:[-\s]+[a-z0-9]+)*\s*[^a-z0-9\s,.'’")\-]|\s*-(?![a-z]))/u;
// A word mixing Latin with any other script's letters; Common and Inherited characters aren't letters of a script.
const LATIN = /\p{Script=Latin}/u;
const OTHER_SCRIPT = /[^\P{L}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;
const MIXED_WORD = { test: (word) => LATIN.test(word) && OTHER_SCRIPT.test(word) };
// Lisu and Cherokee capitals pass for Latin ones, so a word written wholly in them could spell the product's name.
const LATIN_LOOKALIKE_SCRIPTS = /[\u{A4D0}-\u{A4FF}\u{13A0}-\u{13FF}\u{AB70}-\u{ABBF}]/u;

export function posesAsPlugin(text) {
  if (typeof text !== "string") return false;
  // Bounded before any pattern runs, so the label scan stays cheap; longer than any note or name is refused.
  if (text.length > MAX_POSING_INPUT) return true;
  const form = text.normalize("NFKC").replace(NON_PRINTING, "").replace(INVISIBLE, "");
  const folded = [...form].map((c) => LOOKALIKES.get(c) ?? c).join("").toLowerCase();
  if (LATIN_LOOKALIKE_SCRIPTS.test(form)) return true;
  return PLUGIN_LINE.test(folded) || form.split(/[^\p{L}]+/u).some((word) => MIXED_WORD.test(word));
}

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const KINDS = new Set(["behaviour", "gotcha", "invariant", "why", "issue"]);
const TRUSTS = new Set(["checked", "trusted", "unchecked", "needs_recheck"]);
// Text is shown only for a step another person checked; never for an unchecked one, whatever the server sends.
const SHOWS_TEXT = new Set(["checked", "trusted"]);
// The server's pointer rule (kernel SAFE_PATH): route-file characters (Next.js app/(auth)/[id], Remix $slug, @types),
// at most 200, no leading /, no .. segment, no segment starting with -. Then ":start" or ":start-end".
const SAFE_PATH = /^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))(?!(?:.*\/)?-)[\w@.\/+()[\]$-]{1,200}$/;
const CITED_LINES = /^\d{1,9}(?:-\d{1,9})?$/;
export const MAX_STEP_LINE = 340;

export const isId = (value) => typeof value === "string" && ID.test(value);

// A cited range as "path:start-end", with a path the server's pointer rule takes.
function citedLines(value) {
  if (typeof value !== "string") return null;
  const colon = value.lastIndexOf(":");
  if (colon <= 0) return null;
  return SAFE_PATH.test(value.slice(0, colon)) && CITED_LINES.test(value.slice(colon + 1)) ? value : null;
}

// { id, withText, line } for one agent step of a hint, or null when any part isn't in its plain shape, or its text could
// pass for a plugin line (then the step goes whole). A text the shape check refuses otherwise leaves the line without
// text.
export function agentStepLine(step) {
  if (!step || !isId(step.id) || !KINDS.has(step.kind) || !TRUSTS.has(step.trust)) return null;
  if (posesAsPlugin(step.text)) return null;
  const text = SHOWS_TEXT.has(step.trust) ? shownAgentText(step.text) : null;
  const label = `${step.id} (${step.trust}, ${step.kind})`;
  if (text) return fitted({ id: step.id, withText: true, line: `${label}: "${text}"` });
  const lines = citedLines(step.lines);
  if (!lines) return null;
  return fitted({ id: step.id, withText: false, line: `${label} cites ${lines}: read those lines, then record what you found with check_agent_step.` });
}

const fitted = (shown) => ([...shown.line].length <= MAX_STEP_LINE ? shown : null);
