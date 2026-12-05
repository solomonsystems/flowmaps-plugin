// What a push changed, worked out locally from git's trees: the pushed head, the commit its line numbers are on
// (`from`), and the files with their changed lines on that side. Only paths and line numbers leave the machine.
// Nothing reads the working tree, and no repo config can make git run a program here.
import { GIT_TIMEOUT_MS, MAX_PUSH_FILES, MAX_PUSH_LINES, MAX_PUSH_PATH, MAX_PUSH_RANGES } from "./config.mjs";
import { runChild } from "./proc.mjs";
import { isSensitivePath } from "./repo.mjs";

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// The server's plainPath: no control character or backslash, no Windows drive, at most 1,024 characters.
const NOT_PLAIN = /[\u0000-\u001f\u007f\\]|^[A-Za-z]:/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const DEFAULT_BRANCHES = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"];
// Every transport off, so a partial clone's lazy fetch can't run the repo's ssh command or credential helper.
const NO_TRANSPORT = ["", "file.", "git.", "ssh.", "http.", "https.", "ext."].flatMap((p) => ["-c", `protocol.${p}allow=never`]);
// fsmonitor off and paths unquoted; external diffs, textconv, colour and renames are off on each diff itself, hunks
// are never joined across unchanged lines (diff.interHunkContext), and a submodule is one changed line, never a child
// git diff run inside it under its own config (diff.submodule=diff).
const SAFE = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...NO_TRANSPORT];
const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--inter-hunk-context=0", "--submodule=short"];
// A file's changed ranges this close together (3 unchanged lines or fewer between them) are joined when its lines
// string would pass the server's limit.
const NEAR = 3;

async function git(root, args) {
  const r = await runChild("git", [...SAFE, "-C", root, ...args], { timeoutMs: GIT_TIMEOUT_MS, extraEnv: { GIT_NO_LAZY_FETCH: "1" } });
  return r.code === 0 ? r.stdout : null;
}

const firstLine = (out) => (out ?? "").split("\n")[0].trim();

// HEAD and the remote-tracking refs at it: the push (or gh's own push) put it on the remote.
async function pushedHead(root) {
  const [head, refs] = await Promise.all([git(root, ["rev-parse", "HEAD"]), git(root, ["for-each-ref", "--points-at", "HEAD", "--format=%(refname)", "refs/remotes/"])]);
  const sha = firstLine(head);
  const names = (refs ?? "").split("\n").filter(Boolean);
  return SHA.test(sha) && names.length ? { sha, refs: names } : null;
}

// Every remote-tracking ref as [name, sha], for the snapshot the before-Bash hook keeps; null when git can't say.
export async function remoteRefs(root) {
  const out = await git(root, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/"]);
  if (out === null) return null;
  return out.split("\n").filter(Boolean).map((line) => line.split(" ")).filter(([name, sha]) => name && SHA.test(sha ?? ""));
}

// The default branch's remote-tracking ref: origin/HEAD's target, else origin/main, else origin/master.
async function defaultBranch(root) {
  const out = await git(root, ["for-each-ref", "--format=%(refname) %(symref)", ...DEFAULT_BRANCHES]);
  const rows = (out ?? "").split("\n").filter(Boolean).map((line) => line.split(" "));
  const [, target] = rows.find(([name]) => name === DEFAULT_BRANCHES[0]) ?? [];
  if (target) return target;
  return DEFAULT_BRANCHES.slice(1).find((name) => rows.some(([n]) => n === name)) ?? null;
}

// Where the pushed work starts: the merge base with the default branch, or, for a git push to the default branch
// itself, where that branch was before. A pull request never starts at the default branch's own head.
async function pushBase(root, head, kind) {
  const branch = await defaultBranch(root);
  if (!branch) return null;
  const base = firstLine(await git(root, ["merge-base", head, branch]));
  if (!SHA.test(base)) return null;
  if (base !== head) return base;
  if (kind !== "push") return null;
  const before = firstLine(await git(root, ["rev-parse", "--verify", "-q", `${branch}@{1}`]));
  return SHA.test(before) && before !== head ? before : null;
}

// The flows' mapped commit, when this clone has it and it is an ancestor of the pushed head; a mapped commit newer than
// the branch point would make the diff show the default branch's later changes in reverse.
async function mappedAncestor(root, sha, head) {
  if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/.test(sha)) return false;
  if ((await git(root, ["cat-file", "-e", `${sha}^{commit}`])) === null) return false;
  return (await git(root, ["merge-base", "--is-ancestor", sha, head])) !== null;
}

