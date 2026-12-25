/**
 * Servers that an agent started in its own shell and left running when its lease on the port ended.
 *
 * They stay up, so that the user can look at them, until another session takes the port. To never stop
 * a server of the user, a leftover must have the id of the session in its environment, and must have
 * started while that session held the lease. Only who holds the lease on a port touches its record.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStart } from "./leases.ts";
import type { Lease, ProcessId } from "./leases.ts";
import { describeListeners, findListeners, listProcesses, readEnvironment, stopProcesses, stopServer } from "./process.ts";

/** Agents set these for the commands in their shell, and servers inherit them. */
const SESSION_VARIABLES = ["PI_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID"];

/** A server with what runs around it, such as npm or a watcher that would start it again. */
interface Job {
  group: number;
  /** The whole process group started during the lease, so all of it can be stopped. Otherwise only `processes`. */
  whole: boolean;
  processes: ProcessId[];
}

interface Leftover {
  session: string;
  jobs: Job[];
}

const pathOf = (dir: string, port: number) => join(dir, `port-${port}.leftover`);

/** A subagent of Claude Code is `<session>/<agent>`, but its shell knows only the session. */
const mainSession = (session: string) => session.split("/")[0]!;

/** Stops the command of a lease from the command line, and remembers a server that an agent leaves on the port. Call it before the lease is removed. */
export async function endLease(lease: Lease, dir: string): Promise<void> {
  await stopServer(lease);
  if (lease.session === undefined || lease.port === undefined) return;
  const session = mainSession(lease.session);
  const known = (read(dir, lease.port)?.jobs ?? []).filter(isAlive); // from an earlier turn of this session
  const found = await findJobs(lease.port, session, lease.since);
  if (found.some(({ group }) => !known.some((job) => job.group === group))) {
    writeFileSync(pathOf(dir, lease.port), JSON.stringify({ session, jobs: found } satisfies Leftover), { mode: 0o600 });
  } else if (known.length === 0) {
    forget(dir, lease.port);
  }
}

/**
 * Stops the server that another session left on the port. Call it when you hold the lease on the port.
 * Returns the server as text, or nothing if there is none. One that `session` left itself keeps running.
 */
export async function stopLeftover(port: number, dir: string, session?: string): Promise<{ server: string; ours: boolean } | undefined> {
  const leftover = read(dir, port);
  if (!leftover) return undefined;
  const ours = session !== undefined && mainSession(session) === leftover.session;
  const jobs = await listeningJobs(port, leftover.jobs.filter(isAlive));
  const server = jobs.length > 0 ? await describeListeners(port) : undefined;
  if (!ours) {
    if (server) await stopProcesses(jobs.flatMap((job) => (job.whole ? [-job.group] : job.processes.map(({ pid }) => pid))));
    forget(dir, port);
  }
  return server === undefined ? undefined : { server, ours };
}

/** The servers on the port that the session started since then. */
async function findJobs(port: number, session: string, since: number): Promise<Job[]> {
  const listeners = await findListeners(port);
  if (listeners.length === 0) return [];
  const rows = await listProcesses();
  const jobs = new Map<number, Job>();
  for (const { pid, group, started } of rows.filter((row) => listeners.includes(row.pid))) {
    const isNew = (time: number) => time + 2_000 > since; // start times are rounded down
    if (!isNew(started)) continue;
    const environment = await readEnvironment(pid);
    if (!SESSION_VARIABLES.some((name) => environment.includes(`${name}=${session}`))) continue;
    const members = rows.filter((row) => row.group === group);
    // An older process in the group can be the agent itself, or a terminal.
    const whole = members.every((row) => isNew(row.started));
    const processes = identify(whole ? members.map((row) => row.pid) : [pid]);
    jobs.set(group, { group, whole, processes: [...(whole ? [] : (jobs.get(group)?.processes ?? [])), ...processes] });
  }
  return [...jobs.values()];
}

/** The jobs that have the port now. A watcher can have started its server again, so that can be a new process. */
async function listeningJobs(port: number, jobs: Job[]): Promise<Job[]> {
  if (jobs.length === 0) return [];
  const listeners = await findListeners(port);
  const groups = (await listProcesses()).filter(({ pid }) => listeners.includes(pid)).map(({ group }) => group);
  return jobs.filter((job) => (job.whole ? groups.includes(job.group) : job.processes.some(({ pid }) => listeners.includes(pid))));
}

const identify = (pids: number[]): ProcessId[] =>
  pids.flatMap((pid) => {
    const start = processStart(pid);
    return start === undefined ? [] : [{ pid, processStart: start }];
  });

/** As long as one of its processes lives, nobody else can get the number of the group. */
const isAlive = (job: Job) => job.processes.some(({ pid, processStart: start }) => processStart(pid) === start);

function read(dir: string, port: number): Leftover | undefined {
  try {
    return JSON.parse(readFileSync(pathOf(dir, port), "utf8")) as Leftover;
  } catch {
    return undefined; // missing, or its writer was killed: then the agent asks the user
  }
}

const forget = (dir: string, port: number) => rmSync(pathOf(dir, port), { force: true });
