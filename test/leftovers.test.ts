import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, expect, it, vi } from "vitest";
import { LeaseStore } from "../src/leases.ts";
import type { Lease } from "../src/leases.ts";
import { endLease, stopLeftover } from "../src/leftovers.ts";
import { findListeners, IS_WINDOWS, isListening, listProcesses, stopProcesses, waitUntilFree } from "../src/process/index.ts";
import { freePort, isGone, listen, runInShell, serverCommand, startCli, startWorker, tempDir, until } from "./helpers.ts";

vi.mock("../src/process/index.ts", { spy: true }); // everything works as usual, until a test says otherwise

let dir: string;
let store: LeaseStore;
let port: number;
let began: number;
beforeEach(async () => {
  began = Date.now();
  dir = tempDir();
  store = new LeaseStore(dir, endLease);
  port = await freePort();
});

/** What a lease on the port says about its holder. By default, it was taken when the test began. */
const lease = (session: string | undefined, since = began) => ({ session, port, since }) as Lease;

/** Starts a server on the port in the background, as an agent does in its shell. */
async function serve(env: Record<string, string>, command = serverCommand(port)): Promise<void> {
  runInShell(`${command} &`, env);
  await until(() => isListening(port));
}

async function stopServerOnPort(): Promise<void> {
  await stopProcesses(await findListeners(port));
  await waitUntilFree(port);
}

it.each([
  ["PI_SESSION_ID", "a", "a"],
  ["CLAUDE_CODE_SESSION_ID", "a", "a"],
  ["CLAUDE_CODE_SESSION_ID", "a", "a/subagent"], // the shell of a subagent knows only the session
  ["CODEX_THREAD_ID", "a", "a"],
  ["OPENCODE_SESSION_ID", "a", "a"],
])("stops a server with %s=%s that session %s left, when another session needs the port", async (variable, id, session) => {
  await serve({ [variable]: id });
  await endLease(lease(session), dir);
  expect(await isListening(port)).toBe(true); // the user can look at it
  expect(await stopLeftover(port, store, "b")).toEqual({ server: expect.stringContaining("- pid "), ours: false });
  expect(await isListening(port)).toBe(false);
  expect(readdirSync(dir)).toEqual([]);
});

it.each<[string, Record<string, string>, () => Lease]>([
  ["has no session id, like one of the user", {}, () => lease("a")],
  ["has the id of another session", { PI_SESSION_ID: "abc" }, () => lease("a")],
  ["has the id in another variable", { MY_PI_SESSION_ID: "a" }, () => lease("a")],
  ["started before the lease", { PI_SESSION_ID: "a" }, () => lease("a", Date.now() + 5_000)],
  ["runs while the lease is held on the command line", { PI_SESSION_ID: "a" }, () => lease(undefined)],
])("leaves a server alone that %s", async (_, env, ended) => {
  await serve(env);
  await endLease(ended(), dir);
  expect(readdirSync(dir)).toEqual([]);
  expect(await stopLeftover(port, store, "b")).toBeUndefined();
  expect(await isListening(port)).toBe(true);
});

it.runIf(process.platform === "darwin").each([
  { session: "a", stays: false },
  { session: "b", stays: true },
])("checks the session of a server that changed its process title (session $session)", async ({ session, stays }) => {
  await serve({ PI_SESSION_ID: session }, serverCommand(port, 'process.title = "checkout preview"'));
  await endLease(lease("a"), dir);
  await stopLeftover(port, store, "b");
  expect(await isListening(port)).toBe(stays);
});

it("leaves a server alone that started after the lease", async () => {
  await endLease(lease("a"), dir);
  await serve({ PI_SESSION_ID: "a" });
  expect(await stopLeftover(port, store, "b")).toBeUndefined();
  expect(await isListening(port)).toBe(true);
});

it("leaves another server alone that got the port after the leftover ended", async () => {
  await serve({ PI_SESSION_ID: "a" });
  await endLease(lease("a"), dir);
  await stopServerOnPort();
  await serve({ PI_SESSION_ID: "a" });
  expect(await stopLeftover(port, store, "b")).toBeUndefined();
  expect(await isListening(port)).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
});

