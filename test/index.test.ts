import { readdirSync, readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import leasePlease from "../src/index.ts";
import { LeaseStore } from "../src/leases.ts";
import { isListening } from "../src/process.ts";
import { freePort, listen, serverCommand, startCli, tempDir, until } from "./helpers.ts";

let dir: string;
beforeEach(() => {
  dir = tempDir();
  vi.stubEnv("LEASE_PLEASE_DIR", dir);
});

/** A pi session with the extension loaded. All sessions of a test share this process. */
function session(cwd = tempDir()) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, (event: object, ctx: object) => Promise<void>>();
  let leasesCommand: any;
  leasePlease({
    registerTool: (tool: any) => void tools.set(tool.name, tool),
    registerCommand: (_name: string, command: any) => (leasesCommand = command),
    on: (event: string, handler: any) => void handlers.set(event, handler),
  } as unknown as ExtensionAPI);

  const state = { status: undefined as string | undefined, notified: "", updates: [] as string[] };
  const ctx = {
    cwd,
    hasUI: true,
    ui: { setStatus: (_key: string, text?: string) => (state.status = text), notify: (text: string) => (state.notified = text) },
    sessionManager: { getSessionId: () => "session-id" },
  };
  const call = async (tool: string, params: object, signal?: AbortSignal): Promise<string> => {
    const { content } = await tools.get(tool).execute("id", params, signal, (update: any) => state.updates.push(update.content[0].text), ctx);
    return content[0].text;
  };
  const end = (event = "agent_settled") => handlers.get(event)!({}, ctx);
  onTestFinished(() => end());
  return {
    cwd,
    state,
    end,
    acquire: (name: string, more: object = {}, signal?: AbortSignal) => call("lease_acquire", { name, description: `${name} for a test`, ...more }, signal),
    release: (name?: string) => call("lease_release", { name }),
    list: () => call("lease_list", {}),
    leases: () => leasesCommand.handler("", ctx),
  };
}

const heldNames = async () => (await new LeaseStore(dir).list()).map((lease) => lease.name).sort();

it("package.json points pi at a file that exports an extension", async () => {
  const root = new URL("../", import.meta.url);
  const { pi } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  for (const path of pi.extensions) expect((await import(new URL(path, root).href)).default).toBe(leasePlease);
});

