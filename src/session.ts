/** The leases of one agent session, and what its agent is told about them. This file knows nothing about any agent. */

import { homedir } from "node:os";
import { defaultDir, LeaseStore, normalizeName } from "./leases.ts";
import type { Lease } from "./leases.ts";
import { isRunning, startServer, stopServer } from "./process.ts";

export interface AcquireParams {
  name: string;
  description: string;
  command?: string;
  port?: number;
  wait_minutes?: number;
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
  if (lease.server?.port) facts.push(`server on port ${lease.server.port}`);
  if (lease.yields) facts.push("yields to agents");
  return `- ${lease.name}: ${lease.description} (${facts.join(", ")})`;
}

const describeLeases = (leases: Lease[], isOurs: (lease: Lease) => boolean) =>
  leases.map((lease) => describeLease(lease, isOurs(lease))).join("\n") || "No session holds a lease.";

export class LeaseSession {
  readonly #store = new LeaseStore(defaultDir(), stopServer);
  /** The leases of this session, by name. */
  readonly #held = new Map<string, Lease>();
  /** The acquire calls that still run, by name. */
  readonly #running = new Map<string, Promise<unknown>>();
  /** The leases that are being released, by name. A server can need seconds to stop. */
  readonly #releasing = new Map<string, Promise<void>>();
  /** Ids of the leases of other sessions that the agent was told about. */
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
    const signal = AbortSignal.any([this.#abort.signal, ...(context.signal ? [context.signal] : [])]);
    // Agents can make several calls at once, and take a lease again while it is still being released.
    // Without this, the call would wait for our own lease, or say that we hold one that is about to go.
    for (let other; (other = this.#running.get(name) ?? this.#releasing.get(name)); ) await other.catch(() => {});
    signal.throwIfAborted();
    const call = this.#acquire(name, params, { ...context, signal });
    this.#running.set(name, call);
    try {
      return await call;
    } finally {
      this.#running.delete(name);
    }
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
    const command = params.command ?? lease?.server?.command;
    const port = params.port ?? (params.command ? undefined : lease?.server?.port);
    if (port !== undefined && !command) throw new Error("`port` only works with `command`. To lease a port without a server, put it in the name.");

    if (!lease) {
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
          { name, description, session, cwd },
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
    }

    try {
      if (command) await this.#serve(lease, command, port, cwd, signal);
      const unseen = this.#takeUnseen(await this.#listForAgent());
      signal?.throwIfAborted(); // nobody reads the reply, so nobody would release the lease

      const lines = [`You hold ${name}.`];
      if (command) lines.push(`\`${command}\` runs in ${shortPath(cwd)}${port === undefined ? "" : ` on port ${port}`}. Its output is in ${this.#store.logPath(lease)}.`);
      ending ??= `When your turn ends or the user stops it, the lease ends too${command ? " and the server stops" : ""}.`;
      lines.push(`Call lease_release as soon as you are done. ${ending}`);
      if (unseen.length > 0) {
        lines.push("Other sessions also hold these. If one is the same thing as yours, release yours and acquire it by that name:", ...unseen.map((other) => describeLease(other)));
      }
      return lines.join("\n");
    } catch (error) {
      await this.#release(lease);
      throw error;
    }
  }

  /** Starts the server of a lease that we hold, unless the same one runs already. */
  async #serve(lease: Lease, command: string, port: number | undefined, cwd: string, signal?: AbortSignal): Promise<void> {
    const old = lease.server;
    if (old && old.command === command && old.port === port && lease.cwd === cwd && (await isRunning(old))) return;
    await stopServer(lease);

    // Two sessions can take different names and start on the same port at the same moment. Each then
    // sees the port open, whoever opened it. A lease stores its server before the port opens, so the
    // second check always finds the other one.
    const checkPort = async () => {
      const other = port === undefined ? undefined : await this.#store.findPortHolder(port, lease);
      if (other) throw new Error(`Port ${port} belongs to another lease, so ${lease.name} was released:\n${describeLease(other, this.#isOurs(other))}\nTo use the port, acquire ${other.name}.`);
    };
    await checkPort();
    await startServer({
      command,
      port,
      cwd,
      logPath: this.#store.logPath(lease),
      signal,
      onSpawn: (server) => {
        Object.assign(lease, { server, cwd });
        this.#store.update(lease);
      },
    });
    await checkPort();
    // The port could belong to a yielding server that started together with ours and is stopped now.
    if (!(await isRunning(lease.server!))) throw new Error(`\`${command}\` could not keep its port, so ${lease.name} was released. Try again.`);
  }
}
