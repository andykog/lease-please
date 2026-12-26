/** What Linux tells about processes in /proc. Read directly, because small systems have no `ps` or `lsof`. */

import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import type { ProcessRow } from "./index.ts";

/** Not a date: Linux knows only the time since the boot, so the date can differ by a second between calls. */
export function processStart(pid: number): string | undefined {
  const stat = readStat(pid);
  return stat && `${bootId()} ${stat.ticks}`;
}

const bootId = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

export async function listProcesses(): Promise<ProcessRow[]> {
  const boot = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))![1]) * 1_000;
  const id = bootId();
  return pids().flatMap((pid) => {
    const stat = readStat(pid);
    if (!stat) return [];
    const started = boot + Number(stat.ticks) * 10; // 100 ticks per second
    return [{ pid, parent: stat.parent, group: stat.group, started, processStart: `${id} ${stat.ticks}` }];
  });
}

export async function portOwners(port: number): Promise<number[]> {
  const local = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const tables = [readFileSync("/proc/net/tcp", "utf8"), attempt(() => readFileSync("/proc/net/tcp6", "utf8")) ?? ""]; // IPv6 can be off
  const rows = tables.flatMap((table) => table.split("\n").map((line) => line.trim().split(/\s+/)));
  const sockets = new Set(rows.filter(([, address, , state]) => state === "0A" && address!.endsWith(local)).map((row) => `socket:[${row[9]}]`));
  return pids().filter((pid) => {
    const files = attempt(() => readdirSync(`/proc/${pid}/fd`)) ?? [];
    return files.some((file) => sockets.has(attempt(() => readlinkSync(`/proc/${pid}/fd/${file}`)) ?? ""));
  });
}

export const readCommand = async (pid: number) => attempt(() => readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ")) ?? "";

export const readFolder = async (pid: number) => attempt(() => readlinkSync(`/proc/${pid}/cwd`));

export const readEnvironment = async (pid: number) => attempt(() => readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) ?? [];

/** Undefined if there is no such process, or if it has ended and only its parent doesn't know yet. */
function readStat(pid: number): { parent: number; group: number; ticks: string } | undefined {
  const stat = attempt(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (stat === undefined) return undefined;
  // The second field is the program name and can contain spaces and brackets: skip past it.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // The main thread can end before the others, and as long as they run, the ports stay open.
  if (fields[0] === "Z" && Number(fields[17]) <= 1) return undefined;
  return { parent: Number(fields[1]), group: Number(fields[2]), ticks: fields[19]! };
}

const pids = () => readdirSync("/proc").map(Number).filter((pid) => pid > 0);

/** Processes can end while we read about them, and those of other users can't be read. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
