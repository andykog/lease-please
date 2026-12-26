/** What Windows tells about processes through PowerShell and `netstat`. Every Windows has both. */

import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { uptime } from "node:os";
import { delimiter, resolve } from "node:path";
import { promisify } from "node:util";
import type { ProcessRow } from "./index.ts";

/** With their folder, because other programs on the PATH can have the same names. */
const SYSTEM = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32`;
const POWERSHELL = `${SYSTEM}\\WindowsPowerShell\\v1.0\\powershell.exe`;

/** PowerShell alone can take seconds to start on a busy machine. */
const TIMEOUT_MS = 20_000;

/** A number of 100 ns steps since 1601, which never changes: unlike a date, it doesn't depend on the time zone. */
export function processStart(pid: number): string | undefined {
  // `Get-Process -Id` fails if there is no such process. This way, a failure always means that Windows doesn't tell.
  const [command, args, options] = powershell(`Get-Process | Where-Object { $_.Id -eq ${pid} } | ForEach-Object { $_.StartTime.ToFileTimeUtc() }`);
  try {
    return execFileSync(command, args, { ...options, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() || undefined;
  } catch (error) {
    throw failure("PowerShell", error);
  }
}

export async function listProcesses(): Promise<ProcessRow[]> {
  // Windows doesn't tell the start times of processes of other users. They come first: if another process gets a pid
  // between the two questions, it then has a start time that is too old, so nobody takes it for a process they know.
  const text = await runPowershell(`
    $starts = @{}
    Get-Process | ForEach-Object { try { $starts[$_.Id] = $_.StartTime.ToFileTimeUtc() } catch {} }
    Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($starts[[int]$_.ProcessId])" }`);
  const rows = text.trim().split("\n").map((line) => {
    const [pid, parent, processStart = ""] = line.trim().split(" ");
    return { pid: Number(pid), parent: Number(parent), started: toTime(processStart), processStart };
  });
  // Windows keeps the number of a parent that has ended, and another process can have it by now.
  const starts = new Map(rows.map(({ pid, started }) => [pid, started]));
  return rows.map((row) => ({ ...row, parent: starts.get(row.parent)! <= row.started ? row.parent : 0 }));
}

/** In ms since 1970. NaN if it is not known. */
const toTime = (processStart: string) => Number(processStart || NaN) / 10_000 - 11_644_473_600_000;

/** The process can't run anymore, whatever has its pid now. */
export const startedBeforeBoot = (processStart: string) => toTime(processStart) < Date.now() - uptime() * 1_000 - 60_000;

export async function portOwners(port: number): Promise<number[]> {
  const lines = (await output("netstat", `${SYSTEM}\\netstat.exe`, ["-ano"], { timeout: TIMEOUT_MS, windowsHide: true })).split("\n");
  const owners = lines.flatMap((line) => {
    const [protocol, local, remote, , pid] = line.trim().split(/\s+/);
    // The state is in the language of the system, but only a listening socket has no remote port.
    return protocol === "TCP" && local!.endsWith(`:${port}`) && remote!.endsWith(":0") ? [Number(pid)] : [];
  });
  return [...new Set(owners)]; // one line for IPv4 and one for IPv6
}

export const readCommand = (pid: number) =>
  runPowershell(`[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([string](Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine))`).then(decode, () => "");

export const readFolder = (pid: number) => readParameter(pid, "Folder").then((folder) => folder.replace(/(?<!:)\\$/, "") || undefined, () => undefined);

export const readEnvironment = async (pid: number) => (await readParameter(pid, "Environment")).split("\0");

/**
 * Windows has no command for the folder and the environment of another process. They are in the memory of that
 * process, in the RTL_USER_PROCESS_PARAMETERS that its PEB points to. The numbers are the places of the fields on
 * 64-bit Windows. Empty if the process can't be read, for example because it runs as administrator.
 */
