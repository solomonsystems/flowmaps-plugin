// The repo a file belongs to, as Flowmaps names it: owner/name on github.com, the path from the repo root, the commit.
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GIT_TIMEOUT_MS } from "./config.mjs";
import { runChild } from "./proc.mjs";
import { deniedByServer } from "./secret-files.mjs";

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

// Files whose very path could say too much: never asked about, whatever their contents.
const SENSITIVE_SEGMENT = [
  /^\.git$/,
  /^\.env/,
  /^\.(aws|ssh|gnupg|npmrc|pypirc|netrc|docker|kube)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /\.(pem|key|p12|pfx)$/,
  /^credentials/,
  /^secrets?([._-]|$)/,
];

// fsmonitor is off so a repo's config can't make this run a program; GIT_* variables are dropped by runChild.
async function git(dir, args) {
  const r = await runChild("git", ["-c", "core.fsmonitor=false", "-C", dir, ...args], { timeoutMs: GIT_TIMEOUT_MS });
  return r.code === 0 ? r.stdout.trim() : null;
}

function ownerName(owner, name) {
  const repo = name.replace(/\.git$/, "");
  if (!OWNER.test(owner) || !NAME.test(repo)) return null;
  if (repo === "." || repo === "..") return null;
  return `${owner}/${repo}`;
}

function fromUrl(remote) {
  let url;
  try {
    url = new URL(remote);
  } catch {
    return null;
  }
  const hosts = url.protocol === "ssh:" ? ["github.com", "ssh.github.com"] : ["github.com"];
  if (!["https:", "ssh:"].includes(url.protocol)) return null;
  if (!hosts.includes(url.hostname.toLowerCase())) return null;
  const parts = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return ownerName(parts[0], parts[1]);
}

// scp-like form: git@github.com:owner/name.git
function fromScp(remote) {
  const m = /^(?:[A-Za-z0-9._-]+@)?([^:/\s]+):([^/\s]+)\/([^/\s]+?)\/?$/.exec(remote);
  if (!m || m[1].toLowerCase() !== "github.com") return null;
  return ownerName(m[2], m[3]);
}

// owner/name for a github.com remote over https or ssh; null for anything else, so other hosts stay silent.
export function parseGithubRemote(remote) {
  if (typeof remote !== "string" || CONTROL.test(remote)) return null;
  const value = remote.trim();
  if (value.includes("://")) return fromUrl(value);
  return fromScp(value);
}

async function exists(p) {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

// The deepest part of the path that exists, so a Write to a new file still finds its repo.
async function existingAncestor(abs) {
  let dir = abs;
  while (!(await exists(dir))) {
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return dir;
}

// The file's real path: symlinks resolved, with the part that doesn't exist yet appended.
// A dangling symlink has no real path, so it reads as outside.
async function realFilePath(abs) {
  const base = await existingAncestor(abs);
  if (!base) return null;
  try {
    const real = await realpath(base);
    return path.join(real, path.relative(base, abs));
  } catch {
    return null;
  }
}

async function directoryOf(p) {
  const info = await lstat(p);
  return info.isDirectory() ? p : path.dirname(p);
}

// The nearest folder holding .git, found without git, so a repo's own config (core.worktree) can't move the root.
async function nearestGitRoot(start) {
  let dir = start;
  for (;;) {
    if (await exists(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The plugin's own segment rules, and every name the server's deny list refuses, so no such name is ever sent.
export function isSensitivePath(rel) {
  if (rel.split("/").some((segment) => SENSITIVE_SEGMENT.some((re) => re.test(segment.toLowerCase())))) return true;
  return deniedByServer(rel);
}

// The path from the repo root in / form, or null when the real path leaves the root or names a sensitive file.
export function containedPath(realRoot, realFile) {
  const rel = path.relative(realRoot, realFile);
  if (!rel || path.isAbsolute(rel) || CONTROL.test(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts[0] === "..") return null;
  const posix = parts.join("/");
  return isSensitivePath(posix) ? null : posix;
}

// A repo at the filesystem root, the home folder or above it would make every file in it look like repo code.
async function isTooBroad(root, home) {
  const realHome = await realpath(home).catch(() => home);
  const rel = path.relative(root, realHome);
  return root === path.parse(root).root || rel === "" || !rel.startsWith("..");
}

// A file path Claude Code gave a tool: absolute, with no .. segment to normalise away before symlinks resolve.
function isPlainAbsolute(filePath) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return false;
  if (CONTROL.test(filePath)) return false;
  return !filePath.split(/[\\/]/).includes("..");
}

async function repoRoot(realFile, home) {
  const start = await directoryOf(await existingAncestor(realFile));
  const [reported, found] = await Promise.all([git(start, ["rev-parse", "--show-toplevel"]), nearestGitRoot(start)]);
  if (!reported || !found) return null;
  const [realReported, realFound] = await Promise.all([realpath(reported), realpath(found)]);
  if (realReported !== realFound) return null;
  return (await isTooBroad(realFound, home)) ? null : realFound;
}

// { repo, path, commit, realFile } for a file in a github.com repo; null for anything else.
export async function repoIdentity(filePath, { home = os.homedir() } = {}) {
  if (!isPlainAbsolute(filePath)) return null;
  const realFile = await realFilePath(filePath);
  if (!realFile) return null;
  const root = await repoRoot(realFile, home);
  if (!root) return null;
  const rel = containedPath(root, realFile);
  if (!rel) return null;
  const [remote, commit] = await Promise.all([git(root, ["remote", "get-url", "origin"]), git(root, ["rev-parse", "HEAD"])]);
  const repo = parseGithubRemote(remote);
  if (!repo) return null;
  const head = /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit ?? "") ? commit : undefined;
  return { repo, path: rel, commit: head, realFile };
}

// { repo, commit, root } for the github.com repo a folder is in (a session's cwd); null for anything else.
export async function repoOfDirectory(dir, { home = os.homedir() } = {}) {
  if (!isPlainAbsolute(dir)) return null;
  const real = await realpath(dir).catch(() => null);
  if (!real) return null;
  const root = await repoRoot(real, home);
  if (!root) return null;
  const [remote, commit] = await Promise.all([git(root, ["remote", "get-url", "origin"]), git(root, ["rev-parse", "HEAD"])]);
  const repo = parseGithubRemote(remote);
  if (!repo) return null;
  const head = /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit ?? "") ? commit : undefined;
  return { repo, commit: head, root };
}
