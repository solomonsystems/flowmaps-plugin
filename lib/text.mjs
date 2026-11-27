// Cleaning text from the server before it reaches the agent's context.

// C0 and C1 controls (newlines and tabs too: one hint is one line), bidirectional overrides and zero-width marks,
// which can hide or reorder what a person sees.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export const MAX_LINE = 300;

export function cleanLine(value, max = MAX_LINE) {
  if (typeof value !== "string") return "";
  const flat = value.replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

export function isHexCommit(value) {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/.test(value);
}
