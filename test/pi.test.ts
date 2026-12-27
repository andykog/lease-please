import { readdirSync, readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import leasePlease from "../src/pi.ts";
import { LeaseStore, shortPath } from "../src/leases.ts";
import { findListeners, isListening, stopProcesses, waitUntilFree } from "../src/process/index.ts";
import { freePort, listen, runInShell, serverCommand, startCli, tempDir, until } from "./helpers.ts";

let dir: string;
beforeEach(() => {
  dir = tempDir();
  vi.stubEnv("LEASE_PLEASE_DIR", dir);
});

/** A pi session with the extension loaded. All sessions of a test share this process. */
function session(id = "session-id", cwd = tempDir()) {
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
    sessionManager: { getSessionId: () => id },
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
    expect(await a.acquire("App:Excel")).toBe("You hold app:excel.\nCall lease_release as soon as you are done. When your turn ends or the user stops it, the lease ends too.");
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
        `- port:3000: port:3000 for a test (session in ${shortPath(a.cwd)}, held for less than 1 min)`,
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

  it("shows a lease again in the next turn", async () => {
    const [a, b] = [session(), session()];
    await a.acquire("app:excel");
    await b.list();
    expect(await b.acquire("screen")).toMatch(/^You hold screen/);
    await b.end();
    expect(await b.acquire("microsoft-excel")).toContain("Nothing taken yet. Other sessions hold:\n- app:excel:");
    expect(await b.acquire("microsoft-excel")).toMatch(/^You hold microsoft-excel/);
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
    expect(b.state.updates[0]).toBe(`Waiting. Another session holds it:\n- screen: screen for a test (session in ${shortPath(a.cwd)}, held for less than 1 min)`);
    expect(b.state.status).toBe("waiting for screen");
    await a.end();
    expect(await waiting).toMatch(/^You hold screen/);
    expect(b.state.status).toBe("leases: screen");
  });

  it("gives up after wait_minutes and says what to do next", async () => {
    const [a, b] = [session(), session()];
    await a.acquire("screen");
    await expect(b.acquire("screen", { wait_minutes: 0 })).rejects.toThrow(/^screen is still held by .*\nDon't use it without the lease\. .*call lease_acquire again/);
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

describe("ports", () => {
  it("belong to one lease, whatever its name", async () => {
    const [a, b, port] = [session(), session(), await freePort()];
    await a.acquire(`port:${port}`);
    expect(await b.acquire("web", { port })).toContain("Nothing taken yet");
    await expect(b.acquire("web", { port })).rejects.toThrow(`To use the port, acquire port:${port}.`);
    expect(await heldNames()).toEqual([`port:${port}`]);
    expect(b.state.status).toBeUndefined();

    await a.end();
    expect(await b.acquire("web", { port })).toContain("You hold web.\nIf you leave a server running on it for the user");
    expect(await a.list()).toContain(`held for less than 1 min, port ${port})`);
    await expect(a.acquire(`port:${port}`)).rejects.toThrow("To use the port, acquire web.");
  });

  it("never go to two sessions that ask at the same moment", async () => {
    const [a, b, port] = [session(), session(), await freePort()];
    const results = await Promise.allSettled([a.acquire("web", { port }), b.acquire("site", { port })]);
    const winners = results.filter((result) => result.status === "fulfilled").length;
    expect(winners).toBeLessThan(2); // both can fail: then each error names the other lease
    expect(await heldNames()).toHaveLength(winners);
  });

  it("are leased although something else uses them, and the agent is told", async () => {
    const [a, { port }] = [session(), await listen()];
    const reply = await a.acquire(`port:${port}`);
    expect(reply).toContain(`You hold port:${port}.\nBut something uses port ${port} without a lease:\n- pid ${process.pid}: `);
  });

  it("can't change while the lease is held, or differ from the name", async () => {
    const a = session();
    await a.acquire("web", { port: 3000 });
    expect(await a.acquire("web", { port: 3000 })).toMatch(/^You hold web/);
    await expect(a.acquire("web", { port: 4000 })).rejects.toThrow("You already hold web, for port 3000.");
    expect(await heldNames()).toEqual(["web"]);
    await expect(a.acquire("port:3000", { port: 4000 })).rejects.toThrow("port:3000 can't be the name for port 4000.");
  });
});

describe("yielding servers from the command line", () => {
  async function startYielding() {
    const [cwd, port] = [tempDir(), await freePort()];
    const cli = startCli(dir, ["--yield", "--port", String(port), "sh", "-c", `${serverCommand(port)} & wait`], cwd);
    await cli.said("ready");
    return { cli, cwd, port };
  }

  it("are shown to the user but not to agents", async () => {
    const [a, { port, cwd }] = [session(), await startYielding()];
    expect(await a.list()).toBe("No session holds a lease.");
    expect(await a.acquire("screen")).not.toContain(`port:${port}`);
    await a.leases();
    expect(a.state.notified).toMatch(new RegExp(`^- port:${port}: `, "m"));
    expect(a.state.notified).toContain(`(command line in ${shortPath(cwd)}, held for less than 1 min, server on port ${port}, yields to agents)`);
  });

  it.each(["the same name", "another name"])("stop when an agent needs the port under %s", async (which) => {
    const [a, { cli, port }] = [session(), await startYielding()];
    const name = which === "another name" ? "web" : `port:${port}`;
    const reply = await a.acquire(name, { port });
    expect(reply).toMatch(new RegExp(`^You hold ${name}`));
    expect(reply).not.toContain("without a lease"); // the port is free now
    expect(await isListening(port)).toBe(false);
    await expect(cli.done).rejects.toThrow(`stopped, because someone else needs ${name} (${name} for a test, in ${shortPath(a.cwd)})`);
    expect(await heldNames()).toEqual([name]);
    expect(a.state.updates).toEqual([]);
  });
});

describe("a server that an agent started in its shell", () => {
  const serve = async (port: number, id: string) => {
    runInShell(`${serverCommand(port)} &`, { PI_SESSION_ID: id });
    await until(() => isListening(port));
  };

  it("stays up when the turn ends, and stops when another session needs the port", async () => {
    const [a, b, port] = [session("a"), session("b"), await freePort()];
    expect(await a.acquire("web", { port })).toContain("it stays up until another session needs the port.");
    await serve(port, "a");
    await a.end();
    expect(await isListening(port)).toBe(true);
    const reply = await b.acquire(`port:${port}`);
    expect(reply).toContain(`Stopped a server that another session left on port ${port}:\n- pid `);
    expect(reply).not.toContain("without a lease");
    expect(await isListening(port)).toBe(false);
  });

  it("stays up when it also serves a port that is still leased, and the agent is told why", async () => {
    const [a, b, port, other] = [session("a"), session("b"), await freePort(), await freePort()];
    await a.acquire("web", { port });
    await a.acquire("api", { port: other });
    runInShell(`${serverCommand(port, `require("net").createServer().listen(${other})`)} &`, { PI_SESSION_ID: "a" });
    await until(async () => (await isListening(port)) && (await isListening(other)));
    await a.release("web");
    await b.list();
    const reply = await b.acquire("web", { port });
    expect(reply).toContain(`But something uses port ${port} without a lease:\n- pid `);
    expect(reply).toContain("It was not stopped, because it is also needed for another port that has a lease.\nIf you didn't start it, ask the user");
    expect(reply).not.toContain("Stopped a server");
    expect(await isListening(other)).toBe(true);
  });

  it("can come back if its watcher also serves a port that is still leased, and the agent is told", async () => {
    const [a, b, port, other] = [session("a"), session("b"), await freePort(), await freePort()];
    await a.acquire("web", { port });
    await a.acquire("api", { port: other });
    const server = `require("http").createServer().listen(${port})`;
    runInShell(`${serverCommand(other, `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}])`)} &`, { PI_SESSION_ID: "a" });
    await until(async () => (await isListening(port)) && (await isListening(other)));
    const [watcher] = await findListeners(other);
    await a.release("web");
    await stopProcesses(await findListeners(port));
    await waitUntilFree(port);
    await b.list();
    const reply = await b.acquire("web", { port });
    expect(reply).toContain(`Another session left a watcher that can start a server on port ${port} again. It was not stopped, because it is also needed for another port that has a lease:\n- pid ${watcher}: `);
    expect(reply).not.toContain("without a lease");
    expect(await isListening(other)).toBe(true);
  });

  it("is offered to its own session in the next turn", async () => {
    const [a, port] = [session("a"), await freePort()];
    await a.acquire("web", { port });
    await serve(port, "a");
    await a.end();
    expect(await a.acquire("web", { port })).toMatch(new RegExp(`A server that this session started earlier still uses port ${port}:\n- pid .*\nUse it, or stop it yourself\\.`));
    expect(await isListening(port)).toBe(true);
  });

  it("is only reported when the session never had a lease on the port", async () => {
    const [b, port] = [session("b"), await freePort()];
    await serve(port, "a");
    expect(await b.acquire("web", { port })).toContain(`But something uses port ${port} without a lease:\n- pid `);
    expect(await isListening(port)).toBe(true);
  });
});
