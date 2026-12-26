import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { IS_WINDOWS, listProcesses, processTree, stopProcesses } from "../src/process/index.ts";

export function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "lease-please-test-")));
  // Windows keeps a folder for a moment after a process that ran in it was killed.
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}

export interface Worker {
  child: ChildProcess;
  output: () => string;
  errors: () => string;
  /** Resolves when the worker prints this line. */
  said: (line: string) => Promise<void>;
  /** Stops the worker and, on Windows, what it started: there, nothing can ask it to do that itself. */
  stop: () => Promise<void>;
  /** Kills the worker without any chance to clean up. */
  kill: () => Promise<void>;
  /** Resolves with the output when the worker ends by itself. Rejects if it fails. */
  done: Promise<string>;
}

/** Runs test/fixtures/worker.ts in its own process. */
export const startWorker = (mode: string, dir: string, name: string, ...more: string[]) => start("./fixtures/worker.ts", [mode, dir, name, ...more]);

/** Runs the lease-please command. */
export const startCli = (dir: string, args: string[], cwd = dir, env = {}) => start("../src/cli.ts", args, { cwd, env: { ...process.env, LEASE_PLEASE_DIR: dir, ...env } });

function start(path: string, args: string[], options: SpawnOptions = {}): Worker {
  const file = fileURLToPath(new URL(path, import.meta.url));
  const child = spawn(process.execPath, ["--no-warnings", file, ...args], { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  killAfterTest(child);
  let output = "";
  let errors = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (errors += chunk));
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  const done = closed.then((code) => {
    if (code !== 0) throw new Error(`ended with ${code}: ${errors}`);
    return output;
  });
  done.catch(() => {}); // a killed worker is not an unhandled rejection
  return {
    child,
    done,
    output: () => output,
    errors: () => errors,
    said: (line) => until(() => (output.split("\n").includes(line) ? true : child.exitCode !== null ? Promise.reject(new Error(errors)) : false)),
    stop: async () => {
      if (IS_WINDOWS) await killTree(child);
      else child.kill();
      await closed;
    },
    kill: async () => {
      child.kill("SIGKILL");
      await closed;
    },
  };
}

/** Runs a command as the shell tool of an agent does, in its own process group. Returns the group, which is also the pid of the shell. */
export function runInShell(command: string, env: Record<string, string> = {}): number {
  const { PI_SESSION_ID, CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, OPENCODE_SESSION_ID, ...clean } = process.env; // an agent can run the tests
  // Not bash: on Windows, that can be the one of WSL.
  const shell = spawn("sh", ["-c", command], { detached: true, stdio: "ignore", env: { ...clean, ...env } });
  killAfterTest(shell);
  return shell.pid!;
}

/** Also stops what the process started and left running, even if the process itself is gone. */
function killAfterTest(child: ChildProcess): void {
  onTestFinished(async () => {
    if (IS_WINDOWS) await killTree(child);
    else if (!isGone(-child.pid!)) process.kill(-child.pid!, "SIGKILL");
  });
}

/**
 * For Windows, which has no groups. If the process itself is gone, what it left running is not found, but servers of
 * tests end by themselves. Never use the pid then: another process, maybe of another test, soon gets the same one.
 */
async function killTree(child: ChildProcess): Promise<void> {
  const runs = () => child.exitCode === null && child.signalCode === null;
  const rows = runs() ? await listProcesses() : [];
  if (runs()) await stopProcesses(processTree(child.pid!, rows));
}

/** A negative number is a process group. */
export function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Listens on a free port until the test ends or `close` is called. */
export async function listen(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => new Promise<void>((resolve) => void server.close(() => resolve()));
  onTestFinished(close);
  return { port: (server.address() as AddressInfo).port, close };
}

export async function freePort(): Promise<number> {
  const { port, close } = await listen();
  await close();
  return port;
}

/** A shell command for a server on the port. `setup` is JavaScript that runs first. */
export const serverCommand = (port: number, setup = "") =>
  `"${process.execPath}" -e '${setup}; setTimeout(process.exit, 60_000); require("http").createServer((_, r) => r.end(process.cwd())).listen(${port}, () => console.log("ready"))'`;

export async function until(check: () => boolean | Promise<boolean>, timeoutMs = IS_WINDOWS ? 30_000 : 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
