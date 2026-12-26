/**
 * Leases on named resources, shared by all processes of one user on one machine.
 *
 * Each live lease is one JSON file, `<encoded name>.json`. Files are created with link(), which
 * fails if the file exists and never shows a half-written one, so only one session gets a name.
 * This file knows nothing about pi.
 */

import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { IS_WINDOWS, isAlive, processStart } from "./process/index.ts";
import type { ProcessId } from "./process/index.ts";

/** The command that runs on a lease from the command line. */
export interface Server {
  command: string;
  pid: number;
  /** Missing if the command was gone before its start time could be read. */
  processStart?: string;
}

export interface Lease extends ProcessId {
  /** Unique for each lease. Sessions can share a process, so the pid doesn't tell who owns it. */
  id: string;
  name: string;
  description: string;
  /** The agent session that holds it. Missing if it was taken on the command line. */
  session?: string;
  cwd: string;
  /** The TCP port that the lease covers, whatever its name. */
  port?: number;
  /** When the lease was taken, in ms since the epoch. */
  since: number;
  /** Whoever wants the name or the port stops the server and takes it, although the holder is alive. */
  yields?: true;
  server?: Server;
}

export type LeaseRequest = Pick<Lease, "name" | "description" | "session" | "cwd" | "port" | "yields">;

export interface WaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called when the wait starts, and again when another session gets the lease first. */
  onWait?: (holder: Lease) => void;
  pollMs?: number;
}

/** The wait for a lease took too long. */
export class StillHeldError extends Error {}

/** Every session must use the same folder. Not in ~/.cache, because cleaners may delete live leases there. */
export const defaultDir = () => process.env.LEASE_PLEASE_DIR || join(homedir(), ".local", "state", "lease-please");

/** A path as people write it, with `~` for the home folder. */
export const shortPath = (path: string) => (path === homedir() || path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path);

/** The same resource must get the same file, also on file systems that ignore case. */
export function normalizeName(input: string): string {
  const name = input.trim().toLowerCase();
  if (!/^[\w.:@/+ -]{1,80}$/.test(name)) {
    throw new Error(`Invalid name ${JSON.stringify(input)}: use 1 to 80 letters, digits, spaces and . : @ / + - _`);
  }
  return name;
}

/** The port that a lease covers. The name `port:3000` says it too, so agents don't have to repeat it. */
export function portOf(name: string, port?: number): number | undefined {
  const named = Number(/^port:(\d+)$/.exec(name)?.[1]);
  if (!(named > 0 && named < 65_536)) return port;
  if (port !== undefined && port !== named) throw new Error(`${name} can't be the name for port ${port}.`);
  return named;
}

let self: ProcessId | undefined;
function thisProcess(): ProcessId {
  if (!self) {
    const start = processStart(process.pid);
    if (!start) throw new Error("Can't read the start time of this process.");
    self = { pid: process.pid, processStart: start };
  }
  return self;
}

export class LeaseStore {
  readonly dir: string;
  readonly #endLease: (lease: Lease, dir: string) => Promise<void>;

  /** `endLease` cleans up after a dead or yielding lease. It runs before the lease is removed. */
  constructor(dir: string, endLease: (lease: Lease, dir: string) => Promise<void> = async () => {}) {
    this.dir = dir;
    this.#endLease = endLease;
  }

