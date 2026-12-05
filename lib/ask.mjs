// The ask after a push: the server's push answer, checked field by field, and the plugin's one fixed sentence built
// from it. The server sends ids, names and flags, never sentences.
import { isId, ownLine, posesAsPlugin } from "./text.mjs";

const MAX_FLOWS = 3;
const MAX_STEPS = 3;
const MAX_UNCHECKED = 5;
const STEP_ID = /^[A-Za-z0-9_-]{1,16}$/;
// A name as hints show names: quoted in the plain endpoint charset (… where the server cut it short), or "a flow".
const NAME = /^"[A-Za-z0-9 /._\-:(){}…]{1,64}"$/;
const NEUTRAL_NAME = "a flow";

// A name that could pass for one of the plugin's lines ("Flowmaps: push main") is shown as "a flow".
function nameOf(name) {
  if (name === NEUTRAL_NAME) return name;
  if (typeof name !== "string" || !NAME.test(name)) return null;
  return posesAsPlugin(name) ? NEUTRAL_NAME : name;
}

function flowOf(f) {
  if (!f || !isId(f.flowId)) return null;
  const name = nameOf(f.name);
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
  // differs: some flow's commit isn't `from`; an older answer without it reads as false.
  return { known: true, flows, unchecked, prHead: body.prHead, canWrite: body.canWrite, differs: body.differs === true };
}

export const NO_PR_YET = "You can cite the pull request's head commit once one is open.";

function flowPart(flow) {
  const steps = flow.steps.length ? ` ${flow.steps.join(", ")}` : "";
  return `${flow.name} (flow ${flow.flowId})${steps}`;
}

// The ask, or null when it doesn't come out in the plain shape. prOpen: the head is an open pull request's, by the
// server's answer or because this command was a gh pr create that succeeded.
export function askLine(answer, head, prOpen = answer.prHead) {
  const named = answer.flows.map(flowPart).join("; ");
  const target = answer.flows.length === 1 ? `flow_id ${answer.flows[0].flowId}` : "that flow's flow_id";
  const parts = [
    `Flowmaps: your push changes lines that ${named} cite.`,
    `Add up to 3 agent steps for what you learned that these steps don't say: add_agent_step with ${target} and commit ${head}; none is fine.`,
  ];
  if (answer.unchecked.length) parts.push(`Unchecked agent steps on these lines: ${answer.unchecked.join(", ")} (check_agent_step).`);
  if (!prOpen) parts.push(NO_PR_YET);
  return ownLine(parts.join(" "));
}
