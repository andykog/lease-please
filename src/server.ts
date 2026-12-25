/** Connects the leases to Claude Code and Codex: an MCP server for the tools, whose hooks release leases when a turn ends. */

import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { serveMcp } from "./mcp.ts";
import type { ToolCall } from "./mcp.ts";
import { LeaseSession } from "./session.ts";
import { callTool, GUIDELINES, TOOLS } from "./tools.ts";
import type { ToolName } from "./tools.ts";

/**
 * The tool that the hooks in the plugin files call. It is not in the list of tools, so models don't see it.
 * Claude Code fills missing fields with empty text. Codex fails the hook, so there it gets only fields that always exist.
 */
const HOOK = "lease_hook";
type HookArguments =
  /** A lease tool is about to run. Claude Code adds its session, the subagent, if there is one, and the id of the tool call. */
  | { event: "call"; cwd: string; session?: string; agent?: string; call?: string }
  /** The turn is over. Claude Code adds its running tasks as JSON. */
  | { event: "end"; tasks?: string }
  /** The user stopped the turn. */
  | { event: "interrupt" }
  /** Claude Code only. In Codex, a subagent is a thread like any other. */
  | { event: "subagent-end"; agent: string };

/** An agent or subagent. Subagents of Claude Code share one server; Codex starts one for each. */
interface Agent {
  leases: LeaseSession;
  session?: string;
  /** Its folder at its last lease call. Missing if hooks don't run. */
  cwd?: string;
}

/** Id of the main agent in Claude Code. */
const MAIN = "main";
const agents = new Map<string, Agent>();
/** Claude Code only: which agent makes the tool call with this id. The call itself doesn't say. */
const callers = new Map<string, string>();

function getAgent(id: string): Agent {
  const agent = agents.get(id) ?? { leases: new LeaseSession() };
  agents.set(id, agent);
  return agent;
}

const threadOf = (meta: ToolCall["meta"]) => meta.threadId as string | undefined;

async function runHook(hook: HookArguments, meta: ToolCall["meta"]): Promise<void> {
  const thread = threadOf(meta);
  const main = thread ?? MAIN;
  if (hook.event === "call") {
    const { session, cwd, agent: subagent, call } = hook;
    const id = subagent || main;
    Object.assign(getAgent(id), { cwd, session: thread ?? (subagent ? `${session}/${subagent}` : session) });
    if (call) callers.set(call, id);
  } else if (hook.event === "end") {
    await Promise.all([agents.get(main)?.leases.endTurn(), hook.tasks && closeStoppedSubagents(hook.tasks)]);
  } else if (hook.event === "interrupt") {
    // Codex allows this hook 3 seconds, and a server can need longer to stop. So the hook doesn't wait.
    // Claude Code cancels the running calls just after the hook. They clean up themselves, but one can end in between.
    void sleep(100)
      .then(() => agents.get(main)?.leases.endTurn())
      .catch((error: Error) => console.error(`lease-please: ${error.message}`));
  } else {
    await agents.get(hook.agent)?.leases.endTurn();
  }
}

/** Claude Code runs no hook for a subagent that is stopped by the user or by another agent, but it leaves the list of tasks. */
async function closeStoppedSubagents(json: string): Promise<void> {
  const tasks = JSON.parse(json) as { id: string; type: string }[];
  if (tasks.some(({ type }) => type === "teammate")) return; // their ids are not documented to be agent ids
  const stopped = [...agents].filter(([id]) => id !== MAIN && !tasks.some((task) => task.id === id));
  for (const [id] of stopped) agents.delete(id);
  await Promise.all(stopped.map(([, { leases }]) => leases.close()));
}

async function runTool({ name, arguments: args, meta, signal, progress }: ToolCall): Promise<string> {
  const thread = threadOf(meta);
  const call = meta["claudecode/toolUseId"] as string | undefined;
  const caller = call && callers.get(call);
  if (call) callers.delete(call);
  const { leases, cwd, session } = getAgent(thread ?? caller ?? MAIN);
  const hooksRun = cwd !== undefined && (thread !== undefined || caller !== undefined);

  // Codex runs the server in the folder of the plugin, so only the hook knows where the agent works.
  if (thread && !hooksRun && name === "lease_exec") {
    throw new Error("lease_exec needs the hooks of lease-please, and they don't run. Ask the user to trust them in /hooks. Until then, run the command in your own shell, and stop it before you release the lease.");
  }
  const fix = thread ? "Ask the user to trust them in /hooks" : "Tell the user";

  // Claude Code gives up on a call that says nothing for 30 minutes.
  let message = "Still working";
  const say = (text: string) => progress((message = text));
  const timer = setInterval(() => progress(message), 60_000);
  try {
    return await callTool(leases, name, args, {
      session: session ?? thread ?? process.env.CLAUDE_CODE_SESSION_ID ?? "unknown",
      cwd: cwd ?? (thread ? "an unknown folder" : process.cwd()),
      signal,
      say,
      ...(!hooksRun && { ending: `The hooks of lease-please don't run, so the lease does NOT end with your turn: release it yourself before you finish. ${fix}.` }),
    });
  } finally {
    clearInterval(timer);
  }
}

const annotations: Record<ToolName, object> = {
  lease_acquire: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  // Runs any shell command, outside the checks and the sandbox that the agent has for its shell.
  lease_exec: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  lease_release: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  lease_list: { readOnlyHint: true, openWorldHint: false },
};

const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name: string; version: string };

// Claude Code stops its servers with signals, and kills them half a second later.
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop.abort());

await serveMcp({
  info: { name, version },
  instructions: GUIDELINES.join("\n"),
  tools: Object.entries(TOOLS).map(([tool, { description, parameters }]) => ({
    name: tool,
    description,
    inputSchema: parameters,
    annotations: annotations[tool as ToolName],
  })),
  call: async (call) => {
    if (call.name !== HOOK) return runTool(call);
    await runHook(call.arguments as unknown as HookArguments, call.meta);
    return ""; // Codex accepts only JSON or nothing
  },
  close: async () => void (await Promise.all([...agents.values()].map(({ leases }) => leases.close()))),
  signal: stop.signal,
});
process.exit(0);
