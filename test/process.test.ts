import { expect, it } from "vitest";
import { checkPortIsFree, IS_WINDOWS, isAlive, isListening, listProcesses, processStart, stopProcesses, stopServer } from "../src/process/index.ts";
import { freePort, isGone, listen, runInShell, serverCommand, until } from "./helpers.ts";

it("finds a server that listens on IPv6 only", async () => {
  const port = await freePort();
  runInShell(`"${process.execPath}" -e 'require("net").createServer().listen(${port}, "::1")'`);
  await until(() => isListening(port));
});

it("says who uses a port", async () => {
  const { port, close } = await listen();
  const error: Error = await checkPortIsFree(port).catch((e) => e);
  expect(error.message).toContain(`Port ${port} is already in use:\n- pid ${process.pid}: `);
  expect(error.message).toContain(`(in ${process.cwd()})`);
  await close();
  await checkPortIsFree(port);
});

// Windows has no process groups, and no signals that a process could ignore.
it.skipIf(IS_WINDOWS)("stops a process group, also when its shell is gone and it ignores SIGTERM", async () => {
  const port = await freePort();
  const group = runInShell(`${serverCommand(port, 'process.on("SIGTERM", () => {})')} & sleep 60`);
  await until(() => isListening(port));
  process.kill(group, "SIGKILL"); // the shell dies, its children stay
  await until(() => isGone(group));
  await stopProcesses([-group], 200);
  expect(await isListening(port)).toBe(false);
  await stopProcesses([-group], 200); // nothing left: no error
});

it.skipIf(IS_WINDOWS)("doesn't wait for a process that has ended but that its parent doesn't clean up", async () => {
  const parent = runInShell("sleep 60 & exec sleep 61");
  let child: number | undefined;
  await until(async () => (child = (await listProcesses()).find((row) => row.parent === parent)?.pid) !== undefined);
  const start = Date.now();
  await stopProcesses([child!]);
  expect(Date.now() - start).toBeLessThan(3_000); // it would wait 5 seconds before SIGKILL
  expect(isGone(child!)).toBe(false); // still in the list of processes
});

it("never stops a process that got the same pid later", async () => {
  const pid = runInShell("sleep 60");
  const start = processStart(pid)!;
  const lease = (processStart?: string) => ({ server: { pid, processStart } });
  await stopServer(lease("Thu Jan 1 00:00:00 1970"));
  await stopServer(lease(undefined));
  expect(processStart(pid)).toBe(start);
  await stopServer(lease(start));
  expect(processStart(pid)).toBeUndefined();
});

it.runIf(IS_WINDOWS)("goes on when Windows doesn't tell the start time of a process that got the pid", async () => {
  const pid = 0; // the idle process. An administrator, as in CI, can read all others.
  expect(() => processStart(pid)).toThrow("PowerShell failed");
  const fileTime = (time: number) => String((time + 11_644_473_600_000) * 10_000);
  expect(isAlive({ pid, processStart: fileTime(Date.now() - 60_000) })).toBe(true); // it could be the holder
  expect(isAlive({ pid, processStart: fileTime(Date.UTC(2020, 0)) })).toBe(false); // that one ended before the restart
  await stopServer({ server: { pid, processStart: fileTime(Date.now()) } }); // no error, which would block all leases
});
