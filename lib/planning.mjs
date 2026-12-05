// When an agent is planning. Claude Code has no single signal: plan mode marks hooks with permission_mode "plan", a
// Plan subagent plans (and an Explore one does plan mode's reading, in a session seen in plan mode), and skills plan by
// writing a plan or spec Markdown file.
const PLANNING_AGENTS = new Set(["Plan", "Explore"]);
const MARKDOWN_FILE = /\.(?:md|mdx|markdown)$/i;
const PLAN_WORD = /(?:^|[^a-z])(?:plans?|planning|specs?|specifications?)(?:[^a-z]|$)/i;
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

export const inPlanMode = (input) => input?.permission_mode === "plan";

export const isPlanningAgent = (input) => PLANNING_AGENTS.has(input?.agent_type);

// A Markdown file whose name or one of its two parent folders says plan or spec: docs/features/x-plan.md, specs/x.md.
export function isPlanFile(file) {
  if (typeof file !== "string" || !MARKDOWN_FILE.test(file)) return false;
  const parts = file.split(/[\\/]/).filter(Boolean);
  const name = parts.pop().replace(MARKDOWN_FILE, "");
  return [name, ...parts.slice(-2)].some((part) => PLAN_WORD.test(part));
}

export function writesPlan(input) {
  return WRITE_TOOLS.has(input?.tool_name) && isPlanFile(input?.tool_input?.file_path);
}

export const planFileOf = (input) => (writesPlan(input) ? input.tool_input.file_path : undefined);
