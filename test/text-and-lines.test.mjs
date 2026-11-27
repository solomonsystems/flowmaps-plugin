import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { editLines, readLines } from "../lib/lines.mjs";
import { cleanLine, MAX_LINE } from "../lib/text.mjs";
import { tempDir } from "./helpers.mjs";

test("control, bidirectional and zero-width characters are stripped to one line", () => {
  const dirty = "Flowmaps:\u0000 Submit\nOrder\r s3\t cites\u001b[31m these\u202e lines\u2066\u200b\u2028.\u0085";
  const clean = cleanLine(dirty);
  assert.equal(clean, "Flowmaps: Submit Order s3 cites [31m these lines .");
  assert.doesNotMatch(clean, /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/);
});

test("long lines are capped and non-strings become empty", () => {
  assert.equal(cleanLine("x".repeat(1000)).length, MAX_LINE);
  assert.equal(cleanLine({ toString: () => "nope" }), "");
  assert.equal(cleanLine(undefined), "");
});

test("a Read's offset and limit become a line range", () => {
  assert.equal(readLines({}), undefined);
  assert.equal(readLines({ offset: 10, limit: 5 }), "10-14");
  assert.equal(readLines({ limit: 1 }), "1");
  assert.equal(readLines({ offset: 100 }), "100-2099");
  assert.equal(readLines({ offset: -3, limit: "9" }), undefined);
});

test("an edit's lines are found in the file as it is now", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "a.ts");
  writeFileSync(file, "one\ntwo\nthree\nfour\ntwo\n");
  assert.equal(await editLines("Edit", { old_string: "two\nthree" }, file), "2-3");
  assert.equal(await editLines("Edit", { old_string: "two", replace_all: true }, file), "2,5");
  assert.equal(await editLines("MultiEdit", { edits: [{ old_string: "one" }, { old_string: "four" }] }, file), "1,4");
  assert.equal(await editLines("Edit", { old_string: "absent" }, file), undefined);
  assert.equal(await editLines("Write", { content: "x" }, file), undefined);
  assert.equal(await editLines("Edit", { old_string: "x" }, path.join(dir, "missing.ts")), undefined);
});
