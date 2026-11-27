#!/usr/bin/env node
// The Flowmaps plugin's command. The hooks run it as `node bin/flowmaps.mjs hook <event>`.
import { main } from "../lib/cli.mjs";

const code = await main(process.argv.slice(2));
process.exitCode = code ?? 0;
