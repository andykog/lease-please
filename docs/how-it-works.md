# How it works

The details behind the [readme](../README.md).

- [Leases](#leases)
- [Commands on a lease](#commands-on-a-lease)
- [Turn off lease_exec](#turn-off-lease_exec)
- [Limits](#limits)
- [Notes for each agent](#notes-for-each-agent)
- [Lease files](#lease-files)

## Leases

**When a lease ends.** When the agent releases it, when its turn ends (also when you press Esc), or when the session closes. If a session crashes, the next one that looks at the leases cleans up after it. Some agents don't always say when a turn is over: see [Notes for each agent](#notes-for-each-agent).

**Waiting.** `lease_acquire` waits 15 minutes, or `wait_minutes` (0 to 60). When several sessions wait, any of them can be next.

**Names.** Any name works. The agents are told to name the thing and not their task: `port:3000`, `screen`, `app:excel` (the product without the vendor), `browser-profile:work` (the name of the profile's folder). A name from you or the project comes first.

Two agents can still choose different names for the same thing. So before an agent gets a lease, it sees the leases of others that it hasn't seen in this turn, and checks if its own is one of them.

**Ports.** Only one lease can cover a port. The name `port:3000` says which one it is. For any other name, the agent passes it: `lease_acquire({ name: "web-server", port: 3000, … })`. If something without a lease already uses the port, the agent gets the lease and is told which process that is.

**Subagents** are sessions of their own. They don't share the leases of the agent that started them, and theirs end when they stop.

## Commands on a lease

`lease_exec` needs a lease that the session holds. The command runs in the session's folder and must stay in the foreground. If the lease has a port, the call returns when the command listens on it. The agent gets the path of the log file.

When the lease ends, the command and everything it started get SIGTERM, and SIGKILL after 5 seconds. If the command can't start, for example because the port is in use, the agent keeps the lease and can try again. lease-please never stops a process that it didn't start.

The readme says [why agents should use it](../README.md#why-lease_exec) and [what each agent checks before it runs a command](../README.md#permissions-for-lease_exec).

## Turn off lease_exec

The other tools work without it.

- **Claude Code**: add `"mcp__plugin_lease-please_leases__lease_exec"` to `permissions.deny` in your `settings.json`.
- **Codex**: add this to your `config.toml`:

  ```toml
  [plugins."lease-please@andykog".mcp_servers.leases]
  disabled_tools = ["lease_exec"]
  ```
- **OpenCode**: add `{ "action": "lease_exec", "resource": "*", "effect": "deny" }` to `permissions` in your config.
- **Pi**: start it with `pi --exclude-tools lease_exec`.

Agents then start servers in their own shell. They are told to stop them before they release the lease, but nothing makes sure of that.

## Limits

- Leases work only if everyone asks. Nothing blocks an agent or a person that uses a thing without a lease.
- One user on one machine. Don't put the lease folder on a disk that several machines share.
- One holder per name.
- Two agents that hold one thing each and wait for the other's both wait until the time limit.
- A command that moves itself to the background (a daemon) is not stopped.

## Notes for each agent

**Pi**

- The status line shows what the session holds or waits for.

**Claude Code**

- It runs no hook when a subagent is stopped. The subagent's leases then stay until the main agent ends its next turn. If agent teams are at work, they stay until the session closes.
- It moves a wait of more than 2 minutes to the background. The agent can go on, and gets the lease in a later turn.

**Codex**

- Until you trust the hooks, agents are told to release their leases themselves, and `lease_exec` doesn't work. To trust them, open `/hooks` and press `t`.
- It runs no hook when a turn fails, for example because of an API error, or when a subagent is interrupted. The lease then stays until the next turn ends or the session closes.
- It gives plugins only a few environment variables, such as `PATH` and `HOME`. A command of `lease_exec` that needs others must set them itself.
- Without a terminal (`codex exec`), it refuses tools that need approval, such as `lease_exec`. To allow it there, add this to your `config.toml`:

  ```toml
  [plugins."lease-please@andykog".mcp_servers.leases.tools.lease_exec]
  approval_mode = "approve"
  ```

## Lease files

Other programs can read the leases, for example to show them or to check a port before they use it. Each live lease is one JSON file in `~/.local/state/lease-please`, named after the lease: `port%3A3000.json`, encoded with `encodeURIComponent`.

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
  "processStart": "Thu Dec 24 21:04:03 2026",
  "server": {
    "command": "npm run dev",
    "pid": 4310,
    "processStart": "Thu Dec 24 21:04:05 2026"
  }
}
```

- `id` is unique for each lease. Sessions can share a process, so `pid` alone doesn't identify the holder.
- `session` is the id that the agent gives its session. For a subagent of Claude Code it is `<session>/<agent>`. It is missing if the lease was taken on the command line.
- `cwd` is not a path but `an unknown folder` if Codex doesn't run the hooks.
- `port` is missing if the lease isn't for a port.
- `since` is in milliseconds since 1970.
- `"yields": true` is there if the lease was taken with `--yield`.
- `processStart` tells the process from a later one with the same `pid`. On macOS it is the start time in UTC from `ps -o lstart=`. On Linux it is the boot id and the start time from `/proc/<pid>/stat`.
- `server` is there only if a command runs on the lease.

A lease is dead when no process has that `pid` and `processStart`. Don't delete the file of a dead lease: two programs that do this at the same time can delete each other's new lease. The next session that looks at the leases removes it safely.

Next to them are the server logs (`<id>.log`) and files that exist only for a moment (`.tmp`, `.claim`).
