# Flowmaps for Claude Code

[Flowmaps](https://flowmaps.ai) maps your repo's entry points (HTTP routes, RPCs, webhooks, queue consumers, scheduled jobs, CLI commands, GraphQL fields) into flows: a trigger, the steps in order, and the outcomes, with every step citing the lines of code behind it.

This plugin brings those flows into Claude Code:

- **The Flowmaps MCP server**, so Claude can find flows, read a flow or one step, see what an edit touches, and read a flow's history.
- **A `flowmaps` skill** that tells Claude when to use them: look up the flow before reading code, check what an edit affects before making it, and record what it learns that a flow doesn't say.
- **Hints.** Before Claude reads or edits a file, the plugin asks Flowmaps which flows cite those lines and adds one short line per flow, for example `Flowmaps: SubmitOrder s11 cites these lines. Call get_step for detail.` A plain read in the shell (`cat`, `head`, `tail`, `nl`, `sed -n 10,40p`) counts as a read; the plugin only splits the command into words and never runs anything. Each agent, subagents included, gets its own hints.
- **Agent steps.** With a hint, up to two agent steps on those lines: the text of notes other agents wrote that another person checked, under a header marking them as data, and the id and lines of unchecked ones, so Claude reads those lines and confirms or disputes them.
- **Planning.** When Claude starts planning in a repo Flowmaps knows (plan mode, a Plan subagent, an Explore subagent in a session that has been in plan mode, or writing a plan or spec), one line points it at the affected flows first and asks for a "Behaviour changes" section in the plan.
- **After a push.** After `git push` or `gh pr create` succeeds, Flowmaps names the flows whose cited lines the push changed, and the plugin asks Claude for up to 3 agent steps on what it learned that those flows don't say, at most 3 times an agent. A push that sent nothing new (already up to date, a dry run, only tags or a delete) asks nothing. Nothing runs when Claude finishes, so a session never ends on an extra turn.
- **What changed since your last session.** When a session starts in a repo, Flowmaps adds one line on how many of its flows changed behaviour since your last session there (the last week, the first time), naming up to two, for example `Flowmaps: 3 flows in this repo changed behaviour since 2026-11-20T09:00:00Z: "POST /orders", "CancelOrder" and 1 more. Call changes with since 2026-11-20T09:00:00Z for what changed.` Nothing changed: no line.

Hints never hold a tool up for long: Claude waits for one only the first time it reads a file in a session and before each edit, at most 1.5 seconds, and if Flowmaps doesn't answer in time, Claude carries on without one.

What it costs: Claude Code starts the plugin's Node program before and after every Bash command, when every prompt is sent, and when a Plan or Explore subagent starts, as well as before each Read and edit. Each start takes about a tenth of a second on a recent Mac and sends nothing unless there is something to ask: a plain file read, a push, or plan mode in a repo Flowmaps knows. Before a `git push` it also notes where the remote-tracking branches are (with git, on your machine), so it can tell afterwards whether the push moved one. After a push or a new pull request, Claude may wait up to 4 seconds for the ask, since the tool has already run and the server may check with GitHub.

## Install

In Claude Code:

```
/plugin marketplace add solomonsystems/flowmaps-plugin
/plugin install flowmaps@flowmaps
```

You need Node.js 20 or later, and macOS or Linux. On Linux, sign-in uses `secret-tool` from libsecret (for example `apt install libsecret-tools`).

## Sign in

There are two sign-ins, one for each part:

1. **The MCP server.** Run `/mcp` in Claude Code, pick `flowmaps` and sign in. Claude Code keeps that sign-in itself.
2. **The hints.** Run `/flowmaps:login` in Claude Code. It runs `flowmaps login`, which is on Claude's command path while the plugin is enabled. Your browser opens Flowmaps; sign in and choose the workspaces the plugin may read. The plugin shows up as **Flowmaps plugin** among your connected agents on the Flowmaps MCP page. It can only read.

Until you sign in, the hints stay quiet and Claude Code shows one reminder per session.

## What the plugin sends to Flowmaps

For each hint: the repo's name on GitHub (`owner/name`), the file's path from the repo root, the line numbers being read or edited, the commit you have checked out, and whether it's a read or an edit. At a session's start: the repo's name and when your last session there started. After a push or a new pull request: the pushed commit, the commit its line numbers are counted from, and the changed files' paths with their changed line numbers (at most 50 files), worked out with git from commit to commit in the repo of Claude's working directory (or a worktree of it); when Flowmaps says the flows were mapped at other commits, once more with the line numbers counted from where the pushed work starts. **Never the contents of your files, your prompts or your commands.**

It asks only about files in a git repo whose `origin` is on github.com. It never asks about:

- a repo whose root is your home folder (or the folder above it);
- files whose path looks sensitive, such as `.env` files, `.aws`, `.ssh`, `.gnupg`, `.npmrc`, `.pypirc`, `.netrc`, `id_rsa`, `*.pem`, `*.key`, `credentials*` or `secrets*`, and every name on the list of secret files Flowmaps itself never reads (for example `*.tfvars`, `gradle.properties`, `auth.json`, kubeconfigs and service-account keys);
- for a day, a repo Flowmaps says it doesn't know.

It sends no analytics or telemetry of any kind.

## What it stores, and who can read it

- **Your sign-in**, in your OS keychain (the macOS Keychain, or the Secret Service on Linux) under the name `flowmaps-plugin`: an access token, a refresh token, when the access token expires, and which server it's for. The plugin never writes it to a file or an environment variable, and never prints it.
- Like any command-line tool's keychain item, **any program running as you can read it**, Claude's own shell included (for example with the `security` command on macOS). What it can do is limited: it can only read the Flowmaps workspaces you chose when you signed in, and it can't write or change anything. Sign out or disconnect (below) to end it.
- **Which flows and agent steps it already mentioned** to each agent of a Claude Code session, so it names each one once, how often it asked after a push, whether the session has been in plan mode, the commit a repo's flows were mapped at, where the remote-tracking branches were before the latest `git push` (as short hashes), and the repos Flowmaps said it doesn't know: small files in the plugin's data folder (`~/.claude/plugins/data/...`), each written under a lock file so parallel subagents don't lose each other's entries (when the lock is busy, a hint still shows and may show again; only the ask after a push is skipped). Session files are removed after a week. They hold flow and agent-step ids, commits, repo names and file paths, never code or tokens.

When the access token expires, the plugin refreshes it in the background and skips that one hint, so a hint never waits on a sign-in.

## Sign out

- Ask Claude to run `flowmaps logout`. It deletes the sign-in from your keychain.
- To revoke the plugin's access everywhere, open the Flowmaps MCP page and **Disconnect** the Flowmaps plugin. Its tokens stop working at once.

`flowmaps status` tells you whether you're signed in.

## Which server

The plugin talks only to Flowmaps at `https://mcp.flowmaps.ai`. There is no setting or option to point it anywhere else, so a project's settings can't send your repo names and paths to another server.

## How it's built

The hints are one small Node.js program (`bin/flowmaps.mjs` and `lib/`) with no dependencies: only Node's built-in modules, and nothing downloaded while it runs. It decides nothing about your flows; what to show comes from Flowmaps. Run the tests with `npm test`.

The layout follows the [Agent Plugins](https://github.com/agentplugins/agent-plugins-spec) format (`plugin.json`, `mcp.json`, `skills/`), with Claude Code's own files in `.claude-plugin/`, `.mcp.json`, `hooks/` and `commands/`, so other agents can be added later.

## Privacy and security

- Privacy policy: https://flowmaps.ai/privacy
- Terms: https://flowmaps.ai/tos
- Reporting a vulnerability: see [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