  /** Takes a lease. Waits while another session holds it. */
  async acquire(request: LeaseRequest, { timeoutMs, signal, onWait, pollMs = 1_000 }: WaitOptions): Promise<Lease> {
    const port = portOf(request.name, request.port);
    const deadline = Date.now() + timeoutMs;
    let lastHolder: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const { name } = request;
      const lease: Lease = { id: randomUUID(), ...request, ...(port && { port }), since: Date.now(), ...thisProcess() };
      if (this.#create(this.#leasePath(name), lease)) return lease;

      const holder = this.read(name);
      if (!holder) continue; // released between the two calls
      const keeps = isAlive(holder) && !holder.yields;
      if (!keeps && (await this.#stopAndRemove(holder))) continue;
      if (Date.now() >= deadline) {
        const minutes = Math.round(timeoutMs / 60_000);
        const by = holder.session ? "a session" : "the command line";
        throw new StillHeldError(`${name} is still held by ${by} in ${shortPath(holder.cwd)} (${holder.description}). Waited ${minutes} min.`);
      }
      if (keeps && holder.id !== lastHolder) {
        lastHolder = holder.id;
        onWait?.(holder);
      }
      await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 1)), undefined, { signal });
    }
  }

  /** The live leases, oldest first. Cleans up the dead ones. */
  async list(): Promise<Lease[]> {
    const live: Lease[] = [];
    for (const lease of this.#readAll()) {
      if (isAlive(lease)) live.push(lease);
      else await this.#stopAndRemove(lease);
    }
    return live.sort((a, b) => a.since - b.since);
  }

  /**
   * Finds another lease for the port of this one. If that lease yields, stops its server and removes it instead.
   * Call it right after `acquire`: of two sessions that take the same port at once, the second always finds the first.
   */
  async findPortHolder(own: Lease): Promise<Lease | undefined> {
    if (own.port === undefined) return undefined;
    for (const other of await this.list()) {
      if (other.id === own.id || other.port !== own.port) continue;
      if (!other.yields) return other;
      while (!(await this.#stopAndRemove(other)) && this.#exists(other)) await sleep(50); // someone else is at it
    }
    return undefined;
  }

  read(name: string): Lease | undefined {
    const path = this.#leasePath(name);
    try {
      return readJson<Lease>(path);
    } catch {
      throw new Error(`${path} is not a valid lease file. Delete it if no session uses ${name}.`);
    }
  }

  /** Saves changes to a lease that the caller holds. Throws if another session took it. */
  update(lease: Lease): void {
    const markers = this.#claim(lease);
    try {
      if (!markers || !this.#exists(lease)) throw new Error(`The lease on ${lease.name} was lost.`);
      const temporary = this.#writeTemporary(lease);
      retryOnWindows(() => renameSync(temporary, this.#leasePath(lease.name)));
    } finally {
      if (markers) this.#unclaim(lease, markers);
    }
  }

  /** Removes a lease that the caller holds. Returns false if another session took it. */
  release(lease: Lease): boolean {
    const markers = this.#claim(lease);
    if (!markers) return false;
    try {
      return this.#remove(lease);
    } finally {
      this.#unclaim(lease, markers);
    }
  }

  #leasePath(name: string): string {
    return join(this.dir, `${encodeURIComponent(name)}.json`);
  }

  #readAll(): Lease[] {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return readdirSync(this.dir)
      .filter((file) => file.endsWith(".json"))
      .flatMap((file) => {
        try {
          return readJson<Lease>(join(this.dir, file)) ?? [];
        } catch {
          return []; // acquire reports it when someone needs that name
        }
      });
  }

  #exists(lease: Lease): boolean {
    return this.read(lease.name)?.id === lease.id;
  }

  /** Only for a caller that has claimed the lease. */
  #remove(lease: Lease): boolean {
    const exists = this.#exists(lease);
    if (exists) removeFile(this.#leasePath(lease.name));
    return exists;
  }

  /** Cleans up after a dead or yielding lease and removes it. Returns false if another session is doing it. */
  async #stopAndRemove(lease: Lease): Promise<boolean> {
    const markers = this.#claim(lease);
    if (!markers) return false;
    try {
      const current = this.read(lease.name);
      if (current?.id === lease.id) {
        await this.#endLease(current, this.dir);
        this.#remove(current);
      }
      return true;
    } finally {
      this.#unclaim(lease, markers);
    }
  }

  /**
   * Takes the right to change or delete the file of a lease. Checking the file and then deleting it
   * is not atomic: another session could do the same and take the name in between, and we would
   * delete its new lease. So everyone, the holder too, first creates a marker file for this lease
   * id, and only then checks and deletes.
   *
   * Returns all markers of the lease, or nothing if a live process has claimed it. The marker of a
   * process that crashed is not replaced (that would be the same race again): the next one adds a
   * marker with the next number, and only one session can create that.
   */
  #claim(lease: Lease): string[] | undefined {
    const markers: string[] = [];
    for (;;) {
      const marker = join(this.dir, `${lease.id}.${markers.length + 1}.claim`);
      markers.push(marker);
      if (this.#create(marker, thisProcess())) return markers;
      const claimer = readJson<ProcessId>(marker);
      if (!claimer || isAlive(claimer)) return undefined;
    }
  }

  /** Markers of crashed processes must stay as long as the lease is there. */
  #unclaim(lease: Lease, markers: string[]): void {
    for (const marker of this.#exists(lease) ? markers.slice(-1) : markers) removeFile(marker);
  }

  /** Creates a file with all its content at once. Returns false if it exists. */
  #create(path: string, content: object): boolean {
    const temporary = this.#writeTemporary(content);
    try {
      linkSync(temporary, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      removeFile(temporary);
    }
  }

  #writeTemporary(content: object): string {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, `${randomUUID()}.tmp`);
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
    return path;
  }
}

const removeFile = (path: string) => retryOnWindows(() => rmSync(path, { force: true }));

/** Windows doesn't replace a file while someone reads it, and some programs also keep it from being deleted. That takes a moment only. */
function retryOnWindows(change: () => void): void {
  for (let tries = 1; ; tries++) {
    try {
      return change();
    } catch (error) {
      if (!IS_WINDOWS || tries === 50) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); // sleeps 10 ms
    }
  }
}

/** Undefined if there is no such file. Throws if the content is not JSON. */
function readJson<T>(path: string): T | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(text) as T;
}
