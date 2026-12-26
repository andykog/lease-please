import { readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { expect, it } from "vitest";
import { LeaseStore, shortPath } from "../src/leases.ts";
import { IS_WINDOWS, isListening } from "../src/process/index.ts";
import { freePort, listen, serverCommand, startCli, tempDir, until } from "./helpers.ts";

const request = (name: string) => ({ name, description: "checks the page", session: "s", cwd: "/work/shop" });
const now = { timeoutMs: 0 };
const files = (dir: string) => readdirSync(dir).filter((file) => file !== "cleaned");

it("holds the lease while the command runs and passes on its arguments and output", async () => {
  const [dir, port] = [tempDir(), await freePort()];
  const show = `const [f] = fs.readdirSync(process.env.LEASE_PLEASE_DIR).filter((f) => f.endsWith("json")); console.log(f, process.argv.slice(1).join())`;
  const cli = startCli(dir, ["--port", String(port), process.execPath, "-e", show, "--", "--port", "5"]);
  expect(await cli.done).toBe(`port%3A${port}.json --port,5\n`);
  expect(files(dir)).toEqual([]);
});

it.each<[string[], string]>([
  [["--name", "x", "sh", "-c", "exit 7"], "ended with 7"],
  ...(IS_WINDOWS ? [] : [[["--name", "x", "sh", "-c", "kill -9 $$"], "ended with 137"] as [string[], string]]),
  [["--name", "x", "no-such-command"], "Can't run no-such-command"],
  [["echo", "--name", "x"], "Pass --port or --name"],
  [["--port", "3000"], "Which command?"],
  [["--port", "0", "echo"], "Invalid port 0"],
  [["--prot", "3000", "echo"], "Unknown option '--prot'"],
])("%j fails with: %s", async (args, message) => {
  const dir = tempDir();
  await expect(startCli(dir, args).done).rejects.toThrow(message);
  expect(files(dir)).toEqual([]);
});

it("lists the leases of agents and of the command line", async () => {
  const store = new LeaseStore(tempDir());
  expect(await startCli(store.dir, ["--list"]).done).toBe("No session holds a lease.\n");
  await store.acquire(request("app:excel"), now);
  await store.acquire({ name: "port:3000", description: "npm run dev", cwd: "/work/shop", yields: true }, now);
  const list = await startCli(store.dir, ["--list"]).done;
  expect(list.trim().split("\n").sort()).toEqual([
    "- app:excel: checks the page (session in /work/shop, held for less than 1 min)",
    "- port:3000: npm run dev (command line in /work/shop, held for less than 1 min, yields to agents)",
  ]);
});

it("waits until the lease is free", async () => {
  const store = new LeaseStore(tempDir());
  const lease = await store.acquire({ ...request("app:excel"), cwd: join(homedir(), "shop") }, now);
  const cli = startCli(store.dir, ["--name", "app:excel", "echo", "done"]);
  await until(() => cli.errors() !== "");
  expect(cli.errors()).toBe(`lease-please: waiting for app:excel (checks the page, in ~${sep}shop)\n`);
  store.release(lease);
  expect(await cli.done).toBe("done\n");
});

it("doesn't start when the port belongs to someone else", async () => {
  const [dir, { port }] = [tempDir(), await listen()];
  await expect(startCli(dir, ["--port", String(port), "echo"]).done).rejects.toThrow("already in use");

  const free = await freePort();
  const server = startCli(dir, ["--name", "web", "--port", String(free), "sleep", "60"]);
  await until(() => new LeaseStore(dir).read("web")?.server !== undefined);
  await expect(startCli(dir, ["--port", String(free), "echo"]).done).rejects.toThrow("To wait for it, use --name web.");
  await server.stop();
  if (IS_WINDOWS) return; // it had no chance to clean up
  await expect(server.done).rejects.toThrow("ended with 143");
  expect(files(dir)).toEqual([]);
});

// On Windows, a process can't be asked to stop, only killed.
it.skipIf(IS_WINDOWS)("stops the command and its children when it is stopped itself", async () => {
  const [dir, port] = [tempDir(), await freePort()];
  const cli = startCli(dir, ["--port", String(port), "sh", "-c", `${serverCommand(port)} & wait`]);
  await cli.said("ready");
  cli.child.kill("SIGTERM");
  await expect(cli.done).rejects.toThrow("ended with");
  expect(await isListening(port)).toBe(false);
  expect(files(dir)).toEqual([]);
});

it.skipIf(IS_WINDOWS)("stops the command also when the signal comes right after the start", async () => {
  const cli = startCli(tempDir(), ["--name", "x", "sh", "-c", "kill -TERM $PPID; exec sleep 60"]);
  await expect(cli.done).rejects.toThrow("ended with 143"); // it only ends when the command has closed the output
});

// On Windows, the command dies with it, but not what the command started, and then nothing shows whose that is.
it.skipIf(IS_WINDOWS)("has its command stopped by the next one when it was killed", async () => {
  const [dir, port] = [tempDir(), await freePort()];
  const args = ["--port", String(port), "sh", "-c", `${serverCommand(port)} & wait`];
  const old = startCli(dir, args);
  await old.said("ready");
  await until(() => new LeaseStore(dir).read(`port:${port}`)?.server !== undefined); // the server can be ready before that
  old.child.kill("SIGKILL"); // its command keeps the output open, so the worker can't be awaited
  const next = startCli(dir, args);
  await next.said("ready");
  next.child.kill();
  await next.done.catch(() => {});
  expect(await isListening(port)).toBe(false);
});

it("replaces an older command that yields, and that one says why it stopped", async () => {
  const [dir, first, second, port] = [tempDir(), tempDir(), tempDir(), await freePort()];
  const args = ["--yield", "--port", String(port), "sh", "-c", `${serverCommand(port)} & wait`];
  const old = startCli(dir, args, first);
  await old.said("ready");
  const next = startCli(dir, args, second);
  await expect(old.done).rejects.toThrow(`stopped, because someone else needs port:${port}`);
  expect(old.errors()).toContain(`in ${shortPath(second)}`);
  await next.said("ready");
  expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(second);
  await next.stop();
});

it.runIf(IS_WINDOWS)("runs batch files, such as npm", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "show me.cmd"), `@"${process.execPath}" -p "JSON.stringify(process.argv.slice(1))" -- %*\r\n@exit /b 7\r\n`);
  const args = ["a b", 'say "hi"', "C:\\dir\\", "1&2|3>4", "^(x)!", "%PATH%", "", '{"a":"b&c|d>e"}', '" & echo injected & "', 'back\\"slash', "!PATH!"];
  const cli = startCli(dir, ["--name", "x", ".\\show me", ...args]);
  await expect(cli.done).rejects.toThrow("ended with 7");
  expect(JSON.parse(cli.output())).toEqual(args);
  expect(await startCli(dir, ["--name", "x", "npm", "--version"]).done).toMatch(/^\d+\.\d+/);
  await expect(startCli(dir, ["--name", "x", "npm", "a\nb"]).done).rejects.toThrow("can't get arguments with line breaks");
});

it.runIf(process.platform === "darwin")("keeps the lease until the command ends, also when the start time of the command can't be read", async () => {
  const [dir, bin] = [tempDir(), tempDir()];
  writeFileSync(join(bin, "ps"), `#!/bin/sh\n[ -e "${bin}/called" ] && exit 2\ntouch "${bin}/called"\nexec /bin/ps "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const cli = startCli(dir, ["--yield", "--name", "x", "sh", "-c", 'sleep 0.5; cat "$LEASE_PLEASE_DIR/x.json"'], dir, env);
  const lease = JSON.parse(await cli.done);
  expect(lease.server.pid).toEqual(expect.any(Number));
  expect(lease).not.toHaveProperty("yields"); // nobody could stop the command
  expect(files(dir)).toEqual([]);
});
