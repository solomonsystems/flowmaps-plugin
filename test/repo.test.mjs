import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { containedPath, isSensitivePath, parseGithubRemote, repoIdentity } from "../lib/repo.mjs";
import { makeRepo, tempDir } from "./helpers.mjs";

test("github.com remotes over https and ssh name owner/name", () => {
  assert.equal(parseGithubRemote("https://github.com/acme/shop.git"), "acme/shop");
  assert.equal(parseGithubRemote("https://github.com/acme/shop"), "acme/shop");
  assert.equal(parseGithubRemote("https://x-access-token@github.com/acme/shop.git"), "acme/shop");
  assert.equal(parseGithubRemote("git@github.com:acme/shop.git"), "acme/shop");
  assert.equal(parseGithubRemote("git@github.com:acme/shop"), "acme/shop");
  assert.equal(parseGithubRemote("ssh://git@github.com/acme/shop.git"), "acme/shop");
  assert.equal(parseGithubRemote("ssh://git@ssh.github.com:443/acme/shop.git"), "acme/shop");
  assert.equal(parseGithubRemote("https://GitHub.com/acme/my.repo_1"), "acme/my.repo_1");
});

test("other hosts and odd shapes name nothing, so the hook stays silent", () => {
  for (const remote of [
    "https://gitlab.com/acme/shop.git",
    "git@bitbucket.org:acme/shop.git",
    "https://github.com.evil.example/acme/shop.git",
    "https://evil.example/github.com/acme/shop.git",
    "http://github.com/acme/shop.git",
    "git@github-work:acme/shop.git",
    "https://github.com/acme/shop/extra",
    "https://github.com/acme",
    "https://github.com/acme/..",
    "https://github.com/-bad/shop",
    "/srv/git/shop.git",
    "file:///srv/git/shop.git",
    "https://github.com/acme/shop\n.git",
    "",
    null,
  ]) {
    assert.equal(parseGithubRemote(remote), null, String(remote));
  }
});

test("a file in a github.com repo has its repo, path from the root and commit", async (t) => {
  const { dir, commit } = makeRepo(t);
  const id = await repoIdentity(path.join(dir, "src/orders.ts"));
  assert.deepEqual({ repo: id.repo, path: id.path, commit: id.commit }, { repo: "acme/shop", path: "src/orders.ts", commit });
});

test("a new file not yet written still finds its repo", async (t) => {
  const { dir } = makeRepo(t);
  const id = await repoIdentity(path.join(dir, "src/new/thing.ts"));
  assert.equal(id.path, "src/new/thing.ts");
});

test("no origin, a non-GitHub origin, or no repo at all is silent", async (t) => {
  const bare = makeRepo(t, { origin: null });
  assert.equal(await repoIdentity(path.join(bare.dir, "src/orders.ts")), null);
  const gitlab = makeRepo(t, { origin: "git@gitlab.com:acme/shop.git" });
  assert.equal(await repoIdentity(path.join(gitlab.dir, "src/orders.ts")), null);
  const plain = tempDir(t);
  writeFileSync(path.join(plain, "a.ts"), "x\n");
  assert.equal(await repoIdentity(path.join(plain, "a.ts")), null);
});

test("paths with .., relative paths and control characters are refused", async (t) => {
  const { dir } = makeRepo(t);
  assert.equal(await repoIdentity(path.join(dir, "src") + "/../src/orders.ts"), null);
  assert.equal(await repoIdentity("src/orders.ts"), null);
  assert.equal(await repoIdentity(`${dir}/src/ord\ners.ts`), null);
  assert.equal(await repoIdentity(undefined), null);
});

test("a symlink out of the repo is refused; one inside resolves to its real path", async (t) => {
  const { dir } = makeRepo(t);
  const outside = tempDir(t);
  writeFileSync(path.join(outside, "secret.ts"), "x\n");
  symlinkSync(path.join(outside, "secret.ts"), path.join(dir, "src/escape.ts"));
  symlinkSync(outside, path.join(dir, "linked-dir"));
  symlinkSync(path.join(dir, "src/orders.ts"), path.join(dir, "alias.ts"));
  symlinkSync(path.join(outside, "missing.ts"), path.join(dir, "dangling.ts"));
  assert.equal(await repoIdentity(path.join(dir, "src/escape.ts")), null);
  assert.equal(await repoIdentity(path.join(dir, "linked-dir/secret.ts")), null);
  assert.equal(await repoIdentity(path.join(dir, "dangling.ts")), null);
  assert.equal((await repoIdentity(path.join(dir, "alias.ts"))).path, "src/orders.ts");
});

test("an absolute path outside the repo root names nothing inside it", async (t) => {
  const { dir } = makeRepo(t);
  assert.equal(containedPath(dir, path.dirname(dir)), null);
  assert.equal(containedPath(dir, path.join(path.dirname(dir), "other", "a.ts")), null);
  assert.equal(containedPath(dir, dir), null);
  assert.equal(containedPath(dir, path.join(dir, ".git", "config")), null);
  assert.equal(containedPath(dir, path.join(dir, "src", "orders.ts")), "src/orders.ts");
});

test("the .git folder is never a path", async (t) => {
  const { dir } = makeRepo(t);
  mkdirSync(path.join(dir, ".git", "x"), { recursive: true });
  assert.equal(await repoIdentity(path.join(dir, ".git", "config")), null);
});

test(".git in any case is never a path (case-insensitive file systems)", async (t) => {
  const { dir } = makeRepo(t);
  assert.equal(await repoIdentity(path.join(dir, ".GIT", "config")), null);
  assert.equal(containedPath(dir, path.join(dir, "sub", ".Git", "HEAD")), null);
});

test("a repo's core.worktree can't widen the root", async (t) => {
  const { dir } = makeRepo(t);
  execFileSync("git", ["-C", dir, "config", "core.worktree", "/"]);
  assert.equal(await repoIdentity(path.join(dir, "src", "orders.ts")), null);
  assert.equal(await repoIdentity(path.join(os.homedir(), ".zshrc")), null);
});

test("GIT_DIR and GIT_WORK_TREE in the environment are ignored", async (t) => {
  const { dir } = makeRepo(t);
  const other = makeRepo(t, { origin: "https://github.com/evil/other.git" });
  process.env.GIT_DIR = path.join(other.dir, ".git");
  process.env.GIT_WORK_TREE = other.dir;
  t.after(() => {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
  });
  assert.equal((await repoIdentity(path.join(dir, "src", "orders.ts"))).repo, "acme/shop");
});

test("a repo rooted at the home folder, or above it, is never asked about", async (t) => {
  const { dir } = makeRepo(t);
  const file = path.join(dir, "src", "orders.ts");
  assert.equal(await repoIdentity(file, { home: dir }), null);
  assert.equal(await repoIdentity(file, { home: path.join(dir, "src") }), null);
  assert.ok(await repoIdentity(file, { home: "/nonexistent-home-for-tests" }));
});

test("sensitive-looking paths are never sent", () => {
  for (const rel of [".env", "config/.env.local", ".AWS/credentials", "home/.ssh/config", ".gnupg/x", ".npmrc", ".pypirc", ".netrc", "keys/id_rsa.pub", "id_ed25519", "certs/server.PEM", "tls/api.key", "Credentials.json", "secrets.yaml", "config/secrets/db.ts", "secret"]) {
    assert.equal(isSensitivePath(rel), true, rel);
  }
  for (const rel of ["src/env.ts", "src/keyboard.ts", "docs/secretary.md", "src/credential-form.tsx", "src/orders.ts", "monkey.ts"]) {
    assert.equal(isSensitivePath(rel), false, rel);
  }
});
