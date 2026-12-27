/**
 * Servers that an agent started in its own shell and left running when its lease on the port ended.
 *
 * They stay up, so that the user can look at them, until another session takes the port. To never stop
 * a server of the user, a leftover must have the id of the session in its environment, and must have
 * started while that session held the lease. Only who holds the lease on a port touches its record.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Lease, LeaseStore } from "./leases.ts";
import { describeListeners, describeProcesses, findListeners, IS_WINDOWS, isIn, isListening, listProcesses, processTree, readEnvironment, stopProcesses, stopServer, waitUntilFree } from "./process/index.ts";
import type { ProcessId, ProcessRow } from "./process/index.ts";

/** Agents set these for the commands in their shell, and servers inherit them. */
const SESSION_VARIABLES = ["PI_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID"];

/** A server with what runs around it, such as npm or a watcher that would start it again. */
interface Job {
  /** The process group. On Windows, which has none, the last parent of the server that the session started during the lease. */
  group: number;
  /** All of the job started during the lease, so all of it can be stopped. Otherwise only `processes`. */
  whole: boolean;
  processes: ProcessId[];
  /**
   * The parents of the server in a whole job, the nearest first. One that outlives the server can start it again.
   * All of them, because a watcher can run the server through npm or a shell, which end with it.
   */
  watchers?: ProcessId[];
}

interface Leftover {
  session: string;
  jobs: Job[];
  /** Why it is not known if the session left a server. */
  problem?: string;
}

/** What the next holder of the port has to know. */
export interface LeftoverReport {
  /** The session that asks left it itself. */
  ours: boolean;
  /** The server that was stopped or, if it is ours, still runs. If only its watcher was left, that was stopped. */
  server?: string;
  /** Nothing listens now, but a watcher can start a server on the port again: why it was not stopped, and which one it is. */
  watcher?: string;
  /** Why a server that may be a leftover was not stopped. */
  problem?: string;
}

const NEEDED = "It was not stopped, because it is also needed for another port that has a lease";

const pathOf = (dir: string, port: number) => join(dir, `port-${port}.leftover`);

/** A subagent of Claude Code is `<session>/<agent>`, but its shell knows only the session. */
const mainSession = (session: string) => session.split("/")[0]!;

/** Stops the command of a lease from the command line, and remembers a server that an agent leaves on the port. Call it before the lease is removed. */
export async function endLease(lease: Lease, dir: string): Promise<void> {
  await stopServer(lease);
  if (lease.session === undefined || lease.port === undefined) return;
  const session = mainSession(lease.session);
  const before = read(dir, lease.port)?.jobs ?? []; // from an earlier turn of this session
  let known: Job[] = [];
  const save = (leftover: Leftover) => writeFileSync(pathOf(dir, lease.port!), JSON.stringify(leftover), { mode: 0o600 });
  let found: Job[];
  try {
    if (before.length > 0) known = aliveJobs(before, await listProcesses());
    found = await findJobs(lease.port, session, lease.since);
  } catch (error) {
    // The lease must end all the same. Who needs the port next is told about it.
    if (known.length === 0) save({ session, jobs: [], problem: `Can't tell if an agent left it there: ${(error as Error).message}.` });
    return;
  }
  if (found.some(({ group }) => !known.some((job) => job.group === group))) save({ session, jobs: found });
  else if (known.length === 0) forget(dir, lease.port);
}

/**
 * Stops the server that another session left on the port. Call it when you hold the lease on the port.
 * Returns nothing if there is none. One that `session` left itself keeps running.
 */
export async function stopLeftover(port: number, store: LeaseStore, session?: string): Promise<LeftoverReport | undefined> {
  const leftover = read(store.dir, port);
  if (!leftover) return undefined;
  const ours = session !== undefined && mainSession(session) === leftover.session;
  try {
    const { problem } = leftover;
    if (problem) return (await isListening(port)) ? { ours, problem } : undefined;
    const jobs = await jobsForPort(port, leftover.jobs);
    if (jobs.length === 0) return undefined;
    const server = await describeListeners(port);
    if (ours) return server ? { ours, server } : undefined;
    const { holders, targets } = await findTargets(port, jobs, store);
    if (!targets && !server) return { ours, watcher: `${NEEDED}:\n${await describeProcesses(holders)}` };
    if (!targets) return { ours, problem: `An agent left it there. ${NEEDED}.` };
    const stopped = server ?? (await describeProcesses(holders));
    await stopProcesses(targets);
    await waitUntilFree(port);
    return { ours, server: stopped };
  } catch (error) {
    return { ours, problem: `Can't tell if an agent left it there: ${(error as Error).message}.` };
  } finally {
    if (!ours) forget(store.dir, port);
  }
}

/**
 * What to stop, so that the jobs free the port. One command can start servers on several ports, and
 * those on ports with a lease must stay, with all that runs around them. No targets if one of these holds the port.
 */
