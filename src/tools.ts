/** The tools as every agent sees them: names, texts, parameters, and what they call. */

import type { AcquireParams, CallContext, ExecParams, LeaseSession } from "./session.ts";

interface Parameter {
  type: "string" | "integer" | "number";
  description?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

interface Tool {
  description: string;
  parameters: { type: "object"; properties: Record<string, Parameter>; required: string[]; additionalProperties: false };
  run: (session: LeaseSession, args: Record<string, unknown>, context: CallContext) => Promise<string>;
}

const parameters = (properties: Record<string, Parameter>, required: string[] = []): Tool["parameters"] => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const MAX_WAIT_MINUTES = 60;

export const TOOLS = {
  lease_acquire: {
    description:
      "Take exclusive use of something on this machine that agents can't share, such as a port, a desktop app or the screen. You choose the name. If another session holds that name, this waits until it is free. If others hold leases that you haven't seen, it takes nothing and shows them: check that yours is not one of them, then call again.",
    parameters: parameters(
      {
        name: { type: "string", description: "The thing, e.g. `port:3000`, `app:excel`, `browser-profile:work`, `screen`" },
        description: { type: "string", maxLength: 200, description: "What it is and what you use it for. Other agents read this to see if they need the same thing" },
        port: { type: "integer", minimum: 1, maximum: 65_535, description: "TCP port that you need it for. Not needed if the name is `port:<number>`" },
        wait_minutes: { type: "number", minimum: 0, maximum: MAX_WAIT_MINUTES, description: "How long to wait if another session holds it. Default 15" },
      },
      ["name", "description"],
    ),
    run: (session, args, context) => session.acquire(args as unknown as AcquireParams, context),
  },
  lease_exec: {
    description:
      "Run a command that stops when a lease ends, such as a dev server on a leased port, an emulator or a tunnel. Take the lease with lease_acquire first. Use this for such commands, not your shell: there they keep running after your turn and block the next session. If the lease has a port, this returns when the command listens on it. For a command that ends by itself, use your shell.",
    parameters: parameters(
      {
        lease: { type: "string", description: "Name of a lease that you hold" },
        command: { type: "string", minLength: 1, description: "Shell command to run in the current folder. It must stay in the foreground. Another command that runs on this lease is stopped first" },
      },
      ["lease", "command"],
    ),
    run: (session, args, context) => session.exec(args as unknown as ExecParams, context),
  },
  lease_release: {
    description: "Give back a lease so that other sessions can take it. Stops the command that runs on it. Without a name, gives back everything this session holds.",
    parameters: parameters({ name: { type: "string" } }),
    run: (session, args) => session.release(args.name as string | undefined),
  },
  lease_list: {
    description: "Show what all sessions on this machine hold now.",
    parameters: parameters({}),
    run: (session) => session.list(),
  },
} satisfies Record<string, Tool>;

export type ToolName = keyof typeof TOOLS;

/** When and how to use the tools. Nothing here about lease_exec: users can turn that tool off. The reply of lease_acquire mentions it. */
export const GUIDELINES = [
  "Call lease_acquire before you use something on this machine that can't be duplicated and that another agent may use too: a fixed port, a desktop app, a browser profile, the screen, a device. Don't lease what you can have for yourself, such as files. If a server can run on any port, pick a free port and don't lease it.",
  "In lease_acquire, name the thing and not your task: `port:3000`, `app:excel`, `browser-profile:work`, `screen`. If the user or the project gives a name for it, use that.",
  "Call lease_release as soon as you are done with the thing, and before you hand the work to a subagent: a subagent is another session and would wait for your lease. If you started something on it in your own shell, such as a server, stop that first. All leases end when your turn ends, so call lease_acquire again in a later turn.",
];

/** Checks the arguments and runs a tool. Returns the reply for the agent; the message of an error is for the agent too. */
export async function callTool(session: LeaseSession, name: string, args: Record<string, unknown>, context: CallContext): Promise<string> {
  if (!Object.hasOwn(TOOLS, name)) throw new Error(`There is no tool ${name}.`);
  const tool: Tool = TOOLS[name as ToolName];
  return tool.run(session, checkArguments(tool.parameters, args), context);
}

/** Not every agent checks arguments itself. Models often send null for an optional one that they leave out. */
function checkArguments({ properties, required }: Tool["parameters"], args: Record<string, unknown>): Record<string, unknown> {
  const given = Object.entries(args).filter(([, value]) => value !== undefined && value !== null);
  const problems = required.filter((name) => !given.some(([key]) => key === name)).map((name) => `\`${name}\` is missing`);
  for (const [name, value] of given) {
    const parameter = Object.hasOwn(properties, name) ? properties[name] : undefined;
    const problem = parameter ? findProblem(parameter, value) : "is not a parameter";
    if (problem) problems.push(`\`${name}\` ${problem}`);
  }
  if (problems.length > 0) throw new Error(`Invalid arguments: ${problems.join(", ")}.`);
  return Object.fromEntries(given);
}

function findProblem({ type, minimum = -Infinity, maximum = Infinity, minLength = 0, maxLength = Infinity }: Parameter, value: unknown): string | undefined {
  if (type === "string") {
    if (typeof value !== "string") return "must be a string";
    if (value.length < minLength) return "must not be empty";
    if (value.length > maxLength) return `must have at most ${maxLength} characters`;
    return undefined;
  }
  if (typeof value !== "number" || (type === "integer" && !Number.isInteger(value))) return `must be ${type === "integer" ? "a whole number" : "a number"}`;
  return value < minimum || value > maximum ? `must be from ${minimum} to ${maximum}` : undefined;
}
