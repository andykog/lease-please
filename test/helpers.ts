import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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
  /** Resolves when the worker prints this line. */
  said: (line: string) => Promise<void>;
  /** Kills the worker without any chance to clean up. */
  kill: () => Promise<void>;
  /** Resolves with the output when the worker ends by itself. Rejects if it fails. */
  done: Promise<string>;
}

/** Runs test/fixtures/worker.ts in its own process. */
export function startWorker(mode: string, dir: string, name: string): Worker {
  const file = fileURLToPath(new URL("./fixtures/worker.ts", import.meta.url));
  const child = spawn(process.execPath, ["--no-warnings", file, mode, dir, name], { stdio: ["ignore", "pipe", "pipe"] });
  onTestFinished(() => void child.kill("SIGKILL"));
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (errors += chunk));
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  const done = closed.then((code) => {
    if (code !== 0) throw new Error(`worker ${mode} ended with ${code}: ${errors}`);
    return output;
  });
  done.catch(() => {}); // a killed worker is not an unhandled rejection
  return {
    child,
    done,
    said: (line) => until(() => (output.split("\n").includes(line) ? true : child.exitCode !== null ? Promise.reject(new Error(errors)) : false)),
    kill: async () => {
      child.kill("SIGKILL");
      await closed;
    },
  };
}

export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
