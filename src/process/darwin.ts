/** What macOS tells about processes through `ps` and `lsof`. */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import type { ProcessRow } from "./index.ts";

/** With its folder, because that is not always on the PATH. */
const LSOF = "/usr/sbin/lsof";

const TIMEOUT_MS = 5_000;

const environment = () => ({ ...process.env, LC_ALL: "C", TZ: "UTC" });

export function processStart(pid: number): string | undefined {
  try {
    const line = execFileSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", env: environment(), timeout: TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
    const [state = "Z", ...start] = line.trim().split(/\s+/);
    return state.startsWith("Z") ? undefined : start.join(" ");
  } catch (error) {
    if ((error as { status?: number | null }).status === 1) return undefined; // no such process
    throw error;
  }
}

export async function listProcesses(): Promise<ProcessRow[]> {
  return (await output("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="])).trim().split("\n").flatMap((line) => {
    const [pid, parent, group, state, ...start] = line.trim().split(/\s+/);
    if (state?.startsWith("Z")) return [];
    const processStart = start.join(" ");
    return [{ pid: Number(pid), parent: Number(parent), group: Number(group), started: Date.parse(`${processStart} UTC`), processStart }];
  });
}

export async function portOwners(port: number): Promise<number[]> {
  return fieldsOf("p", await output(LSOF, ["-wnP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"])).map(Number);
}

export const readCommand = (pid: number) => output("ps", ["-o", "command=", "-p", String(pid)]);

export async function readFolder(pid: number): Promise<string | undefined> {
  return fieldsOf("n", await output(LSOF, ["-wa", "-p", String(pid), "-d", "cwd", "-Fn"]))[0];
}

/** Comes after the arguments of the command. macOS hides it for its own programs. */
export async function readEnvironment(pid: number): Promise<string[]> {
  const line = await output("ps", ["eww", "-o", "command=", "-p", String(pid)]);
  if (!line || line.includes("=")) return line.split(/\s+/);

  // When a server sets process.title (e.g. next dev), ps stops at the padding left by the old arguments.
  // Ask for the same data as ps, but skip the padding. Never infer the session from the parent.
  return (await output("/usr/bin/perl", ["-e", ENVIRONMENT, String(pid)])).split("\0");
}

// Darwin sysctl (202), { CTL_KERN, KERN_PROCARGS2, pid }: argc, executable path, padding, arguments, environment.
const ENVIRONMENT = String.raw`
my $mib = pack("i*", 1, 49, $ARGV[0]);
my $size = pack("Q", 0);
syscall(202, $mib, 3, 0, $size, 0, 0) == 0 or exit;
my $data = "\0" x unpack("Q", $size);
syscall(202, $mib, 3, $data, $size, 0, 0) == 0 or exit;

my $argc = unpack("i", $data);
$data =~ s/^.{4}[^\0]*\0+//s or exit;
my $env = (split /\0/, $data, $argc + 1)[$argc] // exit;
$env =~ s/^\0+//;
$env =~ s/\0\0.*//s;
print $env;
`;

/** `lsof -F` prints one field per line, after a letter that names it. */
const fieldsOf = (letter: string, text: string) =>
  text.split("\n").filter((line) => line.startsWith(letter)).map((line) => line.slice(1));

/** The output of `ps` or `lsof`. Throws if the command is missing or fails. */
async function output(command: string, args: string[]): Promise<string> {
  try {
    return (await promisify(execFile)(command, args, { timeout: TIMEOUT_MS, env: environment() })).stdout;
  } catch (error) {
    const { code, killed, stdout = "", stderr = "", message } = error as Error & { code?: number | string; killed?: boolean; stdout?: string; stderr?: string };
    if (code === 1 && !stderr.trim()) return stdout; // they found nothing
    throw new Error(`${command} failed: ${killed ? "it took too long" : stderr.trim() || message}`);
  }
}