// The files the push changed, plain and not sensitive, at most 50.
async function changedFiles(root, base, head) {
  const out = await git(root, ["diff", ...DIFF, "--name-only", "-z", base, head]);
  if (out === null) return null;
  const names = out.split("\u0000").filter((name) => name !== "" && plainPath(name));
  return names.slice(0, MAX_PUSH_FILES);
}

// A path the server's plainPath takes (one it refuses would fail the whole push hint), and not a sensitive one.
export function plainPath(name) {
  if (typeof name !== "string" || name === "" || name.length > MAX_PUSH_PATH) return false;
  if (NOT_PLAIN.test(name) || name.startsWith("/")) return false;
  if (name.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  return !isSensitivePath(name);
}

// { start, end } ranges per file, on the `from` side of an -U0 diff. Hunk bodies are skipped by count, so a removed
// line that reads "-- a/x" is never taken for a header.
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
  const first = Math.max(start, 1);
  return { start: first, end: count === 0 ? first : start + count - 1 };
}

const rangeText = ({ start, end }) => (start === end ? `${start}` : `${start}-${end}`);
const linesText = (ranges) => ranges.map(rangeText).join(",");

// Ranges with NEAR or fewer unchanged lines between them joined into one.
function joinNear(ranges) {
  const out = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && r.start - last.end - 1 <= NEAR) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

// A file's ranges within the server's 1,000 characters: as they are when they fit, else with near ones joined, else the
// first ones that fit.
function fittedRanges(ranges) {
  if (linesText(ranges).length <= MAX_PUSH_LINES) return ranges;
  const joined = joinNear(ranges);
  const kept = [];
  let length = -1;
  for (const r of joined) {
    length += rangeText(r).length + 1;
    if (length > MAX_PUSH_LINES) break;
    kept.push(r);
  }
  return kept;
}

// Each file within its 1,000 characters, then at most 200 ranges across the files, in order; a file left with none is
// dropped.
export function capped(byFile) {
  const files = [];
  let left = MAX_PUSH_RANGES;
  for (const [path, ranges] of byFile) {
    const kept = fittedRanges(ranges).slice(0, left);
    if (kept.length === 0) break;
    files.push({ path, lines: linesText(kept) });
    left -= kept.length;
  }
  return files;
}

// The files with their changed lines on the `from` side of from..head.
export async function rangesFrom(root, from, head, paths) {
  const patch = await git(root, ["--literal-pathspecs", "diff", ...DIFF, "-U0", "--src-prefix=a/", "--dst-prefix=b/", from, head, "--", ...paths]);
  return patch === null ? null : capped(changedRanges(patch, new Set(paths)));
}

// { head, base, from, paths, files } for a push in the repo at root, or null when HEAD isn't on a remote, a git push
// moved no remote-tracking ref (refWasAt(name, sha) says where each was before), or nothing plain changed.
// from is the flows' mapped commit when this clone has it as an ancestor of head, else where the pushed work starts.
export async function pushChanges(root, mappedCommit, { kind = "push", refWasAt = null } = {}) {
  const pushed = await pushedHead(root);
  if (!pushed) return null;
  if (kind === "push" && (!refWasAt || pushed.refs.every((name) => refWasAt(name, pushed.sha)))) return null;
  const head = pushed.sha;
  const base = await pushBase(root, head, kind);
  if (!base) return null;
  const [paths, mapped] = await Promise.all([changedFiles(root, base, head), mappedAncestor(root, mappedCommit, head)]);
  if (!paths?.length) return null;
  const from = mapped ? mappedCommit : base;
  const files = await rangesFrom(root, from, head, paths);
  return files?.length ? { head, base, from, paths, files } : null;
}
