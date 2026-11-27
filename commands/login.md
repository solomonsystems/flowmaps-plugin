---
description: Sign in to Flowmaps so the plugin can show flow hints
argument-hint: "[production|staging]"
allowed-tools: Bash(flowmaps login*), Bash(node *flowmaps.mjs login*)
---

Sign the person in to Flowmaps for the plugin's flow hints.

Run `flowmaps login $ARGUMENTS` with the Bash tool, with a timeout of 300000 ms: it opens the browser and waits until the person finishes signing in. If `flowmaps` isn't found, run `node "${CLAUDE_PLUGIN_ROOT}/bin/flowmaps.mjs" login $ARGUMENTS` instead.

Then tell the person, in one line, whether sign-in worked. If it printed a sign-in page address because no browser opened, show them that address. Never print, read or search for the saved token.
