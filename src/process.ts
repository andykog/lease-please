/** Servers that belong to a lease: start, check and stop. This file knows nothing about pi. */

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { uptime } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import { processStart } from "./leases.ts";
import type { Lease, Server } from "./leases.ts";

export interface StartOptions {
  command: string;
  port?: number;
  cwd: string;
  logPath: string;
  signal?: AbortSignal;
  /** Called right after the start. Save the server here, so it can be stopped if this process dies. */
  onSpawn: (server: Server) => void;
  timeoutMs?: number;
}

/** Runs the command and waits until its port listens. Without a port, only checks that it doesn't end at once. */
export async function startServer({ command, port, cwd, logPath, signal, onSpawn, timeoutMs }: StartOptions): Promise<void> {
  if (port !== undefined) await checkPortIsFree(port);
  signal?.throwIfAborted();

  const log = openSync(logPath, "w", 0o600);
  // detached: the shell leads a new process group, so that stopServer reaches everything it starts.
  const child = spawn(command, { shell: true, cwd, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  if (child.pid === undefined) {
    const [error] = await once(child, "error");
    throw new Error(`Can't run \`${command}\` in ${cwd}: ${(error as Error).message}`);
  }
  child.unref();
  onSpawn({ command, pid: child.pid, processStart: processStart(child.pid) });

  const goal = port === undefined ? "" : ` before port ${port} was ready`;
  const limit = timeoutMs ?? (port === undefined ? 1_000 : 120_000);
  const deadline = Date.now() + limit;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`\`${command}\` ended with ${child.signalCode ?? `code ${child.exitCode}`}${goal}. It must keep running in the foreground.\n${lastOutput(logPath)}`);
    }
    if (port !== undefined && (await isListening(port))) return;
    if (Date.now() >= deadline) {
      if (port === undefined) return;
      throw new Error(`\`${command}\` did not open port ${port} within ${limit / 1000} seconds.\n${lastOutput(logPath)}`);
    }
    await sleep(200, undefined, { signal });
  }
}

/** Also false if the server doesn't listen on its port any more. */
export async function isRunning({ pid, processStart: start }: Server, port?: number): Promise<boolean> {
  return start !== undefined && processStart(pid) === start && (port === undefined || (await isListening(port)));
}

export async function checkPortIsFree(port: number): Promise<void> {
  const listeners = await findListeners(port);
  if (listeners) throw new Error(`Port ${port} is already in use:\n${listeners}\nlease-please did not start it, so it was not stopped. Use another port, or ask the user.`);
}

/** Stops the server of a lease with everything it started: SIGTERM, then SIGKILL. */
export async function stopServer({ server, since }: Lease, graceMs = 5_000): Promise<void> {
  if (!server) return;
  const start = processStart(server.pid);
  // The shell can be gone while its children still run. They keep the group id from being reused,
  // but only until a reboot. After that, the number can belong to anyone.
  const ours = start === undefined ? since > Date.now() - uptime() * 1000 : start === server.processStart;
  if (!ours) return;
  // Kill takes a negative number as a group. A server from the command line shares the group of its
  // terminal job, so there the processes are found by their parents.
  const targets = signalAll([-server.pid], 0) ? [-server.pid] : await processTree(server.pid);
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

/** One line per process that listens on the port: pid, command and folder, as far as they can be read. Undefined if the port is free. */
export async function findListeners(port: number): Promise<string | undefined> {
  if (!(await isListening(port))) return undefined;
  const pids = fieldsOf("p", await output("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]));
  const lines = await Promise.all(
    [...new Set(pids)].map(async (pid) => {
      const [command, folder] = await Promise.all([
        output("ps", ["-o", "command=", "-p", pid]),
        output("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]),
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
    return (await promisify(execFile)(command, args, { timeout: 5_000 })).stdout;
  } catch {
    return "";
  }
}

function lastOutput(logPath: string): string {
  const lines = stripVTControlCharacters(readFileSync(logPath, "utf8")).trimEnd().split("\n").slice(-40);
  const text = lines.join("\n").slice(-4_000);
  return text ? `Its last output:\n${text}` : "It printed nothing.";
}
