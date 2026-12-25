/** The leases of one agent session, and what its agent is told about them. This file knows nothing about any agent. */

import { homedir } from "node:os";
import { defaultDir, LeaseStore, normalizeName } from "./leases.ts";
import type { Lease } from "./leases.ts";
import { findListeners, isRunning, startServer, stopServer } from "./process.ts";

export interface AcquireParams {
  name: string;
  description: string;
  port?: number;
  wait_minutes?: number;
}

export interface ExecParams {
  /** Name of a lease that the session holds. */
  lease: string;
  command: string;
}

/** What a tool call knows about the session that makes it. */
export interface CallContext {
  /** Id of the session, for the lease file. */
  session: string;
  cwd: string;
  signal?: AbortSignal;
  /** Shows a message while the call runs. */
  say?: (text: string) => void;
  /** Tells the agent when the lease ends by itself, if that is not the end of its turn. */
  ending?: string;
}

const shortPath = (path: string) => (path === homedir() || path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

/** One line about a lease. */
function describeLease(lease: Lease, ours = false): string {
  const minutes = Math.floor((Date.now() - lease.since) / 60_000);
  const holder = ours ? "this session" : `${lease.session ? "session" : "command line"} in ${shortPath(lease.cwd)}`;
  const facts = [holder, `held for ${minutes || "less than 1"} min`];
  if (lease.port && lease.server) facts.push(`server on port ${lease.port}`);
  else if (lease.port && lease.name !== `port:${lease.port}`) facts.push(`port ${lease.port}`);
  if (lease.yields) facts.push("yields to agents");
  return `- ${lease.name}: ${lease.description} (${facts.join(", ")})`;
}

const describeLeases = (leases: Lease[], isOurs: (lease: Lease) => boolean) =>
  leases.map((lease) => describeLease(lease, isOurs(lease))).join("\n") || "No session holds a lease.";

/** What the agent has to do with a lease that it holds. */
const releaseAdvice = (ending = "When your turn ends or the user stops it, the lease ends too.") => `Call lease_release as soon as you are done. ${ending}`;

export class LeaseSession {
  readonly #store = new LeaseStore(defaultDir(), stopServer);
  /** The leases of this session, by name. */
  readonly #held = new Map<string, Lease>();
  /** The acquire and exec calls that still run, by name. */
  readonly #running = new Map<string, Promise<unknown>>();
  /** The leases that are being released, by name. A server can need seconds to stop. */
  readonly #releasing = new Map<string, Promise<void>>();
  /** Ids of the leases of other sessions that the agent was told about in this turn. */
  readonly #seen = new Set<string>();
  readonly #onChange: (held: string[], waitingFor?: string) => void;
  /** Stops the running calls. */
  #abort = new AbortController();

  /** `onChange` is called when the session takes, awaits or releases a lease. */
  constructor(onChange: (held: string[], waitingFor?: string) => void = () => {}) {
    this.#onChange = onChange;
  }

  /** Takes a lease, or shows leases that the agent should know first. Returns the reply for the agent. */
  async acquire(params: AcquireParams, context: CallContext): Promise<string> {
    const name = normalizeName(params.name);
    return this.#run(name, context, (signal) => this.#acquire(name, params, { ...context, signal }));
  }

  /** Starts a command that runs until the lease ends. If that fails, the session keeps the lease. Returns the reply for the agent. */
  async exec(params: ExecParams, context: CallContext): Promise<string> {
    const name = normalizeName(params.lease);
    return this.#run(name, context, (signal) => this.#exec(name, params.command, { ...context, signal }));
  }

  /** Gives back one lease, or all. Returns the reply for the agent. */
  async release(input?: string): Promise<string> {
    const name = input === undefined ? undefined : normalizeName(input);
    const leases = this.#finished().filter((lease) => name === undefined || lease.name === name);
    if (leases.length === 0) return `This session doesn't hold ${name ?? "any lease"}.`;
    await Promise.all(leases.map((lease) => this.#release(lease)));
    return `Released ${leases.map((lease) => lease.name).join(", ")}.`;
  }

  /** What the agent sees when it asks for all leases. */
  async list(): Promise<string> {
    const leases = await this.#listForAgent();
    this.#takeUnseen(leases);
    return describeLeases(leases, this.#isOurs);
  }

  /** What the user sees: also the leases that yield. */
  async listAll(): Promise<string> {
    return describeLeases(await this.#store.list(), this.#isOurs);
  }

  /** An idle session must not keep others waiting. Calls that still run in the background go on. */
  async endTurn(): Promise<void> {
    this.#seen.clear(); // by the next turn, the agent may have forgotten them
    await Promise.all(this.#finished().map((lease) => this.#release(lease)));
  }

  /** Stops the running calls and releases everything. The session can take leases again after that. */
  async close(): Promise<void> {
    this.#abort.abort();
    this.#abort = new AbortController();
    const running = [...this.#running.values()].map((call) => call.catch(() => {}));
    await Promise.all([this.endTurn(), ...running]);
  }

  readonly #isOurs = (lease: Lease) => this.#held.get(lease.name)?.id === lease.id;

  /** The leases that no running call works on. */
  #finished(): Lease[] {
    return [...this.#held.values()].filter((lease) => !this.#running.has(lease.name));
  }

  /** What agents see. A yielding lease is never in their way, so they don't have to know about it. */
  async #listForAgent(): Promise<Lease[]> {
    return (await this.#store.list()).filter((lease) => !lease.yields);
  }

  /** The leases of other sessions that the agent doesn't know yet. After this call it does. */
  #takeUnseen(leases: Lease[]): Lease[] {
    const unseen = leases.filter((lease) => !this.#isOurs(lease) && !this.#seen.has(lease.id));
    for (const { id } of unseen) this.#seen.add(id);
    return unseen;
  }

  /** Runs the calls for a name one after the other. */
  async #run(name: string, context: CallContext, work: (signal: AbortSignal) => Promise<string>): Promise<string> {
    const signal = AbortSignal.any([this.#abort.signal, ...(context.signal ? [context.signal] : [])]);
    // Agents can make several calls at once, and take a lease again while it is still being released.
    // Without this, the call would wait for our own lease, or say that we hold one that is about to go.
    for (let other; (other = this.#running.get(name) ?? this.#releasing.get(name)); ) await other.catch(() => {});
    signal.throwIfAborted();
    const call = this.#releaseIfAborted(name, signal, work(signal));
    this.#running.set(name, call);
    try {
      return await call;
    } finally {
      this.#running.delete(name);
    }
  }

  /** The end of a turn skips the leases of running calls. So a call that was stopped has to release its lease itself. */
  async #releaseIfAborted(name: string, signal: AbortSignal, work: Promise<string>): Promise<string> {
    try {
      const reply = await work;
      signal.throwIfAborted();
      return reply;
    } catch (error) {
      const lease = this.#held.get(name);
      if (signal.aborted && lease) await this.#release(lease);
      throw error;
    }
  }

  #changed(waitingFor?: string): void {
    this.#onChange([...this.#held.keys()], waitingFor);
  }

  #release(lease: Lease): Promise<void> {
    const running = this.#releasing.get(lease.name);
    if (running) return running;
    const release = this.#stopAndRelease(lease).finally(() => this.#releasing.delete(lease.name));
    this.#releasing.set(lease.name, release);
    return release;
  }

  async #stopAndRelease(lease: Lease): Promise<void> {
    try {
      await stopServer(lease);
    } finally {
      this.#store.release(lease);
      if (this.#isOurs(lease)) this.#held.delete(lease.name);
      this.#changed();
    }
  }

  async #acquire(name: string, params: AcquireParams, { session, cwd, signal, say, ending }: CallContext): Promise<string> {
    let lease = this.#held.get(name);
    if (lease) {
      if (params.port !== undefined && params.port !== lease.port) {
        throw new Error(`You already hold ${name}, ${lease.port ? `for port ${lease.port}` : "without a port"}. To change the port, release it first.`);
      }
    } else {
      const leases = await this.#listForAgent();
      if (!leases.some((other) => other.name === name)) {
        const unseen = this.#takeUnseen(leases);
        if (unseen.length > 0) {
          return [
            "Nothing taken yet. Other sessions hold:",
            ...unseen.map((other) => describeLease(other)),
            "If yours is one of these, acquire it by that name to wait for it.",
            "If it is something else, repeat this call.",
          ].join("\n");
        }
      }
      const description = params.description.replace(/\s+/g, " ").trim();
      try {
        lease = await this.#store.acquire(
          { name, description, session, cwd, port: params.port },
          {
            timeoutMs: (params.wait_minutes ?? 15) * 60_000,
            signal,
            onWait: (holder) => {
              this.#changed(name);
              say?.(`Waiting. Another session holds it:\n${describeLease(holder)}`);
            },
          },
        );
        this.#held.set(name, lease);
      } finally {
        this.#changed();
      }
      try {
        const other = await this.#store.findPortHolder(lease);
        if (other) throw new Error(`Port ${lease.port} belongs to another lease, so ${name} was released:\n${describeLease(other, this.#isOurs(other))}\nTo use the port, acquire ${other.name}.`);
      } catch (error) {
        await this.#release(lease);
        throw error;
      }
    }

    const { server, port } = lease;
    const lines = [`You hold ${name}.`];
    if (server) {
      lines.push(`\`${server.command}\` ${(await isRunning(server, port)) ? "still runs" : "does not run any more. To start it again, call lease_exec"}.`);
    } else if (port) {
      const listeners = await findListeners(port);
      // Claude Code shows an agent only the names of the other tools. "If you have it": users can turn lease_exec off.
      lines.push(listeners
        ? `But something uses port ${port} without a lease:\n${listeners}\nIf you didn't start it, ask the user before you stop it.`
        : "To start a server on it, use the tool lease_exec if you have it, not your shell. The server then stops when the lease ends.");
    }
    lines.push(releaseAdvice(ending));
    const unseen = this.#takeUnseen(await this.#listForAgent());
    if (unseen.length > 0) {
      lines.push("Other sessions also hold these. If one is the same thing as yours, release yours and acquire it by that name:", ...unseen.map((other) => describeLease(other)));
    }
    return lines.join("\n");
  }

  async #exec(name: string, command: string, { cwd, signal, ending }: CallContext): Promise<string> {
    const lease = this.#held.get(name);
    if (!lease) throw new Error(`Nothing was started, because this session doesn't hold ${name}. Take it with lease_acquire first. Leases from an earlier turn have ended.`);
    const { server, port } = lease;
    const runs = server?.command === command && lease.cwd === cwd && (await isRunning(server, port));
    if (!runs) await this.#restart(lease, command, cwd, signal);
    return [
      `\`${command}\` runs in ${shortPath(cwd)}${port ? ` on port ${port}` : ""} and stops when ${name} ends. Its output is in ${this.#store.logPath(lease)}.`,
      releaseAdvice(ending),
    ].join("\n");
  }

  /** Replaces the server of a lease that we hold. */
  async #restart(lease: Lease, command: string, cwd: string, signal?: AbortSignal): Promise<void> {
    await stopServer(lease);
    try {
      await startServer({
        command,
        port: lease.port,
        cwd,
        logPath: this.#store.logPath(lease),
        signal,
        onSpawn: (server) => {
          Object.assign(lease, { server, cwd });
          this.#store.update(lease);
        },
      });
    } catch (error) {
      if (signal?.aborted) throw error; // the lease ends now, and that stops the server
      await stopServer(lease);
      delete lease.server;
      this.#store.update(lease);
      throw new Error(`${(error as Error).message}\nYou still hold ${lease.name}. Call lease_exec again, or release it.`);
    }
  }
}
