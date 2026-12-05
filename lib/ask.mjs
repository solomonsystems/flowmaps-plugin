// The ask after a push: the server's push answer, checked field by field, and the plugin's one fixed sentence built
// from it. The server sends ids, names and flags, never sentences.
import { isId, ownLine } from "./text.mjs";

const MAX_FLOWS = 3;
const MAX_STEPS = 3;
const MAX_UNCHECKED = 5;
const STEP_ID = /^[A-Za-z0-9_-]{1,16}$/;
// A name as hints show names: quoted in the plain endpoint charset (… where the server cut it short), or "a flow".
const NAME = /^"[A-Za-z0-9 /._\-:(){}…]{1,64}"$/;

function flowOf(f) {
  if (!f || !isId(f.flowId)) return null;
  const name = f.name === "a flow" || (typeof f.name === "string" && NAME.test(f.name)) ? f.name : null;
  if (!name || !Array.isArray(f.steps)) return null;
  const steps = f.steps.slice(0, MAX_STEPS);
  return steps.every((s) => typeof s === "string" && STEP_ID.test(s)) ? { flowId: f.flowId, name, steps } : null;
}

function parseBody(text) {
  try {
    const body = JSON.parse(text);
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

// { known: false }, or the answer with every field the ask needs; null for anything else, an older server's answer
// without the new fields included, so the plugin stays silent.
export function parsePush(text) {
  const body = typeof text === "string" ? parseBody(text) : null;
  if (!body) return null;
  if (body.known === false) return { known: false };
  if (body.known !== true || !Array.isArray(body.flows) || !Array.isArray(body.uncheckedAgentSteps)) return null;
  if (typeof body.canWrite !== "boolean" || typeof body.prHead !== "boolean") return null;
  const flows = body.flows.slice(0, MAX_FLOWS).map(flowOf);
  if (flows.includes(null)) return null;
  const unchecked = body.uncheckedAgentSteps.slice(0, MAX_UNCHECKED);
  if (!unchecked.every(isId)) return null;
  return { known: true, flows, unchecked, prHead: body.prHead, canWrite: body.canWrite };
}

function flowPart(flow) {
  const steps = flow.steps.length ? ` ${flow.steps.join(", ")}` : "";
  return `${flow.name} (flow ${flow.flowId})${steps}`;
}

// The ask, or null when it doesn't come out in the plain shape.
export function askLine(answer, head) {
  const named = answer.flows.map(flowPart).join("; ");
  const target = answer.flows.length === 1 ? `flow_id ${answer.flows[0].flowId}` : "that flow's flow_id";
  const parts = [
    `Flowmaps: your push changes lines that ${named} cite.`,
    `Add up to 3 agent steps for what you learned that these steps don't say: add_agent_step with ${target} and commit ${head}; none is fine.`,
  ];
  if (answer.unchecked.length) parts.push(`Unchecked agent steps on these lines: ${answer.unchecked.join(", ")} (check_agent_step).`);
  if (!answer.prHead) parts.push("Open a pull request first to cite your new code.");
  return ownLine(parts.join(" "));
}
