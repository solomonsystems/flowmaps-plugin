# Flowmaps for Claude Code

[Flowmaps](https://flowmaps.ai) maps your repo's entry points (HTTP routes, RPCs, webhooks, queue consumers, scheduled jobs, CLI commands, GraphQL fields) into flows: a trigger, the steps in order, and the outcomes, with every step citing the lines of code behind it.

This plugin brings those flows into Claude Code:

- **The Flowmaps MCP server**, so Claude can find flows, read a flow or one step, see what an edit touches, and read a flow's history.
- **A `flowmaps` skill** that tells Claude when to use them: look up the flow before reading code, check what an edit affects before making it, and record what it learns that a flow doesn't say.
- **Hints.** Before Claude reads or edits a file, the plugin asks Flowmaps which flows cite those lines and adds one short line per flow, for example `Flowmaps: SubmitOrder s11 cites these lines. Call get_step for detail.` At the end of a task where Claude read code, it reminds Claude once that it can record what it learned.

Hints never block or slow down a tool: if Flowmaps doesn't answer within 300 ms, Claude carries on without one.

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

For each hint: the repo's name on GitHub (`owner/name`), the file's path from the repo root, the line numbers being read or edited, the commit you have checked out, and whether it's a read or an edit. **Never the contents of your files.**

Hints only happen in a git repo whose `origin` is on github.com. In any other folder the plugin sends nothing. It sends no analytics or telemetry of any kind.

## What it stores

- **Your sign-in**, in your OS keychain (the macOS Keychain, or the Secret Service on Linux, under the name `flowmaps-plugin`): an access token, a refresh token, when the access token expires, and which Flowmaps server it's for. Never in a file or an environment variable, and never printed.
- **Which flows it already mentioned** in each Claude Code session, so it names each one once: a small file per session in the plugin's data folder (`~/.claude/plugins/data/…`), removed after a week. It holds flow ids and file paths, no code and no tokens.

## Sign out

- `flowmaps logout` deletes the sign-in from your keychain.
- To revoke the plugin's access everywhere, open the Flowmaps MCP page and **Disconnect** the Flowmaps plugin. Its tokens stop working at once.

`flowmaps status` tells you whether you're signed in. Ask Claude to run either command, or run `node <plugin folder>/bin/flowmaps.mjs logout` in a terminal.

## Staging (Flowmaps staff)

1. Run `/plugin`, open the flowmaps plugin's settings, and set **Flowmaps server** to `https://staging.mcp.flowmaps.ai/mcp`. This points both the MCP server and the hints at staging.
2. Sign in to staging: `/flowmaps:login staging` or `flowmaps login staging`.

`FLOWMAPS_SERVER=staging` in the environment does the same for the hints and the `flowmaps` command.

## How it's built

The hints are one small Node.js program (`bin/flowmaps.mjs` and `lib/`) with no dependencies: only Node's built-in modules, and nothing downloaded while it runs. It decides nothing about your flows; what to show comes from Flowmaps. Run the tests with `npm test`.

The layout follows the [Agent Plugins](https://github.com/agentplugins/agent-plugins-spec) format (`plugin.json`, `mcp.json`, `skills/`), with Claude Code's own files in `.claude-plugin/`, `.mcp.json`, `hooks/` and `commands/`, so other agents can be added later.

## Privacy and security

- Privacy policy: https://flowmaps.ai/privacy
- Terms: https://flowmaps.ai/tos
- Reporting a vulnerability: see [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
