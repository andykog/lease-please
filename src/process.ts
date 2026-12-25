/** Processes and the ports they listen on: find and stop. This file knows nothing about any agent. */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { processStart } from "./leases.ts";
import type { Lease } from "./leases.ts";

export async function checkPortIsFree(port: number): Promise<void> {
  const listeners = await describeListeners(port);
  if (listeners) throw new Error(`Port ${port} is already in use:\n${listeners}\nIt has no lease, so it was not stopped.`);
}

/** Stops the command that runs on a lease from the command line, with everything it started. */
export async function stopServer({ server }: Lease): Promise<void> {
  if (!server) return;
  const start = processStart(server.pid);
  if (start === undefined || start !== server.processStart) return;
  // It shares the process group of its terminal job, so its processes are found by their parents.
  await stopProcesses(await processTree(server.pid));
}

/** SIGTERM, then SIGKILL. A negative number is a process group. */
export async function stopProcesses(targets: number[], graceMs = 5_000): Promise<void> {
  signalAll(targets, "SIGTERM");
  if (await allEnd(targets, graceMs)) return;
  signalAll(targets, "SIGKILL");
  await allEnd(targets, 2_000);
}

/** The process and everything that it started. */
async function processTree(root: number): Promise<number[]> {
  const rows = (await output("ps", ["-axo", "pid=,ppid="])).trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (const parent of tree) tree.push(...rows.filter(([, ppid]) => ppid === parent).map(([pid]) => pid!)); // grows while it runs
  return tree;
}

/** Returns false if all targets are gone. */
const signalAll = (targets: number[], signal: NodeJS.Signals | 0) => targets.filter((target) => signalOne(target, signal)).length > 0;

function signalOne(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    // EPERM is not the end: macOS returns it for processes that are exiting and still have their port open.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function allEnd(targets: number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (signalAll(targets, 0)) {
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}

export interface ProcessRow {
  pid: number;
  /** The process group. A shell gives one to each job, so a server and its watcher share it. */
  group: number;
  /** In ms since the epoch. Can be up to 2 seconds too early, because `ps` rounds it down. */
  started: number;
}

export async function listProcesses(): Promise<ProcessRow[]> {
  return (await output("ps", ["-axo", "pid=,pgid=,lstart="])).trim().split("\n").map((line) => {
    const [pid, group, ...started] = line.trim().split(/\s+/);
    return { pid: Number(pid), group: Number(group), started: Date.parse(`${started.join(" ")} UTC`) };
  });
}

/** The environment that a process started with, as `NAME=value`. Empty if it can't be read: macOS hides it for the programs of the system. */
export async function readEnvironment(pid: number): Promise<string[]> {
  if (process.platform !== "linux") return (await output("ps", ["eww", "-o", "command=", "-p", String(pid)])).split(/\s+/); // after the arguments
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  } catch {
    return [];
  }
}

/** Servers on `localhost` can listen on IPv4 or IPv6 only, so try both. */
export async function isListening(port: number): Promise<boolean> {
  const results = await Promise.all(["127.0.0.1", "::1"].map((host) => canConnect(host, port)));
  return results.includes(true);
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_000 });
    const finish = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** The processes that listen on the port, as far as they can be identified. */
export async function findListeners(port: number): Promise<number[]> {
  if (!(await isListening(port))) return [];
  const pids = fieldsOf("p", await output("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]));
  return [...new Set(pids.map(Number))];
}

/** One line per process that listens on the port: pid, command and folder, as far as they can be read. Undefined if the port is free. */
export async function describeListeners(port: number): Promise<string | undefined> {
  if (!(await isListening(port))) return undefined;
  const lines = await Promise.all(
    (await findListeners(port)).map(async (pid) => {
      const [command, folder] = await Promise.all([
        output("ps", ["-o", "command=", "-p", String(pid)]),
        output("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]),
      ]);
      return `- pid ${pid}: ${command.trim().slice(0, 200) || "unknown command"} (in ${fieldsOf("n", folder)[0] ?? "an unknown folder"})`;
    }),
  );
  return lines.join("\n") || "- a process that could not be identified";
}

/** `lsof -F` prints one field per line, after a letter that names it. */
const fieldsOf = (letter: string, text: string) =>
  text.split("\n").filter((line) => line.startsWith(letter)).map((line) => line.slice(1));

/** The output of a command, or nothing if it is missing or fails. */
async function output(command: string, args: string[]): Promise<string> {
  try {
    return (await promisify(execFile)(command, args, { timeout: 5_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } })).stdout;
  } catch {
    return "";
  }
}
