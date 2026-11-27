import assert from "node:assert/strict";
import test from "node:test";
import { shellReads } from "../lib/shell.mjs";

const CWD = "/work/repo";
const reads = (command) => shellReads(command, CWD, { homeDir: "/home/me" });

test("plain reads name their files, with lines where the command says which", () => {
  assert.deepEqual(reads("sed -n 120,180p src/orders.ts"), [{ file: "/work/repo/src/orders.ts", lines: "120-180" }]);
  assert.deepEqual(reads("sed -n '42p' src/a.ts"), [{ file: "/work/repo/src/a.ts", lines: "42" }]);
  assert.deepEqual(reads("head -n 40 src/a.ts"), [{ file: "/work/repo/src/a.ts", lines: "1-40" }]);
  assert.deepEqual(reads("head -20 /abs/b.go"), [{ file: "/abs/b.go", lines: "1-20" }]);
  assert.deepEqual(reads('cat "src/my file.ts" src/b.ts'), [{ file: "/work/repo/src/my file.ts" }, { file: "/work/repo/src/b.ts" }]);
  assert.deepEqual(reads("tail -n 30 src/a.ts"), [{ file: "/work/repo/src/a.ts" }]);
});

test("a plain cd before the read moves where paths resolve; pipes and redirections around it are fine", () => {
  assert.deepEqual(reads("cd apps/server && sed -n 1,9p src/x.ts | grep foo 2>/dev/null"), [{ file: "/work/repo/apps/server/src/x.ts", lines: "1-9" }]);
  assert.deepEqual(reads("cd ~/src/other; cat a.ts > /dev/null"), [{ file: "/home/me/src/other/a.ts" }]);
});

test("anything not plainly a read names nothing: edits, scripts, other commands", () => {
  for (const command of ["sed -i 's/a/b/' src/a.ts", "sed 's/a/b/' src/a.ts", "sed -n -f script.sed src/a.ts", "grep -n foo src/a.ts", "rm src/a.ts", "python3 src/a.py", "git show HEAD:src/a.ts"]) {
    assert.deepEqual(reads(command), [], command);
  }
});

test("hostile shapes name nothing rather than a guessed file", () => {
  const hostile = [
    "cat $(echo src/a.ts)",
    "cat `echo src/a.ts`",
    "cat <(echo hi)",
    'cat "$HOME/.ssh/id_rsa"',
    "cat $FILE",
    "cat src/*.ts",
    "cat src/a\\ b.ts",
    "cat 'unbalanced",
    `cat "src/a.ts\`id\`"`,
    "cd $(mktemp -d) && cat a.ts",
  ];
  for (const command of hostile) assert.deepEqual(reads(command), [], command);
  // An option is never a file, and a cd it can't follow stops the walk.
  assert.deepEqual(reads("cat -n -- -rf"), []);
  assert.deepEqual(reads("cd a b && cat x.ts"), []);
  assert.deepEqual(shellReads("cat a.ts", "relative/dir"), []);
  assert.deepEqual(shellReads(`cat ${"a".repeat(5000)}`, CWD), []);
});

test("at most three files", () => {
  assert.equal(reads("cat a b c d e").length, 3);
});
