// The repo a file belongs to, as Flowmaps names it: owner/name on github.com, the path from the repo root, the commit.
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

const GIT_TIMEOUT_MS = 1000;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

// fsmonitor is off so a repo's config can't make this run a program.
function git(dir, args) {
  return new Promise((resolve) => {
    const argv = ["-c", "core.fsmonitor=false", "-C", dir, ...args];
    execFile("git", argv, { timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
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

// The path from the repo root in / form, or null when the real path leaves the root.
export function containedPath(realRoot, realFile) {
  const rel = path.relative(realRoot, realFile);
  if (!rel || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts[0] === ".." || parts[0] === ".git") return null;
  if (CONTROL.test(rel)) return null;
  return parts.join("/");
}

// A file path Claude Code gave a tool: absolute, with no .. segment to normalise away before symlinks resolve.
function isPlainAbsolute(filePath) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return false;
  if (CONTROL.test(filePath)) return false;
  return !filePath.split(/[\\/]/).includes("..");
}

// { repo, path, commit, realFile } for a file in a github.com repo; null for anything else.
export async function repoIdentity(filePath) {
  if (!isPlainAbsolute(filePath)) return null;
  const realFile = await realFilePath(filePath);
  if (!realFile) return null;
  const start = await directoryOf(await existingAncestor(realFile));
  const root = await git(start, ["rev-parse", "--show-toplevel"]);
  if (!root) return null;
  const realRoot = await realpath(root);
  const rel = containedPath(realRoot, realFile);
  if (!rel) return null;
  const [remote, commit] = await Promise.all([git(realRoot, ["remote", "get-url", "origin"]), git(realRoot, ["rev-parse", "HEAD"])]);
  const repo = parseGithubRemote(remote);
  if (!repo) return null;
  const head = /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit ?? "") ? commit : undefined;
  return { repo, path: rel, commit: head, realFile };
}