it("keeps a server for the session that left it, also over several turns", async () => {
  await serve({ PI_SESSION_ID: "a" });
  await endLease(lease("a"), dir);
  expect(await stopLeftover(port, store, "a")).toMatchObject({ ours: true });
  await endLease(lease("a", Date.now() + 5_000), dir); // it is older than this lease
  expect(await isListening(port)).toBe(true);
  expect(await stopLeftover(port, store, "b")).toMatchObject({ ours: false });
  expect(await isListening(port)).toBe(false);
});

it("forgets a server that its session stopped itself", async () => {
  await serve({ PI_SESSION_ID: "a" });
  await endLease(lease("a"), dir);
  await stopServerOnPort();
  await endLease(lease("a"), dir);
  expect(readdirSync(dir)).toEqual([]);
});

// Windows has no process groups, so there a server that starts during the stop is missed.
it.each(["before", ...(IS_WINDOWS ? [] : ["while"]), "after"])("stops a watcher %s it restarts the server", async (when) => {
  const watcher = join(dir, "watcher.cjs");
  const server = `require("http").createServer((_, r) => r.end(String(process.pid))).listen(${port})`;
  const restart = when === "after" ? "run" : '() => require("fs").watch(__filename, run)';
  writeFileSync(watcher, `const run = () => require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}]).on("exit", ${restart}); run()`);
  const pid = async () => Number(await fetch(`http://127.0.0.1:${port}`).then((reply) => reply.text(), () => 0)); // 0 while it is down
  await serve({ PI_SESSION_ID: "a" }, `"${process.execPath}" "${watcher}"`);
  await endLease(lease("a"), dir);
  const first = await pid();
  const { parent } = (await listProcesses()).find((row) => row.pid === first)!;
  process.kill(first, "SIGKILL");
  if (when !== "after") {
    await until(async () => !(await isListening(port)));
    await stopLeftover(port, store, "a");
    expect(isGone(parent)).toBe(false);
    if (when === "while") {
      const { stopProcesses: stop } = await vi.importActual<typeof import("../src/process/index.ts")>("../src/process/index.ts");
      vi.mocked(stopProcesses).mockImplementationOnce(async (targets) => {
        appendFileSync(watcher, "\n");
        await until(() => isListening(port));
        await stop(targets);
      });
    }
    expect(await stopLeftover(port, store, "b")).toEqual({ server: expect.stringContaining(`- pid ${parent}: `), ours: false });
  } else {
    await until(async () => ![0, first].includes(await pid()));
    expect(await stopLeftover(port, store, "b")).toMatchObject({ ours: false });
  }
  await until(() => isGone(parent));
  expect(await isListening(port)).toBe(false);
});

it("stops a watcher that runs the server through a command that ends with it, such as npm", async () => {
  const spawn = (code: string) => `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(code)}])`;
  const watcher = join(dir, "watcher.cjs");
  const command = `${spawn(`require("http").createServer().listen(${port})`)}.on("exit", () => process.exit())`;
  writeFileSync(watcher, `${spawn(command)}; setInterval(() => {}, 1_000)`);
  await serve({ PI_SESSION_ID: "a" }, `"${process.execPath}" "${watcher}"`);
  await endLease(lease("a"), dir);
  const parents = new Map((await listProcesses()).map(({ pid, parent }) => [pid, parent]));
  const between = parents.get((await findListeners(port))[0]!)!;
  const top = parents.get(between)!;
  await stopServerOnPort();
  await until(() => isGone(between));
  expect(await stopLeftover(port, store, "b")).toEqual({ server: expect.stringContaining(`- pid ${top}: `), ours: false });
  await until(() => isGone(top));
});

it("keeps a watcher between restarts if it also serves a leased port", async () => {
  const other = await freePort();
  const held = await store.acquire({ name: "api", port: other, description: "", session: "a", cwd: "/" }, { timeoutMs: 0 });
  const server = `require("http").createServer().listen(${port})`;
  await serve({ PI_SESSION_ID: "a" }, serverCommand(other, `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}])`));
  await until(() => isListening(other));
  await endLease(lease("a"), dir);
  await stopServerOnPort();
  const [watcher] = await findListeners(other);
  expect(await stopLeftover(port, store, "b")).toEqual({ watcher: expect.stringContaining(`- pid ${watcher}: `), ours: false });
  expect(await isListening(other)).toBe(true);
  store.release(held);
});