describe("take and give back", () => {
  it("takes a free name at once when nobody holds anything, and shows it", async () => {
    const a = session();
    expect(await a.acquire("App:Excel")).toMatch(/^You hold app:excel\./);
    expect(a.state.status).toBe("leases: app:excel");
    expect(await a.list()).toBe("- app:excel: App:Excel for a test (this session, held for less than 1 min)");
    await a.leases();
    expect(a.state.notified).toBe(await a.list());

    expect(await a.release("screen")).toBe("This session doesn't hold screen.");
    expect(await a.release()).toBe("Released app:excel.");
    expect(a.state.status).toBeUndefined();
    expect(await a.list()).toBe("No session holds a lease.");
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(["agent_settled", "session_shutdown"])("releases everything on %s", async (event) => {
    const [a, b] = [session(), session()];
    await a.acquire("app:excel");
    await a.acquire("screen");
    await b.acquire("app:word");
    await b.acquire("app:word"); // confirms
    expect(await heldNames()).toEqual(["app:excel", "app:word", "screen"]);
    await a.end(event);
    expect(await heldNames()).toEqual(["app:word"]);
    expect(a.state.status).toBeUndefined();
  });
});

describe("other sessions", () => {
  it("shows unseen leases first and takes the name when the call is repeated", async () => {
    const [a, b, c] = [session(), session(), session()];
    await a.acquire("port:3000");
    expect(await b.acquire("web-server")).toBe(
      [
        "Nothing taken yet. Other sessions hold:",
        `- port:3000: port:3000 for a test (session in ${a.cwd}, held for less than 1 min)`,
        "If yours is one of these, acquire it by that name to wait for it.",
        "If it is something else, repeat this call.",
      ].join("\n"),
    );
    expect(await heldNames()).toEqual(["port:3000"]);

    await c.list(); // counts as seen too
    expect(await c.acquire("screen")).toMatch(/^You hold screen/);
    // Only the lease that b doesn't know yet is shown.
    const again = await b.acquire("web-server");
    expect(again).toContain("- screen:");
    expect(again).not.toContain("- port:3000:");
    expect(await b.acquire("web-server")).toMatch(/^You hold web-server/);
  });

  it("mentions a lease that was taken at the same moment", async () => {
    const [a, b] = [session(), session()];
    const replies = await Promise.all([a.acquire("port:3000"), b.acquire("web-server")]);
    expect(replies.join("\n")).toMatch(/Other sessions also hold these.*\n- (port:3000|web-server):/);
  });

  it("waits for a name that is held, without asking to confirm", async () => {
    const [a, b] = [session(), session()];
    await a.acquire("screen");
    const waiting = b.acquire("screen");
    await until(() => b.state.updates.length > 0);
    expect(b.state.updates[0]).toBe(`Waiting. Another session holds it:\n- screen: screen for a test (session in ${a.cwd}, held for less than 1 min)`);
    expect(b.state.status).toBe("waiting for screen");
    await a.end();
    expect(await waiting).toMatch(/^You hold screen/);
    expect(b.state.status).toBe("leases: screen");
  });

  it("gives up after wait_minutes", async () => {
    const [a, b] = [session(), session()];
    await a.acquire("screen");
    await expect(b.acquire("screen", { wait_minutes: 0 })).rejects.toThrow("screen is still held");
  });

  it("stops waiting on Esc and takes nothing", async () => {
    const [a, b] = [session(), session()];
    await a.acquire("screen");
    const abort = new AbortController();
    const waiting = b.acquire("screen", {}, abort.signal);
    waiting.catch(() => {});
    await until(() => b.state.updates.length > 0);
    abort.abort();
    await expect(waiting).rejects.toThrow("aborted");
    expect(b.state.status).toBeUndefined();
    await a.end();
    expect(await heldNames()).toEqual([]);
  });
});

describe("yielding servers from the command line", () => {
  async function startYielding() {
    const [cwd, port] = [tempDir(), await freePort()];
    const cli = startCli(dir, ["--yield", "--port", String(port), "sh", "-c", `${serverCommand(port)} & wait`], cwd);
    await cli.said("ready");
    return { cli, cwd, port, server: { command: serverCommand(port), port } };
  }

  it("are shown to the user but not to agents", async () => {
    const [a, { port, cwd }] = [session(), await startYielding()];
    expect(await a.list()).toBe("No session holds a lease.");
    expect(await a.acquire("screen")).not.toContain(`port:${port}`);
    await a.leases();
    expect(a.state.notified).toMatch(new RegExp(`- port:${port}: .*\\(command line in ${cwd}, held for less than 1 min, server on port ${port}, yields to agents\\)`));
  });

  it.each(["the same name", "another name"])("stop when an agent needs the port under %s", async (which) => {
    const [a, { cli, port, server }] = [session(), await startYielding()];
    const name = which === "another name" ? "web" : `port:${port}`;
    expect(await a.acquire(name, server)).toMatch(new RegExp(`^You hold ${name}`));
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(a.cwd);
    await expect(cli.done).rejects.toThrow(`stopped, because someone else needs ${name} (${name} for a test, in ${a.cwd})`);
    expect(await heldNames()).toEqual([name]);
    expect(a.state.updates).toEqual([]);
  });
});

describe("servers", () => {
  const pidOf = (name: string) => new LeaseStore(dir).read(name)!.server!.pid;

  it("runs the command while the lease is held", async () => {
    const [a, port] = [session(), await freePort()];
    expect(await a.acquire("web", { command: serverCommand(port), port })).toContain(`on port ${port}`);
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(a.cwd);
    expect(await a.list()).toContain(`server on port ${port}`);
    await a.end();
    expect(await isListening(port)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("keeps the same server, and restarts it when it died or the command changed", async () => {
    const [a, port, other] = [session(), await freePort(), await freePort()];
    const server = { command: serverCommand(port), port };
    await a.acquire("web", server);
    const first = pidOf("web");
    await a.acquire("web", server);
    await a.acquire("web"); // without a command: the one that it has
    expect(pidOf("web")).toBe(first);

    process.kill(-first, "SIGKILL");
    await until(async () => !(await isListening(port)));
    await a.acquire("web");
    expect(pidOf("web")).not.toBe(first);
    expect(await isListening(port)).toBe(true);

    await a.acquire("web", { command: serverCommand(other), port: other });
    expect([await isListening(port), await isListening(other)]).toEqual([false, true]);
  });

  it("releases the lease when the server can't start", async () => {
    const [a, { port }] = [session(), await listen()];
    await expect(a.acquire("web", { command: "echo broken; exit 1" })).rejects.toThrow("broken");
    await expect(a.acquire("web", { command: serverCommand(port), port })).rejects.toThrow("already in use");
    await expect(a.acquire("web", { port })).rejects.toThrow("only works with `command`");
    expect(readdirSync(dir)).toEqual([]);
    expect(a.state.status).toBeUndefined();
  });

  it("stops a server that is starting on Esc", async () => {
    const [a, port, abort] = [session(), await freePort(), new AbortController()];
    const starting = a.acquire("web", { command: "sleep 60", port }, abort.signal);
    starting.catch(() => {});
    await until(() => new LeaseStore(dir).read("web")?.server !== undefined);
    const pid = pidOf("web");
    abort.abort();
    await expect(starting).rejects.toThrow("aborted");
    expect(() => process.kill(-pid, 0)).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("names the lease that has the port", async () => {
    const [a, b, port] = [session(), session(), await freePort()];
    const server = { command: serverCommand(port), port };
    await a.acquire(`port:${port}`, server);
    await b.acquire("web", server);
    await expect(b.acquire("web", server)).rejects.toThrow(`To use the port, acquire port:${port}.`);
    expect(await heldNames()).toEqual([`port:${port}`]);
  });

  it("never gives two sessions the same port when they start at the same moment", async () => {
    const [a, b, port] = [session(), session(), await freePort()];
    const server = { command: serverCommand(port), port };
    const results = await Promise.allSettled([a.acquire("web", server), b.acquire("site", server)]);
    const winners = results.filter((result) => result.status === "fulfilled").length;
    expect(winners).toBeLessThan(2); // both can fail: then each error names the other lease
    expect(await heldNames()).toHaveLength(winners);
    expect(await isListening(port)).toBe(winners === 1);
  });
});
