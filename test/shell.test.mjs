import assert from "node:assert/strict";
import test from "node:test";
import { pushCommand, shellReads } from "../lib/shell.mjs";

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

const pushes = (command) => pushCommand(command, CWD, { homeDir: "/home/me" });

// Exactly how Claude Code writes a PR: the body in a quoted heredoc inside a substitution.
const HEREDOC_PR = `gh pr create --title "Orders: refuse a zero quantity" --body "$(cat <<'EOF'
## Summary
- git push happens elsewhere; \`echo\` and "quotes" inside

## Test plan
- [ ] run it
EOF
)"`;

test("a push or PR create is read from the leading words, heredoc PR bodies, git -C, cd and chains included", () => {
  assert.deepEqual(pushes(HEREDOC_PR), { kind: "pr", dir: CWD });
  assert.deepEqual(pushes(`git push -u origin HEAD && ${HEREDOC_PR}`), { kind: "push", dir: CWD });
  assert.deepEqual(pushes("git add -A && git push"), { kind: "push", dir: CWD });
  assert.deepEqual(pushes("GIT_TRACE=1 git --no-pager push origin feature 2>&1 | tail -5"), { kind: "push", dir: CWD });
  assert.deepEqual(pushes("git -C apps/web push"), { kind: "push", dir: "/work/repo/apps/web" });
  assert.deepEqual(pushes("cd ../other && gh pr create --fill"), { kind: "pr", dir: "/work/other" });
  // The usual chain: a heredoc commit message (with a ")" and "git push" in it), then the push.
  const commit = `git -c user.name=A commit -qm "$(cat <<'EOF'\nfix: (orders) git push "now"\nEOF\n)" && git push -u origin HEAD 2>&1 | tail -1`;
  assert.deepEqual(pushes(commit), { kind: "push", dir: CWD });
  assert.deepEqual(pushes("cd '/work/wt' && for i in 1 2; do git push && break; done"), { kind: "push", dir: "/work/wt" });
});

test("look-alikes are no push: other commands, quoted text, substitutions and heredoc bodies", () => {
  const lookalikes = [
    "echo git push",
    "git push-something",
    "gitpush origin",
    "git stash push",
    "git log --grep push",
    "gh pr view",
    "gh pr createx",
    "npx gh pr create",
    "# git push",
    'echo "x && git push"',
    "echo 'a; git push'",
    'bash -c "git push"',
    "echo $(git push)",
    "echo `git push`",
    "cat <<'EOF'\ngit push\ngh pr create\nEOF",
    "python3 - <<EOF\nimport os\nEOF\necho done # git push",
    "(git push)",
    "git --git-dir=/elsewhere/.git push",
    "git -c core.sshCommand=x",
    "cd $(mktemp -d) && git push",
    'cd "$W" && git push',
  ];
  for (const command of lookalikes) assert.equal(pushes(command), null, command);
  // Pushes that send no new work, and help.
  const noWork = [
    "git push --dry-run",
    "git push -n origin feature",
    "git push -nu origin feature",
    "git push --help",
    "git push -h",
    "git push --delete origin old",
    "git push -d origin old",
    "git push --tags",
    "git push origin --tags",
    "gh pr create --help",
    "gh pr create -h",
    "gh pr create --dry-run --fill",
  ];
  for (const command of noWork) assert.equal(pushes(command), null, command);
  assert.deepEqual(pushes("git push --dry-run && git push -u origin HEAD"), { kind: "push", dir: CWD });
  assert.deepEqual(pushes("git push -u -f origin feature -- -n"), { kind: "push", dir: CWD });
  // gh pr create --web pushes and leaves the pull request to the browser.
  assert.deepEqual(pushes("gh pr create --web"), { kind: "push", dir: CWD });
  assert.equal(pushCommand("git push", "relative"), null);
  // A command that doesn't lex is read only up to its first quote.
  assert.deepEqual(pushes('git push && echo "unclosed'), { kind: "push", dir: CWD });
  assert.equal(pushes('echo "unclosed && git push'), null);
});