const READER = `
using System;
using System.Runtime.InteropServices;
public static class Reader {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, [Out] byte[] buffer, IntPtr size, IntPtr read);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, [Out] IntPtr[] info, int size, IntPtr length);

  static byte[] Read(IntPtr process, long address, int size) {
    byte[] buffer = new byte[size >= 0 && size <= 1 << 20 ? size : 0];
    ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(size), IntPtr.Zero); // if it fails, the zeros stay
    return buffer;
  }
  static long Pointer(IntPtr process, long address) { return BitConverter.ToInt64(Read(process, address, 8), 0); }

  static string Text(int pid, Func<IntPtr, long, byte[]> read) {
    if (IntPtr.Size != 8) return "";
    IntPtr process = OpenProcess(0x1010, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION and PROCESS_VM_READ
    if (process == IntPtr.Zero) return "";
    try {
      IntPtr[] info = new IntPtr[6]; // PROCESS_BASIC_INFORMATION
      if (NtQueryInformationProcess(process, 0, info, 6 * IntPtr.Size, IntPtr.Zero) != 0) return "";
      return Convert.ToBase64String(read(process, Pointer(process, info[1].ToInt64() + 0x20)));
    } finally { CloseHandle(process); }
  }
  public static string Folder(int pid) {
    return Text(pid, (process, at) => Read(process, Pointer(process, at + 0x40), (int)(Pointer(process, at + 0x38) & 0xFFFF)));
  }
  public static string Environment(int pid) {
    return Text(pid, (process, at) => Read(process, Pointer(process, at + 0x80), (int)Pointer(process, at + 0x3F0)));
  }
}`;

const readParameter = async (pid: number, name: "Folder" | "Environment") => decode(await runPowershell(`Add-Type -TypeDefinition '${READER}'\n[Reader]::${name}(${pid})`));

/** Texts come as base64, because PowerShell would print them in the old character set of the console. */
const decode = (base64: string) => Buffer.from(base64, "base64").toString("utf16le");

/** What to run for a script. Any error in it makes PowerShell fail. */
function powershell(script: string) {
  // With the modules of PowerShell 7, which a terminal can have set, this older one doesn't find its own.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
  const setup = "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'";
  return [POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${setup}\n${script}`], { env, timeout: TIMEOUT_MS, windowsHide: true }] as const;
}

const runPowershell = (script: string) => output("PowerShell", ...powershell(script));

async function output(name: string, command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; timeout: number; windowsHide: boolean }): Promise<string> {
  const run = promisify(execFile)(command, args, { ...options, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  run.child.stdin?.end(); // PowerShell waits for it
  try {
    return (await run).stdout;
  } catch (error) {
    throw failure(name, error);
  }
}

function failure(name: string, error: unknown): Error {
  const { killed, code, stderr, message } = error as Error & { killed?: boolean; code?: number | string; stderr?: string };
  const reason = killed || code === "ETIMEDOUT" ? "it took too long" : stderr?.trim().split("\n")[0]!.trim() || message;
  return new Error(`${name} failed: ${reason}`);
}

/**
 * Windows starts only .exe and .com files. For a batch file, such as `npm`, this returns how to run it with cmd.exe.
 * Undefined if the command is not a batch file.
 */
export function batchCommand(command: string, args: string[]): { command: string; args: string[] } | undefined {
  const extensions = [...(/\.[^\\/.]+$/.test(command) ? [""] : []), ".com", ".exe", ".bat", ".cmd"];
  const folders = [".", ...(/[\\/]/.test(command) ? [] : (process.env.PATH ?? "").split(delimiter).map((folder) => folder.replaceAll('"', "")).filter(Boolean))];
  const file = folders.flatMap((folder) => extensions.map((extension) => resolve(folder, command + extension))).find((path) => existsSync(path));
  if (!file || !/\.(bat|cmd)$/i.test(file)) return undefined;
  if (args.some((arg) => /[\r\n]/.test(arg))) throw new Error(`Can't run ${command}: it is a batch file, and these can't get arguments with line breaks.`);
  // With extensions, for the trick below, and without delayed expansion, which would replace !NAME!.
  return { command: process.env.ComSpec ?? `${SYSTEM}\\cmd.exe`, args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${[file, ...args].map(quoteForBatch).join(" ")}"`] };
}

/**
 * cmd.exe reads the arguments twice: for the command line, and when the batch file passes them on. Inside quotes,
 * only % is special, so the quotes must stay in pairs: programs read `""` as a quote. `\\` before a quote is one
 * backslash. `%cd:~,%` is always empty, and keeps cmd.exe from replacing %NAME%. cross-spawn does the same.
 */
const quoteForBatch = (arg: string) => `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1")}"`.replaceAll("%", "%%cd:~,%");
