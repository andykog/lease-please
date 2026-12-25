/** Processes and the ports they listen on: find and stop. This file knows nothing about any agent. */

import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import * as darwin from "./darwin.ts";
import * as linux from "./linux.ts";

/** A process. The start time tells it from a later process that got the same pid. */
export interface ProcessId {
  pid: number;
  processStart: string;
}

export interface ProcessRow {
  pid: number;
  parent: number;
  /** The process group. A shell gives one to each job, so a server and its watcher share it. */
  group: number;
  /** In ms since the epoch. Can be up to 2 seconds too early, because it is rounded down. */
  started: number;
}

/** What each system has its own way to find out. All of it throws if the system doesn't tell. */
interface System {
  /** When the process started, as text to compare. Undefined if there is no such process. */
  processStart(pid: number): string | undefined;
  /** Leaves out processes that have ended but that their parent has not cleaned up. */
  listProcesses(): Promise<ProcessRow[]>;
  /** The processes that listen on the port. Leaves out those of other users. */
  portOwners(port: number): Promise<number[]>;
  /** The command with its arguments. Empty if it can't be read. */
  readCommand(pid: number): Promise<string>;
  /** The folder that it runs in. Undefined if it can't be read. */
  readFolder(pid: number): Promise<string | undefined>;
  /** The environment that it started with, as `NAME=value`. Leaves out what can't be read. */
  readEnvironment(pid: number): Promise<string[]>;
}

const system: System = process.platform === "linux" ? linux : darwin;
export const { processStart, listProcesses, readEnvironment } = system;

export function isAlive({ pid, processStart: start }: ProcessId): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  try {
    return processStart(pid) === start;
  } catch {
    return true; // the system doesn't tell: never take a lease away on a guess
  }
}

export async function checkPortIsFree(port: number): Promise<void> {
  const listeners = await describeListeners(port);
  if (listeners) throw new Error(`Port ${port} is already in use:\n${listeners}\nIt has no lease, so it was not stopped.`);
}

/** Stops the command that runs on a lease from the command line, with everything it started. */
export async function stopServer({ server }: { server?: Partial<ProcessId> & { pid: number } }): Promise<void> {
  if (!server) return;
  const start = processStart(server.pid);
  if (start === undefined || start !== server.processStart) return;
  // It shares the process group of its terminal job, so its processes are found by their parents.
  await stopProcesses(processTree(server.pid, await listProcesses()));
}

/** SIGTERM, then SIGKILL. A negative number is a process group. */
export async function stopProcesses(targets: number[], graceMs = 5_000): Promise<void> {
  signalAll(targets, "SIGTERM");
  if (await allEnd(targets, graceMs)) return;
  signalAll(targets, "SIGKILL");
  await allEnd(targets, 2_000);
}

/** The process and everything that it started. */
export function processTree(root: number, rows: ProcessRow[]): number[] {
  const tree = [root];
  for (const parent of tree) tree.push(...rows.filter((row) => row.parent === parent).map((row) => row.pid)); // grows while it runs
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
  while (signalAll(targets, 0) && (await anyRuns(targets))) {
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}

/** Signals also reach processes that have ended, until their parent cleans up. In a container without an init, nobody does. */
async function anyRuns(targets: number[]): Promise<boolean> {
  return (await listProcesses()).some(({ pid, group }) => targets.includes(pid) || targets.includes(-group));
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

/** The processes that listen on the port. Leaves out those of other users. Throws if the system doesn't tell. */
export async function findListeners(port: number): Promise<number[]> {
  return (await isListening(port)) ? system.portOwners(port) : [];
}

/** One line per process that listens on the port: pid, command and folder, as far as they can be read. Undefined if the port is free. Never throws. */
export async function describeListeners(port: number): Promise<string | undefined> {
  if (!(await isListening(port))) return undefined;
  try {
    const lines = await Promise.all(
      (await findListeners(port)).map(async (pid) => {
        const [command, folder] = await Promise.all([system.readCommand(pid), system.readFolder(pid)]);
        return `- pid ${pid}: ${command.trim().slice(0, 200) || "unknown command"} (in ${folder ?? "an unknown folder"})`;
      }),
    );
    return lines.join("\n") || "- a process that could not be identified, maybe of another user";
  } catch (error) {
    return `- a process that could not be identified: ${(error as Error).message}`;
  }
}
