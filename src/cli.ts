#!/usr/bin/env node
/** `lease-please [options] command`: runs a command while it holds a lease. `--list` shows all leases. For people, scripts and other agents. */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { defaultDir, LeaseStore, normalizeName, processStart } from "./leases.ts";
import type { Lease } from "./leases.ts";
import { checkPortIsFree, stopServer } from "./process.ts";
import { LeaseSession } from "./session.ts";

const HELP = `Usage: lease-please [options] command [arguments]
       lease-please --list

Takes a lease, runs the command and gives the lease back when the command ends.
If someone else holds the lease, waits until it is free.

  --port <number>       the port that the command uses. Also names the lease "port:<number>"
  --name <name>         name of the lease, such as app:excel. Needed without --port
  --description <text>  what other agents see. Default: the command
  --yield               let agents stop the command when they need the name or the port
  --list                show all leases on this machine
  --help                show this text

Options come before the command. For shell syntax: lease-please --port 3000 sh -c "a && b"`;

const options = {
  port: { type: "string" },
  name: { type: "string" },
  description: { type: "string" },
  yield: { type: "boolean" },
  list: { type: "boolean" },
  help: { type: "boolean" },
} as const;

const say = (text: string) => console.error(`lease-please: ${text}`);

function parse(args: string[]) {
  // The first word that is not an option starts the command. The options after it belong to the command.
  const { tokens } = parseArgs({ args, options, strict: false, allowPositionals: true, tokens: true });
  const start = tokens.find((token) => token.kind === "positional")?.index ?? args.length;
  const { values } = parseArgs({ args: args.slice(0, start), options });
  const [command, ...rest] = args.slice(start);
  if (values.help) return "help";
  if (values.list) return "list";
  if (!command) throw new Error("Which command? See lease-please --help.");
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65_536)) throw new Error(`Invalid port ${values.port}.`);
  const name = values.name ?? (port && `port:${port}`);
  if (!name) throw new Error("Pass --port or --name, so others know what you use.");
  return { command, rest, port, name: normalizeName(name), description: values.description, yields: values.yield };
}

const describe = (lease: Lease) => `${lease.name} (${lease.description}, in ${lease.cwd})`;

async function main(args: string[]): Promise<number> {
  const parsed = parse(args);
  if (typeof parsed === "string") {
    console.log(parsed === "help" ? HELP : await new LeaseSession().listAll());
    return 0;
  }
  const { command, rest, port, name, yields } = parsed;
  const line = [command, ...rest].join(" ");
  const store = new LeaseStore(defaultDir(), stopServer);
  const lease = await store.acquire(
    { name, description: parsed.description ?? line, cwd: process.cwd(), ...(yields && { yields }) },
    { timeoutMs: Infinity, onWait: (holder) => say(`waiting for ${describe(holder)}`) },
  );

  try {
    if (port !== undefined) {
      const other = await store.findPortHolder(port, lease);
      if (other) throw new Error(`Port ${port} belongs to the lease ${describe(other)}. To wait for it, use --name ${other.name}.`);
      await checkPortIsFree(port);
    }
    // In the foreground of the terminal, so that keys and Ctrl+C reach the command as usual.
    const child = spawn(command, rest, { stdio: "inherit" });
    const ended = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    ended.catch(() => {}); // handled below
    if (child.pid !== undefined) {
      lease.server = { command: line, port, pid: child.pid, processStart: processStart(child.pid) };
      process.on("SIGINT", () => {}); // the terminal sends Ctrl+C to the command too: wait until it ends
      for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => void stopServer(lease));
      try {
        store.update(lease);
      } catch {
        await stopServer(lease); // a yielding lease can be taken before the command starts
      }
    }
    const [code, signal] = await ended.catch((error: Error) => {
      throw new Error(`Can't run ${command}: ${error.message}`);
    });
    if (store.release(lease)) return code ?? 128 + constants.signals[signal!];
    const next = await findSuccessor(store, lease);
    say(`stopped, because ${next ? `someone else needs ${describe(next)}` : `someone else took ${name}`}`);
    return 128 + constants.signals.SIGTERM;
  } catch (error) {
    store.release(lease);
    throw error;
  }
}

/** Who took our name or port. The new lease appears a moment after our command was stopped. */
async function findSuccessor(store: LeaseStore, lease: Lease): Promise<Lease | undefined> {
  for (let i = 0; i < 20; i++) {
    const port = lease.server?.port;
    const next = (await store.list()).find(({ id, name, server }) => id !== lease.id && (name === lease.name || (port !== undefined && server?.port === port)));
    if (next) return next;
    await sleep(100);
  }
  return undefined;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  say((error as Error).message);
  process.exitCode = 1;
}
