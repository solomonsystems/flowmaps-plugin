---
description: Sign in to Flowmaps so the plugin can show flow hints
allowed-tools: Bash(flowmaps login)
---

Sign the person in to Flowmaps for the plugin's flow hints.

Run exactly `flowmaps login` with the Bash tool, with a timeout of 300000 ms: it opens the browser and waits until the person finishes signing in.

Then tell the person, in one line, whether sign-in worked. If it printed a sign-in page address because no browser opened, show them that address. Never print, read or search for the saved token.
