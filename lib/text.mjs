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

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const KINDS = new Set(["behaviour", "gotcha", "invariant", "why", "issue"]);
const TRUSTS = new Set(["checked", "trusted", "unchecked", "needs_recheck"]);
// Text is shown only for a step another person checked; never for an unchecked one, whatever the server sends.
const SHOWS_TEXT = new Set(["checked", "trusted"]);
const CITED = /^([A-Za-z0-9._\-/]{1,200}):\d{1,9}(?:-\d{1,9})?$/;
export const MAX_STEP_LINE = 340;

export const isId = (value) => typeof value === "string" && ID.test(value);

// A cited range as "path:start-end", with a plain path from the repo root.
function citedLines(value) {
  const m = typeof value === "string" ? CITED.exec(value) : null;
  if (!m || m[1].startsWith("/")) return null;
  return m[1].split("/").some((seg) => seg === "" || seg === "." || seg === "..") ? null : value;
}

// { id, withText, line } for one agent step of a hint, or null when any part isn't in its plain shape. A text the
// shape check refuses leaves the line without text.
export function agentStepLine(step) {
  if (!step || !isId(step.id) || !KINDS.has(step.kind) || !TRUSTS.has(step.trust)) return null;
  const text = SHOWS_TEXT.has(step.trust) ? shownAgentText(step.text) : null;
  const label = `${step.id} (${step.trust}, ${step.kind})`;
  if (text) return fitted({ id: step.id, withText: true, line: `${label}: "${text}"` });
  const lines = citedLines(step.lines);
  if (!lines) return null;
  return fitted({ id: step.id, withText: false, line: `${label} cites ${lines}: read those lines, then record what you found with check_agent_step.` });
}

const fitted = (shown) => ([...shown.line].length <= MAX_STEP_LINE ? shown : null);
