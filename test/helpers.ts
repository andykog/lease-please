import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";

export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lease-please-test-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface Worker {
  child: ChildProcess;
  errors: () => string;
  /** Resolves when the worker prints this line. */
  said: (line: string) => Promise<void>;
  /** Kills the worker without any chance to clean up. */
  kill: () => Promise<void>;
  /** Resolves with the output when the worker ends by itself. Rejects if it fails. */
  done: Promise<string>;
}

/** Runs test/fixtures/worker.ts in its own process. */
export const startWorker = (mode: string, dir: string, name: string, ...more: string[]) => start("./fixtures/worker.ts", [mode, dir, name, ...more]);

/** Runs the lease-please command. */
export const startCli = (dir: string, args: string[], cwd = dir) => start("../src/cli.ts", args, { cwd, env: { ...process.env, LEASE_PLEASE_DIR: dir } });

function start(path: string, args: string[], options: SpawnOptions = {}): Worker {
  const file = fileURLToPath(new URL(path, import.meta.url));
  const child = spawn(process.execPath, ["--no-warnings", file, ...args], { ...options, stdio: ["ignore", "pipe", "pipe"] });
  onTestFinished(() => void child.kill("SIGKILL"));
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
    errors: () => errors,
    said: (line) => until(() => (output.split("\n").includes(line) ? true : child.exitCode !== null ? Promise.reject(new Error(errors)) : false)),
    kill: async () => {
      child.kill("SIGKILL");
      await closed;
    },
  };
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
  `"${process.execPath}" -e '${setup}; require("http").createServer((_, r) => r.end(process.cwd())).listen(${port}, () => console.log("ready"))'`;

export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
