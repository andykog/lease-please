#!/usr/bin/env node
/** `lease-please [options] command`: runs a command while it holds a lease. `--list` shows all leases. For people, scripts and other agents. */

import { once } from "node:events";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { defaultDir, LeaseStore, normalizeName, shortPath } from "./leases.ts";
import type { Lease } from "./leases.ts";
import { endLease, stopLeftover } from "./leftovers.ts";
import { checkPortIsFree, IS_WINDOWS, processStart, startCommand, stopServer } from "./process/index.ts";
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

Options come before the command. For shell syntax: lease-please --port 3000 ${IS_WINDOWS ? "cmd /c" : "sh -c"} "a && b"`;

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

const describe = (lease: Lease) => `${lease.name} (${lease.description}, in ${shortPath(lease.cwd)})`;

async function main(args: string[]): Promise<number> {
  const parsed = parse(args);
  if (typeof parsed === "string") {
    console.log(parsed === "help" ? HELP : await new LeaseSession().listAll());
    return 0;
  }
  const { command, rest, name, yields } = parsed;
  const line = [command, ...rest].join(" ");
  const store = new LeaseStore(defaultDir(), endLease);
  const lease = await store.acquire(
    { name, description: parsed.description ?? line, cwd: process.cwd(), port: parsed.port, ...(yields && { yields }) },
    { timeoutMs: Infinity, onWait: (holder) => say(`waiting for ${describe(holder)}`) },
  );

  try {
    const other = await store.findPortHolder(lease);
    if (other) throw new Error(`Port ${lease.port} belongs to the lease ${describe(other)}. To wait for it, use --name ${other.name}.`);
    if (lease.port !== undefined) {
      const leftover = await stopLeftover(lease.port, store);
      if (leftover?.server) say(`stopped a server that an agent left on port ${lease.port}:\n${leftover.server}`);
      if (leftover?.watcher) say(`an agent left a watcher that can start a server on port ${lease.port} again. ${leftover.watcher}`);
      if (leftover?.problem) say(`something uses port ${lease.port}. ${leftover.problem}`);
      await checkPortIsFree(lease.port);
    }
    // Before the command starts: a signal that came first would end us and leave the command running.
    // Until the code below has set `lease.server`, no handler runs.
    process.on("SIGINT", () => {}); // the terminal sends Ctrl+C to the command too: wait until it ends
    for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => void stopServer(lease));
    const child = startCommand(command, rest);
    const ended = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    ended.catch(() => {}); // handled below
    if (child.pid !== undefined) {
      let start: string | undefined;
      try {
        start = processStart(child.pid);
      } catch {
        delete lease.yields; // without it, nobody can stop the command, so nobody may take the lease before it ends
      }
      lease.server = { command: line, pid: child.pid, processStart: start };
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
    const next = (await store.list()).find(({ id, name, port }) => id !== lease.id && (name === lease.name || (port !== undefined && port === lease.port)));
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
