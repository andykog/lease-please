import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { LeaseStore } from "../src/leases.ts";
import type { Lease, Server } from "../src/leases.ts";
import { isListening, isRunning, startServer, stopServer } from "../src/process.ts";
import type { StartOptions } from "../src/process.ts";
import { freePort, listen, serverCommand, startWorker, tempDir, until } from "./helpers.ts";

/** Starts a server and returns what a lease would store about it. */
async function start(options: Pick<StartOptions, "command"> & Partial<StartOptions>): Promise<Lease & { server: Server }> {
  const dir = tempDir();
  let server: Server | undefined;
  const lease = () => ({ since: Date.now(), server }) as Lease & { server: Server };
  onTestFinished(() => (server ? stopServer(lease(), 0) : undefined));
  await startServer({ cwd: dir, logPath: join(dir, "log"), onSpawn: (started) => (server = started), ...options });
  return lease();
}

const isGone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

it("starts a server in the folder, waits for its port and stops it", async () => {
  const [port, cwd] = [await freePort(), tempDir()];
  const lease = await start({ command: serverCommand(port), port, cwd });
  expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(cwd);
  expect(await isRunning(lease.server, port)).toBe(true);
  await stopServer(lease);
  expect(await isListening(port)).toBe(false);
  expect(await isRunning(lease.server, port)).toBe(false);
  await stopServer(lease); // nothing left: no error
});

it("finds a server that listens on IPv6 only", async () => {
  const port = await freePort();
  const command = `"${process.execPath}" -e 'require("net").createServer().listen(${port}, "::1")'`;
  await start({ command, port });
  expect(await isListening(port)).toBe(true);
});

it("reports a command that ends early, with its last output", async () => {
  const port = await freePort();
  const command = "for i in $(seq 60); do echo line $i; done; exit 3";
  const error: Error = await start({ command, port }).catch((e) => e);
  expect(error.message).toContain(`ended with code 3 before port ${port} was ready`);
  expect(error.message).toContain("line 60");
  expect(error.message).not.toContain("line 20\n");
  await expect(start({ command: "echo oops; exit 1" })).rejects.toThrow("oops"); // without a port
});

it("reports a command that never opens its port", async () => {
  await expect(start({ command: "echo hi; sleep 30", port: await freePort(), timeoutMs: 300 })).rejects.toThrow(/did not open port \d+ within 0.3 seconds.\nIts last output:\nhi/);
});

it("reports a folder that doesn't exist", async () => {
  await expect(start({ command: "true", cwd: "/no/such/folder" })).rejects.toThrow("Can't run `true` in /no/such/folder");
});

it("doesn't start when the port is in use, and says who uses it", async () => {
  const { port } = await listen();
  const error: Error = await start({ command: "echo started", port }).catch((e) => e);
  expect(error.message).toContain(`Port ${port} is already in use:\n- pid ${process.pid}: `);
  expect(error.message).toContain(`(in ${process.cwd()})`);
  expect(await isListening(port)).toBe(true); // the other process is left alone
});

it("stops child processes, also when their parent is gone and when they ignore SIGTERM", async () => {
  const port = await freePort();
  const stubborn = serverCommand(port, 'process.on("SIGTERM", () => {})');
  const lease = await start({ command: `${stubborn} & sleep 60`, port });
  process.kill(lease.server.pid, "SIGKILL"); // the shell dies, its children stay
  await until(() => isGone(lease.server.pid));
  expect(await isListening(port)).toBe(true);
  await stopServer(lease, 200);
  expect(await isListening(port)).toBe(false);
});

it("never stops a process that got the same pid later", async () => {
  const lease = await start({ command: "sleep 60" });
  await stopServer({ ...lease, server: { ...lease.server, processStart: "Thu Jan 1 00:00:00 1970" } });
  expect(await isRunning(lease.server)).toBe(true);
});

it("stops the server of a session that was killed before the lease is free", async () => {
  const port = await freePort();
  const store = new LeaseStore(tempDir(), stopServer);
  const holder = startWorker("serve", store.dir, "web", serverCommand(port), String(port));
  await holder.said("serving");
  await holder.kill();
  expect(await isListening(port)).toBe(true); // it outlives the session
  await store.acquire({ name: "web", description: "", session: "me", cwd: "/" }, { timeoutMs: 0 });
  expect(await isListening(port)).toBe(false);
});
