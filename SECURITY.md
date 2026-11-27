# Security

This plugin runs on your machine inside Claude Code, so we treat every change to it like product code.

## Reporting a vulnerability

Please report it privately through GitHub: open this repository's **Security** tab and choose **Report a vulnerability**. Don't open a public issue.

Tell us what you found, how to reproduce it, and what it could let someone do. We'll acknowledge your report, keep you updated while we fix it, and credit you when the fix ships if you'd like.

## What's in scope

- The `flowmaps` command and the hooks in `bin/` and `lib/`: sign-in, token storage, what the hooks send to Flowmaps and what they add to Claude's context.
- The plugin's manifests and MCP settings.

Problems in the Flowmaps service itself (the web app, the MCP server) are in scope too: report them the same way.

## How the plugin is built to stay safe

- No dependencies: only Node's built-in modules, and nothing is downloaded while it runs.
- No secrets in the repository. Sign-in is a public OAuth client with PKCE, and your token is kept only in your OS keychain. Like any command-line tool's keychain item, any program running as you can read it; the token can only read Flowmaps.
- Sign-in addresses are accepted only on the hosts the plugin declares, over https.
- The hooks send a repo's name, a file's path, line numbers and a commit, never file contents, and never ask about sensitive-looking paths.
- Only Flowmaps' own hint lines reach Claude, stripped of non-printing characters, checked against a plain shape and capped in length; the plugin adds no text of its own from your repo.
