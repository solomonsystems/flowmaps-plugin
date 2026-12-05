// What a push changed, worked out locally from git's trees: the pushed head, the commit its line numbers are on
// (`from`), and the files with their changed lines on that side. Only paths and line numbers leave the machine.
// Nothing reads the working tree, and no repo config can make git run a program here.
import { GIT_TIMEOUT_MS, MAX_PUSH_FILES, MAX_PUSH_RANGES } from "./config.mjs";
import { runChild } from "./proc.mjs";
import { isSensitivePath } from "./repo.mjs";

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const DEFAULT_BRANCHES = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"];
// Every transport off, so a partial clone's lazy fetch can't run the repo's ssh command or credential helper.
const NO_TRANSPORT = ["", "file.", "git.", "ssh.", "http.", "https.", "ext."].flatMap((p) => ["-c", `protocol.${p}allow=never`]);
// fsmonitor off and paths unquoted; external diffs, textconv, colour and renames are off on each diff itself.
const SAFE = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...NO_TRANSPORT];
const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];

async function git(root, args) {
  const r = await runChild("git", [...SAFE, "-C", root, ...args], { timeoutMs: GIT_TIMEOUT_MS, extraEnv: { GIT_NO_LAZY_FETCH: "1" } });
  return r.code === 0 ? r.stdout : null;
}

const firstLine = (out) => (out ?? "").split("\n")[0].trim();

// HEAD, when a remote-tracking ref points at it: the push (or gh's own push) put it on the remote.
async function pushedHead(root) {
  const [head, refs] = await Promise.all([git(root, ["rev-parse", "HEAD"]), git(root, ["for-each-ref", "--points-at", "HEAD", "--format=%(refname)", "refs/remotes/"])]);
  const sha = firstLine(head);
  return SHA.test(sha) && firstLine(refs) !== "" ? sha : null;
}

// The default branch's remote-tracking ref: origin/HEAD's target, else origin/main, else origin/master.
async function defaultBranch(root) {
  const out = await git(root, ["for-each-ref", "--format=%(refname) %(symref)", ...DEFAULT_BRANCHES]);
  const rows = (out ?? "").split("\n").filter(Boolean).map((line) => line.split(" "));
  const [, target] = rows.find(([name]) => name === DEFAULT_BRANCHES[0]) ?? [];
  if (target) return target;
  return DEFAULT_BRANCHES.slice(1).find((name) => rows.some(([n]) => n === name)) ?? null;
}

// Where the pushed work starts: the merge base with the default branch, or, for a push to the default branch itself,
// where that branch was before.
async function pushBase(root, head) {
  const branch = await defaultBranch(root);
  if (!branch) return null;
  const base = firstLine(await git(root, ["merge-base", head, branch]));
  if (!SHA.test(base)) return null;
  if (base !== head) return base;
  const before = firstLine(await git(root, ["rev-parse", "--verify", "-q", `${branch}@{1}`]));
  return SHA.test(before) && before !== head ? before : null;
}

async function hasCommit(root, sha) {
  if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/.test(sha)) return false;
  return (await git(root, ["cat-file", "-e", `${sha}^{commit}`])) !== null;
}

// The files the push changed, plain and not sensitive, at most 50.
async function changedFiles(root, base, head) {
  const out = await git(root, ["diff", ...DIFF, "--name-only", "-z", base, head]);
  if (out === null) return null;
  const names = out.split("\u0000").filter((name) => name !== "" && plainPath(name));
  return names.slice(0, MAX_PUSH_FILES);
}

function plainPath(name) {
  if (CONTROL.test(name) || name.startsWith("/")) return false;
  if (name.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  return !isSensitivePath(name);
}

// "12-20,40" per file, on the `from` side of an -U0 diff. Hunk bodies are skipped by count, so a removed line that
// reads "-- a/x" is never taken for a header.
export function changedRanges(patch, paths) {
  const byFile = new Map();
  let file = null;
  let skip = 0;
  for (const line of patch.split("\n")) {
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (line.startsWith("--- ")) file = fromPath(line, paths);
    const hunk = HUNK.exec(line);
    if (!hunk) continue;
    const [start, oldCount, newCount] = [Number(hunk[1]), Number(hunk[2] ?? 1), Number(hunk[3] ?? 1)];
    skip = oldCount + newCount;
    if (file) byFile.set(file, [...(byFile.get(file) ?? []), fromRange(start, oldCount)]);
  }
  return byFile;
}

function fromPath(line, paths) {
  const name = line.slice(4).replace(/\t$/, "");
  if (!name.startsWith("a/")) return null;
  const path = name.slice(2);
  return paths.has(path) ? path : null;
}

// An insertion (no old lines) sits after line `start`; it touches that line.
function fromRange(start, count) {
  if (count === 0) return `${Math.max(start, 1)}`;
  return count === 1 ? `${start}` : `${start}-${start + count - 1}`;
}

// At most 200 ranges across the files, in order; a file left with none is dropped.
function capped(byFile) {
  const files = [];
  let left = MAX_PUSH_RANGES;
  for (const [path, ranges] of byFile) {
    const kept = ranges.slice(0, left);
    if (kept.length === 0) break;
    files.push({ path, lines: kept.join(",") });
    left -= kept.length;
  }
  return files;
}

// { head, from, files } for a push in the repo at root, or null when HEAD isn't on a remote or nothing plain changed.
// from is the flows' mapped commit when this clone has it, else where the pushed work starts.
export async function pushChanges(root, mappedCommit) {
  const [head, mapped] = await Promise.all([pushedHead(root), hasCommit(root, mappedCommit)]);
  if (!head) return null;
  const base = await pushBase(root, head);
  if (!base) return null;
  const paths = await changedFiles(root, base, head);
  if (!paths?.length) return null;
  const from = mapped ? mappedCommit : base;
  const patch = await git(root, ["--literal-pathspecs", "diff", ...DIFF, "-U0", "--src-prefix=a/", "--dst-prefix=b/", from, head, "--", ...paths]);
  if (patch === null) return null;
  const files = capped(changedRanges(patch, new Set(paths)));
  return files.length ? { head, from, files } : null;
}
