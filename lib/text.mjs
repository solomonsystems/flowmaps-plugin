// What the plugin prints into the agent's context: only the server's own lines, and only in a plain shape.

// Non-printing characters go first: controls, format characters (bidi, zero-width, soft hyphen, tag characters,
// U+180E), private use, unassigned, surrogates, line and paragraph separators, variation selectors, fillers.
const NON_PRINTING = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}͏ᅟᅠ឴឵⠀ㅤﾠ︀-️\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

// A hint line as the server writes them: "Flowmaps: " then words, numbers, quoted names and plain punctuation.
// No backticks, $, |, \ or <> tag shapes; a line that doesn't fit is dropped, not repaired.
const LINE_SHAPE = /^Flowmaps: [\p{L}\p{N} ._:/(){}\[\],;'"#@*+=?!%&~-]{1,300}$/u;

// Line breaks and tabs become spaces, so words they separated stay apart.
const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;

export const MAX_OUTPUT = 600;

function normalised(value) {
  return value.normalize("NFKC").replace(BREAKS, " ").replace(NON_PRINTING, "").replace(/\s+/g, " ").trim();
}

// The line as printed, or null when it isn't a plain hint line.
export function hintLine(value) {
  if (typeof value !== "string" || value.length > 2000) return null;
  const line = normalised(value);
  return LINE_SHAPE.test(line) ? line : null;
}

// Lines in order while they fit the output budget.
export function withinBudget(lines, max = MAX_OUTPUT) {
  const out = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > max) break;
    out.push(line);
    used += line.length + 1;
  }
  return out;
}
