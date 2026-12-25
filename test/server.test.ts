import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client as ClientV2 } from "@modelcontextprotocol/client";
import { StdioClientTransport as StdioV2 } from "@modelcontextprotocol/client/stdio";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as StdioV1 } from "@modelcontextprotocol/sdk/client/stdio.js";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { LeaseStore } from "../src/leases.ts";
import type { Lease } from "../src/leases.ts";
import { isListening } from "../src/process.ts";
import { MAX_WAIT_MINUTES } from "../src/tools.ts";
import { freePort, serverCommand, tempDir, until } from "./helpers.ts";

let dir: string;
beforeEach(() => {
  dir = tempDir();
});

const heldNames = async () => (await new LeaseStore(dir).list()).map((lease) => lease.name).sort();

interface Options {
  signal?: AbortSignal;
  onprogress?: (progress: { message?: string }) => void;
}

/** Starts the server with an official client. */
async function connect(version: "v1" | "v2" = "v2") {
  const cwd = tempDir();
  const parameters = {
    command: process.execPath,
    args: ["--no-warnings", fileURLToPath(new URL("../src/server.ts", import.meta.url))],
    env: { ...process.env, LEASE_PLEASE_DIR: dir, CLAUDE_CODE_SESSION_ID: "claude-session" } as Record<string, string>,
    cwd,
  };
  const transport: any = version === "v1" ? new StdioV1(parameters) : new StdioV2(parameters);
  const client: any = new (version === "v1" ? ClientV1 : ClientV2)({ name: "test", version: "1" });
  await client.connect(transport);
  onTestFinished(() => client.close());

  const call = async (name: string, args: object, _meta: object = {}, options?: Options) => {
    const params = { name, arguments: args, _meta };
    const { content, isError } = await (version === "v1" ? client.callTool(params, undefined, options) : client.callTool(params, options));
    if (isError) throw new Error(content[0].text);
    return content[0].text as string;
  };
  return { client, call, cwd, pid: transport.pid as number };
}
type Connection = Awaited<ReturnType<typeof connect>>;

const readJson = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const claudePlugin = readJson(".claude-plugin/plugin.json");
const codexPlugin = readJson(".codex-plugin/plugin.json");

/** Runs the hook that a plugin has for an event, with the fields of that event. `fill` gives the value of a missing field. */
function runHook({ call }: Connection, hooks: any, event: string, fields: Record<string, string>, fill: (field: string) => string, meta = {}) {
  const [{ hooks: [{ tool, input }] }] = hooks[event];
  const args = Object.entries(input as Record<string, string>).map(([key, value]) => [key, value.replace(/\$\{(\w+)\}/g, (_, field) => fields[field] ?? fill(field))]);
  return call(tool, Object.fromEntries(args), meta);
}

/** An agent in Codex: every call has the id of its thread. */
function codex(connection: Connection, thread = "thread-1") {
  const { call } = connection;
  const cwd = tempDir();
  const fail = (field: string) => {
    throw new Error(`hook input placeholder ${field} was not found`);
  };
  const hook = (event: string) => runHook(connection, codexPlugin.hooks.hooks, event, { session_id: "s", cwd }, fail, { threadId: thread });
  return {
    cwd,
    hook,
    acquire: async (name: string, more: object = {}, options?: Options) => {
      await hook("PreToolUse");
      return call("lease_acquire", { name, description: "for a test", ...more }, { threadId: thread }, options);
    },
    exec: async (lease: string, command: string) => {
      await hook("PreToolUse");
      return call("lease_exec", { lease, command }, { threadId: thread });
    },
  };
}

let calls = 0;
/** An agent in Claude Code: only the hook knows which agent makes a call. */
function claude(connection: Connection, agent?: string) {
  const { call, cwd } = connection;
  const hook = (event: string, fields: object = {}) => runHook(connection, claudePlugin.hooks, event, { session_id: "s", cwd, ...(agent && { agent_id: agent }), ...fields }, () => "");
  return {
    hook,
    use: async (tool: string, args: object = {}, options?: Options) => {
      const id = `toolu_${++calls}`;
      await hook("PreToolUse", { tool_use_id: id });
      return call(tool, args, { "claudecode/toolUseId": id }, options);
    },
    acquire(name: string, options?: Options) {
      return this.use("lease_acquire", { name, description: "for a test" }, options);
    },
  };
}

