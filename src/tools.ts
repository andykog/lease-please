/** The tools as every agent sees them: names, texts, parameters, and what they call. */

import type { AcquireParams, CallContext, LeaseSession } from "./session.ts";

interface Parameter {
  type: "string" | "integer" | "number";
  description?: string;
  minimum?: number;
  maximum?: number;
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
      "Take exclusive use of something on this machine that agents can't share. Waits while another session holds that name. If others hold leases that you haven't seen in this turn, it takes nothing and shows them first.",
    parameters: parameters(
      {
        name: { type: "string", description: "The thing, e.g. `port:3000` or `app:excel`" },
        description: { type: "string", maxLength: 200, description: "What it is and what you use it for. Other agents read this" },
        port: { type: "integer", minimum: 1, maximum: 65_535, description: "TCP port that you need, if the name isn't `port:<number>`" },
        wait_minutes: { type: "number", minimum: 0, maximum: MAX_WAIT_MINUTES, description: "Default 15" },
      },
      ["name", "description"],
    ),
    run: (session, args, context) => session.acquire(args as unknown as AcquireParams, context),
  },
  lease_release: {
    description: "Give back a lease. Without a name, gives back all of yours.",
    parameters: parameters({ name: { type: "string" } }),
    run: (session, args) => session.release(args.name as string | undefined),
  },
  lease_list: {
    description: "Show what all sessions hold.",
    parameters: parameters({}),
    run: (session) => session.list(),
  },
} satisfies Record<string, Tool>;

export type ToolName = keyof typeof TOOLS;

/** When and how to use the tools. They are always in the context of the agent, so keep them short. */
export const GUIDELINES = [
  "Call lease_acquire before you use something on this machine that can't be duplicated and that another agent may use too: a fixed port, a desktop app, a browser profile, the screen, a device. Don't lease what you can have for yourself, such as files or any free port.",
  "In lease_acquire, name the thing and not your task, so that other agents choose the same name: `port:3000`, `screen`, `app:excel` (the product without the vendor), `browser-profile:work` (the name of the profile's folder). A name from the user or the project comes first.",
  "Call lease_release as soon as you are done, and before a subagent needs the thing: it is another session. First stop what you started on it, except a server that the user may want to look at. All leases end with your turn, so acquire again in a later turn.",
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

function findProblem({ type, minimum = -Infinity, maximum = Infinity, maxLength = Infinity }: Parameter, value: unknown): string | undefined {
  if (type === "string") {
    if (typeof value !== "string") return "must be a string";
    if (value.length > maxLength) return `must have at most ${maxLength} characters`;
    return undefined;
  }
  if (typeof value !== "number" || (type === "integer" && !Number.isInteger(value))) return `must be ${type === "integer" ? "a whole number" : "a number"}`;
  return value < minimum || value > maximum ? `must be from ${minimum} to ${maximum}` : undefined;
}