it("stops only the server when the shell that it runs in is older than the lease", async () => {
  const shell = runInShell(`sleep 60 & sleep 4; ${serverCommand(port)} & wait`, { PI_SESSION_ID: "a" });
  await sleep(3_000);
  const since = Date.now();
  await until(() => isListening(port));
  await endLease(lease("a", since), dir);
  expect(await stopLeftover(port, store, "b")).toMatchObject({ ours: false });
  expect(await isListening(port)).toBe(false);
  expect(isGone(shell)).toBe(false);
}, 60_000);

it.runIf(IS_WINDOWS)("doesn't stop the parent of a server, or what else it started, if that doesn't have the id of the session", async () => {
  // Like an agent that was resumed after a crash: newer than its old lease, and only its commands have the id.
  const agent = runInShell(`sleep 50 & PI_SESSION_ID=a ${serverCommand(port)} & wait`);
  await until(() => isListening(port));
  const other = (await listProcesses()).filter(({ parent }) => parent === agent).map(({ pid }) => pid);
  await endLease(lease("a"), dir);
  const [server] = await findListeners(port);
  expect(await stopLeftover(port, store, "b")).toMatchObject({ ours: false });
  expect(await isListening(port)).toBe(false);
  expect(isGone(agent)).toBe(false);
  const rows = await listProcesses();
  expect(rows.some(({ pid }) => pid !== server && other.includes(pid))).toBe(true); // the sleep
});

it("ignores a record whose processes ended and whose pids others have now", async () => {
  await serve({ PI_SESSION_ID: "a" });
  await endLease(lease("a"), dir);
  const path = join(dir, `port-${port}.leftover`);
  const leftover = JSON.parse(readFileSync(path, "utf8"));
  for (const job of leftover.jobs) for (const known of job.processes) known.processStart = "another";
  writeFileSync(path, JSON.stringify(leftover));
  expect(await stopLeftover(port, store, "b")).toBeUndefined();
  expect(await isListening(port)).toBe(true);
});

it("keeps a server on another port that has a lease, although one command started both", async () => {
  const other = await freePort();
  const held = await store.acquire({ name: "api", port: other, description: "", session: "a", cwd: "/" }, { timeoutMs: 0 });
  await serve({ PI_SESSION_ID: "a" }, `${serverCommand(other)} & ${serverCommand(port)}`);
  await until(() => isListening(other));
  await endLease(lease("a"), dir);
  expect(await stopLeftover(port, store, "b")).toEqual({ server: expect.stringContaining("- pid "), ours: false });
  expect(await isListening(port)).toBe(false);
  expect(await isListening(other)).toBe(true);

  await endLease(held, dir);
  store.release(held);
  expect(await stopLeftover(other, store, "b")).toMatchObject({ ours: false });
  expect(await isListening(other)).toBe(false);
});

it.each(["when the lease ends", "when another session needs the port"])("says so when the system doesn't tell who uses the port %s", async (when) => {
  const fail = () => vi.mocked(findListeners).mockRejectedValueOnce(new Error("lsof failed: it took too long"));
  await serve({ PI_SESSION_ID: "a" });
  if (when === "when the lease ends") fail();
  await endLease(lease("a"), dir);
  if (when !== "when the lease ends") fail();
  expect(await stopLeftover(port, store, "b")).toEqual({ problem: "Can't tell if an agent left it there: lsof failed: it took too long.", ours: false });
  expect(await isListening(port)).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
});

it("finds the server of a session that was killed", async () => {
  const holder = startWorker("hold", dir, `port:${port}`);
  await holder.said("held");
  await serve({ PI_SESSION_ID: `worker-${holder.child.pid}` });
  await holder.kill();
  await new LeaseStore(dir, endLease).acquire({ name: `port:${port}`, description: "", session: "b", cwd: "/" }, { timeoutMs: 0 });
  expect(await stopLeftover(port, store, "b")).toMatchObject({ ours: false });
  expect(await isListening(port)).toBe(false);
});

it("makes way for a command of the user", async () => {
  await serve({ PI_SESSION_ID: "a" });
  await endLease(lease("a"), dir);
  const cli = startCli(dir, ["--port", String(port), "echo", "done"]);
  expect(await cli.done).toBe("done\n");
  expect(cli.errors()).toContain(`stopped a server that an agent left on port ${port}:\n- pid `);
});

it("ignores a damaged record", async () => {
  const other = await listen();
  writeFileSync(join(dir, `port-${other.port}.leftover`), "{");
  expect(await stopLeftover(other.port, store, "b")).toBeUndefined();
  expect(await isListening(other.port)).toBe(true);
});