describe.each(["v1", "v2"] as const)("with the official %s client", (version) => {
  it("answers everything that a client asks", async () => {
    const { client, call } = await connect(version);
    expect(client.getServerVersion()).toEqual({ name: "lease-please", version: expect.any(String) });
    expect(client.getInstructions()).toContain("Call lease_acquire before you use something");
    const { tools } = await client.listTools();
    expect(tools.map((tool: any) => tool.name)).toEqual(["lease_acquire", "lease_exec", "lease_release", "lease_list"]); // not the one for hooks
    expect(client.getInstructions()).not.toContain("lease_exec"); // users can turn it off
    expect(tools[0].inputSchema.required).toEqual(["name", "description"]);
    expect(tools.map((tool: any) => tool.annotations.destructiveHint)).toEqual([false, true, false, undefined]);
    await client.ping();
    expect(await call("lease_list", {})).toBe("No session holds a lease.");
    await expect(call("lease_steal", {})).rejects.toThrow("There is no tool lease_steal.");
  });

  it("waits with progress, answers other calls meanwhile, and stops when the call is cancelled", async () => {
    const [a, b] = [await connect(version), await connect(version)];
    await codex(a).acquire("screen");
    const messages: (string | undefined)[] = [];
    const abort = new AbortController();
    const waiting = codex(b).acquire("screen", {}, { signal: abort.signal, onprogress: ({ message }) => messages.push(message) });
    waiting.catch(() => {});
    await until(() => messages.length > 0);
    expect(messages[0]).toContain("Waiting. Another session holds it:\n- screen: for a test");
    expect(await b.call("lease_list", {})).toContain("- screen:");
    abort.abort();
    await expect(waiting).rejects.toThrow();
    await codex(a).hook("Stop");
    await sleep(1_200); // longer than the time between two tries
    expect(await heldNames()).toEqual([]);
  });

  it("releases everything when the client disconnects", async () => {
    const [a, port] = [await connect(version), await freePort()];
    await codex(a).acquire("web", { port });
    await codex(a).exec("web", serverCommand(port));
    expect(await isListening(port)).toBe(true);
    await a.client.close();
    await until(() => readdirSync(dir).length === 0);
    expect(await isListening(port)).toBe(false);
  });
});

it("says which arguments are wrong", async () => {
  const { call } = await connect();
  const acquire = (args: object) => call("lease_acquire", { name: "x", description: "y", ...args });
  await expect(call("lease_acquire", { description: null })).rejects.toThrow("Invalid arguments: `name` is missing, `description` is missing.");
  await expect(acquire({ port: 0, command: "x" })).rejects.toThrow("`port` must be from 1 to 65535, `command` is not a parameter.");
  await expect(call("lease_exec", { command: "" })).rejects.toThrow("`lease` is missing, `command` must not be empty.");
  await expect(acquire({ port: "3000", wait_minutes: "1", toString: 1 })).rejects.toThrow("`port` must be a whole number, `wait_minutes` must be a number, `toString` is not a parameter.");
  await expect(acquire({ name: 1, description: "y".repeat(201) })).rejects.toThrow("`name` must be a string, `description` must have at most 200 characters.");
  expect(await acquire({ wait_minutes: null, port: null })).toMatch(/^You hold x\./);
});

