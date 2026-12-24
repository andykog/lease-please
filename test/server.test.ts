import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client as ClientV2 } from "@modelcontextprotocol/client";
import { StdioClientTransport as StdioV2 } from "@modelcontextprotocol/client/stdio";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as StdioV1 } from "@modelcontextprotocol/sdk/client/stdio.js";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { LeaseStore } from "../src/leases.ts";
import { isListening } from "../src/process.ts";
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

/** An agent in Codex: every call has the id of its thread. */
function codex({ call }: Connection, thread = "thread-1") {
  const cwd = tempDir();
  const hook = (event: string) => call("lease_hook", { event, session: "s", cwd }, { threadId: thread });
  return {
    cwd,
    hook,
    acquire: async (name: string, more: object = {}, options?: Options) => {
      await hook("call");
      return call("lease_acquire", { name, description: "for a test", ...more }, { threadId: thread }, options);
    },
  };
}

let calls = 0;
/** An agent in Claude Code: only the hook knows which agent makes a call. */
function claude({ call, cwd }: Connection, agent = "") {
  const hook = (event: string, id = "") => call("lease_hook", { event, session: "s", cwd, agent, call: id });
  return {
    hook,
    use: async (tool: string, args: object = {}, options?: Options) => {
      const id = `toolu_${++calls}`;
      await hook("call", id);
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
    expect(tools.map((tool: any) => tool.name)).toEqual(["lease_acquire", "lease_release", "lease_list"]); // not the one for hooks
    expect(tools[0].inputSchema.required).toEqual(["name", "description"]);
    expect(tools.map((tool: any) => tool.annotations.destructiveHint)).toEqual([true, false, undefined]);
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
    await codex(a).hook("end");
    await new Promise((resolve) => setTimeout(resolve, 1_200)); // longer than the time between two tries
    expect(await heldNames()).toEqual([]);
  });

  it("releases everything when the client disconnects", async () => {
    const [a, port] = [await connect(version), await freePort()];
    await codex(a).acquire("web", { command: serverCommand(port), port });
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
  await expect(acquire({ port: 0, command: "" })).rejects.toThrow("`port` must be from 1 to 65535, `command` must not be empty.");
  await expect(acquire({ port: "3000", wait_minutes: "1", toString: 1 })).rejects.toThrow("`port` must be a whole number, `wait_minutes` must be a number, `toString` is not a parameter.");
  await expect(acquire({ name: 1, description: "y".repeat(201) })).rejects.toThrow("`name` must be a string, `description` must have at most 200 characters.");
  expect(await acquire({ command: null, port: null })).toMatch(/^You hold x\./);
});

describe("Codex", () => {
  it("runs the server in the folder of the agent and stops it at the end of the turn", async () => {
    const [agent, port] = [codex(await connect()), await freePort()];
    const reply = await agent.acquire("web", { command: serverCommand(port), port });
    expect(reply).toContain("When your turn ends, the lease ends too and the server stops.");
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(agent.cwd);
    expect((await new LeaseStore(dir).list())[0]).toMatchObject({ session: "s", cwd: agent.cwd });
    expect(await agent.hook("end")).toBe(""); // Codex rejects other text
    expect(readdirSync(dir)).toEqual([]);
    expect(await isListening(port)).toBe(false);
  });

  it("keeps threads apart", async () => {
    const connection = await connect();
    const [a, b] = [codex(connection, "a"), codex(connection, "b")];
    await a.acquire("app:excel");
    expect(await b.acquire("screen")).toContain("Nothing taken yet. Other sessions hold:\n- app:excel:");
    await b.acquire("screen");
    await a.hook("end");
    expect(await heldNames()).toEqual(["screen"]);
  });

  it("warns when the hooks don't run, and refuses a command without a known folder", async () => {
    const { call } = await connect();
    const acquire = (args: object) => call("lease_acquire", { name: "web", description: "y", ...args }, { threadId: "t" });
    await expect(acquire({ command: "sleep 60" })).rejects.toThrow("Ask the user to trust them in /hooks. You can take the lease without `command`.");
    const reply = await acquire({});
    expect(reply).toContain("the lease does NOT end with your turn: release it yourself before you finish. Ask the user to trust them in /hooks.");
    expect(reply).not.toContain("When your turn ends");
    expect(await call("lease_release", {}, { threadId: "t" })).toBe("Released web.");
  });

  it("doesn't keep the interrupt hook waiting for a server that is slow to stop", async () => {
    const [agent, port] = [codex(await connect()), await freePort()];
    await agent.acquire("web", { command: serverCommand(port, 'process.on("SIGTERM", () => setTimeout(() => process.exit(), 1500))'), port });
    const start = Date.now();
    await agent.hook("interrupt");
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(await heldNames()).toEqual(["web"]);
    await until(async () => (await heldNames()).length === 0);
    expect(await isListening(port)).toBe(false);
  });
});

describe("Claude Code", () => {
  it("gives a subagent its own leases", async () => {
    const connection = await connect();
    const [main, sub] = [claude(connection), claude(connection, "sub-1")];
    await main.acquire("app:excel");
    await sub.use("lease_list");
    await sub.acquire("screen");
    expect((await new LeaseStore(dir).list()).map(({ session }) => session)).toEqual(["s", "s/sub-1"]);
    expect(await sub.use("lease_release", { name: "app:excel" })).toBe("This session doesn't hold app:excel.");

    const waiting = sub.acquire("app:excel");
    await main.hook("end");
    expect(await waiting).toMatch(/^You hold app:excel\./);
    expect(await heldNames()).toEqual(["app:excel", "screen"]);
    await sub.hook("end");
    expect(await heldNames()).toEqual([]);
  });

  it("lets a call that moved to the background go on after the turn, but not after a subagent ends", async () => {
    const [other, connection] = [codex(await connect()), await connect()];
    const [main, sub] = [claude(connection), claude(connection, "sub-1")];
    await other.acquire("screen");
    let waits = 0;
    const options = { onprogress: () => void waits++ };
    const [mainWaits, subWaits] = [main.acquire("screen", options), sub.acquire("screen", options)];
    subWaits.catch(() => {});
    await until(() => waits === 2);
    await main.hook("end");
    await sub.hook("end");
    await expect(subWaits).rejects.toThrow("aborted");
    await other.hook("end");
    expect(await mainWaits).toMatch(/^You hold screen\./);
    await main.hook("end");
    expect(await heldNames()).toEqual([]);
  });

  it("answers two calls for the same name at once", async () => {
    const [other, main] = [codex(await connect()), claude(await connect())];
    await other.acquire("screen");
    let waits = 0;
    const both = [1, 2].map(() => main.acquire("screen", { onprogress: () => void waits++ }));
    await until(() => waits > 0);
    await other.hook("end");
    for (const reply of await Promise.all(both)) expect(reply).toMatch(/^You hold screen\./);
  });

  it("warns when the hooks don't run", async () => {
    const { call, cwd } = await connect();
    const reply = await call("lease_acquire", { name: "web", description: "y", command: "sleep 60" }, { "claudecode/toolUseId": "toolu_x" });
    expect(reply).toContain("The hooks of lease-please don't run");
    expect((await new LeaseStore(dir).list())[0]).toMatchObject({ session: "claude-session", cwd });
  });

  it.each(["SIGINT", "SIGTERM"] as const)("releases everything on %s, also what a running call took", async (signal) => {
    const [connection, port] = [await connect(), await freePort()];
    await claude(connection).acquire("screen");
    claude(connection).use("lease_acquire", { name: "web", description: "y", command: "sleep 60", port }).catch(() => {});
    await until(() => new LeaseStore(dir).read("web")?.server !== undefined);
    const { pid } = new LeaseStore(dir).read("web")!.server!;
    process.kill(connection.pid, signal);
    await until(() => readdirSync(dir).length === 0);
    expect(() => process.kill(-pid, 0)).toThrow();
  });
});
