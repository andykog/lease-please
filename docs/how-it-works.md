# How it works

The details behind the [readme](../README.md).

- [Leases](#leases)
- [Servers that agents leave running](#servers-that-agents-leave-running)
- [Limits](#limits)
- [Notes for each agent](#notes-for-each-agent)
- [Lease files](#lease-files)

## Leases

**When a lease ends.** When the agent releases it, when its turn ends (also when you press Esc), or when the session closes. If a session crashes, the next one that looks at the leases cleans up after it. Some agents don't always say when a turn is over: see [Notes for each agent](#notes-for-each-agent).

**Waiting.** `lease_acquire` waits 15 minutes, or `wait_minutes` (0 to 60). After that, the agent is told to call it again if it still needs the lease, and to tell you if this keeps happening. When several sessions wait, any of them can be next.

**Names.** Any name works. The agents are told to name the thing and not their task: `port:3000`, `screen`, `app:excel` (the product without the vendor), `browser-profile:work` (the name of the profile's folder). A name from you or the project comes first.

Two agents can still choose different names for the same thing. So before an agent gets a lease, it sees the leases of others that it hasn't seen in this turn, and checks if its own is one of them.

**Ports.** Only one lease can cover a port. The name `port:3000` says which one it is. For any other name, the agent passes it: `lease_acquire({ name: "web-server", port: 3000, … })`. If something without a lease already uses the port, the agent gets the lease and is told which process that is. The exception is a [server that another agent left](#servers-that-agents-leave-running).

**Subagents** are sessions of their own. They don't share the leases of the agent that started them, and theirs end when they stop.

## Servers that agents leave running

When a session's lease on a port ends, lease-please looks at what listens on that port. It remembers the server if it started during the lease and has the id of the session in its environment: `PI_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID` or `OPENCODE_SESSION_ID`. The server keeps running.

What happens next depends on who takes a lease on the port:

- **Another session, or you with the [command line](../README.md#your-own-dev-server)**: the server gets SIGTERM, and SIGKILL after 5 seconds. Windows has no such signals, so there it is ended at once.
- **The same session**: the server stays, and the agent is told to use it or stop it.

The server's process group is stopped with it, so a watcher can't start it again. This also happens while the watcher restarts the server and nothing listens on the port. If something in that group is older than the lease, it could be the agent or a terminal. Then only the server itself is stopped.

Windows has no process groups. There, lease-please goes up from the server through the processes that started it, as long as they are newer than the lease and have the id of the session, and stops the last one with everything under it. The agent itself doesn't have the id, only the commands in its shell do.

One command can start servers on several ports. If another of these ports has a lease, its server keeps running, with what it needs. If that is the same process, neither is stopped, and the agent is told why. A watcher that such a server needs also stays, and the agent is told that it can start a server on the port again.

Some servers of agents are not recognized. They are treated like yours: the agent is told what uses the port, and to ask you.

- A server that started before the lease, or that didn't listen yet when the lease ended.
- A server in a container.
- A server that is part of macOS, such as `/usr/sbin/httpd`: macOS hides its environment.
- On Windows, a server that runs as administrator, or any server if a policy keeps PowerShell from compiling code: its environment can't be read.

One of yours can be mistaken for an agent's only if you start it in a terminal that an agent opened, on the same port, while that agent has the lease.

## Limits

- Leases work only if everyone asks. Nothing blocks an agent or a person that uses a thing without a lease.
- One user on one machine. Don't put the lease folder on a disk that several machines share.
- One holder per name.
- Two agents that hold one thing each and wait for the other's both wait until the time limit.
- A command from the command line that moves itself to the background (a daemon) is not stopped.
- On Windows, if `lease-please` itself is killed, for example in the Task Manager, what its command started can keep running. The next session is told that something uses the port.
- Windows and WSL don't share leases, although they can share ports.

## Notes for each agent

**Pi**

- The status line shows what the session holds or waits for.

**Claude Code**

- It runs no hook when a subagent is stopped. The subagent's leases then stay until the main agent ends its next turn. If agent teams are at work, they stay until the session closes.
- It moves a wait of more than 2 minutes to the background. The agent can go on, and gets the lease in a later turn.

**Codex**

- Until you trust the hooks, agents are told to release their leases themselves. To trust them, open `/hooks` and press `t`.
- It runs no hook when a turn fails, for example because of an API error, or when a subagent is interrupted. The lease then stays until the next turn ends or the session closes.

## Lease files

Other programs can read the leases, for example to show them or to check a port before they use it. Each live lease is one JSON file in `~/.local/state/lease-please` (on Windows too, in your user folder), named after the lease: `port%3A3000.json`, encoded with `encodeURIComponent`.

```json
{
  "id": "c9621364-9ed9-4bf1-9435-d6f8a6851f4e",
  "name": "port:3000",
  "description": "dev server for the checkout page",
  "session": "01a2a890-405b-763f-a063-afd1c0f2f6ed",
  "cwd": "/Users/me/proj/shop",
  "port": 3000,
  "since": 1798146243754,
  "pid": 4242,
  "processStart": "Thu Dec 24 21:04:03 2026"
}
```

- `id` is unique for each lease. Sessions can share a process, so `pid` alone doesn't identify the holder.
- `session` is the id that the agent gives its session. For a subagent of Claude Code it is `<session>/<agent>`. It is missing if the lease was taken on the command line.
- `cwd` is not a path but `an unknown folder` if Codex doesn't run the hooks.
- `port` is missing if the lease isn't for a port.
- `since` is in milliseconds since 1970.
- `"yields": true` is there if the lease was taken with `--yield`.
- `processStart` tells the process from a later one with the same `pid`. On macOS it is the start time in UTC from `ps -o lstart=`. On Linux it is the boot id and the start time from `/proc/<pid>/stat`. On Windows it is the start time as a [file time](https://learn.microsoft.com/en-us/windows/win32/sysinfo/file-times), which PowerShell shows with `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()`.
- `server` is there only if the lease was taken on the command line. It has the `command`, its `pid` and its `processStart`.

A lease is dead when no process has that `pid` and `processStart`. Don't delete the file of a dead lease: two programs that do this at the same time can delete each other's new lease. The next session that looks at the leases removes it safely.

Next to them are the servers that agents left running (`port-3000.leftover`) and files that exist only for a moment (`.tmp`, `.claim`).