describe("plugin files", () => {
  const { version } = readJson("package.json");

  it("start the built server and call its hook tool", () => {
    expect(claudePlugin).toMatchObject({ name: "lease-please", version, mcpServers: { leases: { args: ["${CLAUDE_PLUGIN_ROOT}/dist/server.js"] } } });
    expect(codexPlugin).toMatchObject({ name: "lease-please", version, mcpServers: { leases: { args: ["./dist/server.js"], cwd: "." } } });
    for (const [hooks, server, tool] of [
      [claudePlugin.hooks, "plugin:lease-please:leases", "mcp__plugin_lease-please_leases__lease_release"],
      [codexPlugin.hooks.hooks, "leases", "mcp__leases__lease_release"],
    ]) {
      for (const [group] of Object.values<any>(hooks)) expect(group.hooks).toEqual([expect.objectContaining({ type: "mcp_tool", server, tool: "lease_hook" })]);
      expect(tool).toMatch(new RegExp(`^${hooks.PreToolUse[0].matcher}$`));
    }
  });

  it("give Codex more time than the longest wait", () => {
    expect(codexPlugin.mcpServers.leases.tool_timeout_sec).toBeGreaterThan(MAX_WAIT_MINUTES * 60);
  });
});

describe("Codex", () => {
  it("runs the server in the folder of the agent and stops it at the end of the turn", async () => {
    const [agent, port] = [codex(await connect()), await freePort()];
    await agent.acquire("web", { port });
    expect(await agent.exec("web", serverCommand(port))).toContain("When your turn ends or the user stops it, the lease ends too.");
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(agent.cwd);
    expect((await new LeaseStore(dir).list())[0]).toMatchObject({ session: "thread-1", cwd: agent.cwd });
    expect(await agent.hook("Stop")).toBe(""); // Codex rejects other text
    expect(readdirSync(dir)).toEqual([]);
    expect(await isListening(port)).toBe(false);
  });

  it("keeps threads apart", async () => {
    const connection = await connect();
    const [a, b] = [codex(connection, "a"), codex(connection, "b")];
    await a.acquire("app:excel");
    expect(await b.acquire("screen")).toContain("Nothing taken yet. Other sessions hold:\n- app:excel:");
    await b.acquire("screen");
    await a.hook("SubagentStop");
    expect(await heldNames()).toEqual(["screen"]);
  });

  it("warns when the hooks don't run, and refuses a command without a known folder", async () => {
    const { call } = await connect();
    const reply = await call("lease_acquire", { name: "web", description: "y" }, { threadId: "t" });
    await expect(call("lease_exec", { lease: "web", command: "sleep 60" }, { threadId: "t" })).rejects.toThrow("Ask the user to trust them in /hooks. Until then, run the command in your own shell");
    expect(reply).toContain("the lease does NOT end with your turn: release it yourself before you finish. Ask the user to trust them in /hooks.");
    expect(reply).not.toContain("When your turn ends");
    expect(await call("lease_release", {}, { threadId: "t" })).toBe("Released web.");
  });

  it("doesn't keep the interrupt hook waiting for a server that is slow to stop", async () => {
    const [agent, port] = [codex(await connect()), await freePort()];
    await agent.acquire("web", { port });
    await agent.exec("web", serverCommand(port, 'process.on("SIGTERM", () => setTimeout(() => process.exit(), 1500))'));
    const start = Date.now();
    await agent.hook("Interrupt");
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(await heldNames()).toEqual(["web"]);

    // The next turn can want the lease again before it is gone.
    await sleep(300);
    const [{ id }] = (await new LeaseStore(dir).list()) as [Lease];
    expect(await agent.acquire("web")).toMatch(/^You hold web\./);
    expect(await isListening(port)).toBe(false);
    expect(await new LeaseStore(dir).list()).toEqual([expect.objectContaining({ name: "web", id: expect.not.stringMatching(id) })]);
  });
});