async function findTargets(port: number, jobs: Job[], store: LeaseStore): Promise<{ holders: number[]; targets?: number[] }> {
  const leased = (await store.list()).flatMap((lease) => (lease.port === undefined || lease.port === port ? [] : [lease.port]));
  const [listeners, others, rows] = await Promise.all([findListeners(port), Promise.all(leased.map(findListeners)), listProcesses()]);
  const parents = new Map(rows.map(({ pid, parent }) => [pid, parent]));
  const keep = new Set<number>();
  for (const server of others.flat()) {
    for (let pid: number | undefined = server; pid && !keep.has(pid); pid = parents.get(pid)) keep.add(pid);
    for (const pid of processTree(server, rows)) keep.add(pid);
  }
  // Between restarts nothing listens, and the watcher is what would take the port again.
  const holders = listeners.length > 0 ? listeners : jobs.flatMap((job) => watcherOf(job, rows)?.pid ?? []);
  if (holders.some((pid) => keep.has(pid))) return { holders };
  const targets = jobs.flatMap((job) => {
    if (!job.whole) return job.processes.filter((known) => isIn(rows, known)).map(({ pid }) => pid);
    const members = membersOf(job, rows);
    return IS_WINDOWS || members.some((pid) => keep.has(pid)) ? members.filter((pid) => !keep.has(pid)) : [-job.group];
  });
  return { holders, targets };
}

/** The nearest parent of the server that still runs. If that is not needed for another port, it can be stopped, also when those above it are. */
const watcherOf = ({ watchers = [] }: Job, rows: ProcessRow[]) => watchers.find((known) => isIn(rows, known));

/** What runs in a whole job now. */
function membersOf({ group, processes }: Job, rows: ProcessRow[]): number[] {
  if (!IS_WINDOWS) return rows.filter((row) => row.group === group).map(({ pid }) => pid);
  // The number of the group can belong to another process by now, so start from the processes that are known.
  const alive = processes.filter((known) => isIn(rows, known));
  return [...new Set(alive.flatMap(({ pid }) => processTree(pid, rows)))];
}

/** The servers on the port that the session started since then. */
async function findJobs(port: number, session: string, since: number): Promise<Job[]> {
  const listeners = await findListeners(port);
  if (listeners.length === 0) return [];
  const rows = await listProcesses();
  const jobs = new Map<number, Job>();
  const isNew = ({ started }: ProcessRow) => started + (IS_WINDOWS ? 0 : 2_000) > since; // start times are rounded down
  for (const server of rows.filter((row) => listeners.includes(row.pid) && isNew(row))) {
    if (!(await isOf(session, server.pid))) continue;
    const group = server.group ?? (await lastParent(server, rows, async (row) => isNew(row) && (await isOf(session, row.pid))));
    const tree = IS_WINDOWS ? processTree(group, rows) : [];
    const members = rows.filter((row) => (IS_WINDOWS ? tree.includes(row.pid) : row.group === group));
    // An older process in the group can be the agent itself, or a terminal.
    const whole = members.every(isNew);
    const processes = (whole ? members : [server]).map(({ pid, processStart }) => ({ pid, processStart }));
    const watchers = whole ? parentsOf(server, members) : [];
    jobs.set(group, { group, whole, watchers, processes: [...(whole ? [] : (jobs.get(group)?.processes ?? [])), ...processes] });
  }
  return [...jobs.values()];
}

/** Those that are in the list, the nearest first. */
function parentsOf({ parent }: ProcessRow, rows: ProcessRow[]): ProcessId[] {
  const row = rows.find(({ pid }) => pid === parent);
  return row ? [{ pid: row.pid, processStart: row.processStart }, ...parentsOf(row, rows)] : [];
}

/** Tells if the process has the id of the session. False if its environment can't be read. */
async function isOf(session: string, pid: number): Promise<boolean> {
  const environment = await readEnvironment(pid);
  return SESSION_VARIABLES.some((name) => environment.includes(`${name}=${session}`));
}

/**
 * The shell that the agent ran the command in or, if that has ended, the command. The agent itself doesn't have the id
 * of its session, only its shell. Its age doesn't tell them apart: an agent that was resumed is newer than its old lease.
 */
async function lastParent(server: ProcessRow, rows: ProcessRow[], isOurs: (row: ProcessRow) => Promise<boolean>): Promise<number> {
  const parent = rows.find((row) => row.pid === server.parent);
  return parent && (await isOurs(parent)) ? lastParent(parent, rows, isOurs) : server.pid;
}

/** The job may have a new listener after a restart, or none yet while the watcher is restarting it. */
async function jobsForPort(port: number, jobs: Job[]): Promise<Job[]> {
  if (jobs.length === 0) return [];
  const listeners = await findListeners(port);
  const rows = await listProcesses();
  if (listeners.length === 0) return jobs.filter((job) => watcherOf(job, rows));
  return aliveJobs(jobs, rows).filter((job) => (job.whole ? membersOf(job, rows) : job.processes.map(({ pid }) => pid)).some((pid) => listeners.includes(pid)));
}

/** As long as one of its processes lives, nobody else can get the number of a process group. */
const aliveJobs = (jobs: Job[], rows: ProcessRow[]) => jobs.filter((job) => job.processes.some((known) => isIn(rows, known)));

function read(dir: string, port: number): Leftover | undefined {
  try {
    return JSON.parse(readFileSync(pathOf(dir, port), "utf8")) as Leftover;
  } catch {
    return undefined; // missing, or its writer was killed: then the agent asks the user
  }
}

const forget = (dir: string, port: number) => rmSync(pathOf(dir, port), { force: true });