describe("Claude Code", () => {
  const running = (...ids: string[]) => ({ background_tasks: JSON.stringify(ids.map((id) => ({ id, type: "subagent", status: "running" }))) });

  it("gives a subagent its own leases", async () => {
    const connection = await connect();
    const [main, sub] = [claude(connection), claude(connection, "sub-1")];
    await main.acquire("app:excel");
    await sub.use("lease_list");
    await sub.acquire("screen");
    expect((await new LeaseStore(dir).list()).map(({ session }) => session)).toEqual(["s", "s/sub-1"]);
    expect(await sub.use("lease_release", { name: "app:excel" })).toBe("This session doesn't hold app:excel.");

    const waiting = sub.acquire("app:excel");
    await main.hook("Stop");
    expect(await waiting).toMatch(/^You hold app:excel\./);
    expect(await heldNames()).toEqual(["app:excel", "screen"]);
    await sub.hook("SubagentStop");
    expect(await heldNames()).toEqual([]);
  });

  it.each(["Stop", "StopFailure", "Interrupt"])("releases the leases of the main agent on %s", async (event) => {
    const main = claude(await connect());
    await main.acquire("screen");
    await main.hook("TeammateIdle"); // the agent id can be missing: not about the main agent
    expect(await heldNames()).toEqual(["screen"]);
    await main.hook(event);
    await until(async () => (await heldNames()).length === 0);
  });

  it("lets a call that moved to the background go on after the turn, but not after its subagent is gone", async () => {
    const [other, connection] = [codex(await connect()), await connect()];
    const [main, sub] = [claude(connection), claude(connection, "sub-1")];
    await other.acquire("screen");
    let waits = 0;
    const options = { onprogress: () => void waits++ };
    const [mainWaits, subWaits] = [main.acquire("screen", options), sub.acquire("screen", options)];
    subWaits.catch(() => {});
    await until(() => waits === 2);
    await sub.hook("SubagentStop"); // can also mean that it waits for something
    await main.hook("Stop", running("sub-1"));
    expect(await Promise.race([subWaits, mainWaits, sleep(100, "both wait")])).toBe("both wait");
    await main.hook("Stop", running());
    await expect(subWaits).rejects.toThrow("aborted");
    await other.hook("Stop");
    expect(await mainWaits).toMatch(/^You hold screen\./);
    await main.hook("Stop");
    expect(await heldNames()).toEqual([]);
  });

  it("releases the leases of a subagent that was stopped, when the main agent is done", async () => {
    const connection = await connect();
    const [main, stopped, works] = [claude(connection), claude(connection, "sub-1"), claude(connection, "sub-2")];
    await stopped.acquire("app:excel");
    await works.use("lease_list");
    await works.acquire("screen");
    await main.hook("Stop"); // without a list of tasks
    await main.hook("Stop", { background_tasks: JSON.stringify([{ id: "x", type: "teammate" }]) });
    expect(await heldNames()).toEqual(["app:excel", "screen"]);
    await main.hook("Stop", running("sub-2"));
    expect(await heldNames()).toEqual(["screen"]);
  });

  it("answers two calls for the same name at once", async () => {
    const [other, main] = [codex(await connect()), claude(await connect())];
    await other.acquire("screen");
    let waits = 0;
    const both = [1, 2].map(() => main.acquire("screen", { onprogress: () => void waits++ }));
    await until(() => waits > 0);
    await other.hook("Stop");
    for (const reply of await Promise.all(both)) expect(reply).toMatch(/^You hold screen\./);
  });

  it("warns when the hooks don't run", async () => {
    const { call, cwd } = await connect();
    for (const [tool, args] of [["lease_acquire", { name: "web", description: "y" }], ["lease_exec", { lease: "web", command: "sleep 60" }]] as const) {
      expect(await call(tool, args, { "claudecode/toolUseId": "toolu_x" })).toContain("The hooks of lease-please don't run");
    }
    expect((await new LeaseStore(dir).list())[0]).toMatchObject({ session: "claude-session", cwd });
  });

  it.each(["SIGINT", "SIGTERM"] as const)("releases everything on %s, also what a running call works on", async (signal) => {
    const [connection, port] = [await connect(), await freePort()];
    await claude(connection).acquire("screen");
    await claude(connection).use("lease_acquire", { name: "web", description: "y", port });
    claude(connection).use("lease_exec", { lease: "web", command: "sleep 60" }).catch(() => {});
    await until(() => new LeaseStore(dir).read("web")?.server !== undefined);
    const { pid } = new LeaseStore(dir).read("web")!.server!;
    process.kill(connection.pid, signal);
    await until(() => readdirSync(dir).length === 0);
    expect(() => process.kill(-pid, 0)).toThrow();
  });
});
