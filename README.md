# lease-please

![Two robots in a relay race pass on a baton that says port:3000](https://raw.githubusercontent.com/andykog/lease-please/main/docs/images/banner.jpg)

**Lets your coding agents take turns.**

Several agent sessions on one machine get in each other's way when they need the same thing: port 3000, a desktop app, a signed-in browser profile, the screen. lease-please gives them leases. An agent takes a lease before it uses such a thing, others wait until it is free, and the lease ends by itself when the agent stops working.

It works in [Pi](https://pi.dev), [Claude Code](https://code.claude.com), [Codex](https://learn.chatgpt.com/docs) and [OpenCode 2](https://opencode.ai), and they all share the same leases. There is nothing to configure. Agents name the things themselves and see what others hold.

## Install

macOS and Linux. Claude Code and Codex also need Node.js 22.19 or later on the `PATH`.

**Pi**

```
pi install npm:lease-please
```

**Claude Code** (2.1.335 or later)

```
claude plugin marketplace add andykog/lease-please
claude plugin install lease-please@andykog
```

**Codex**

```
codex plugin marketplace add andykog/lease-please
codex plugin add lease-please@andykog
```

Then start Codex and trust the hooks of lease-please: it asks for that, or open `/hooks` and press `t`. The hooks release the leases when a turn ends. Until you trust them, agents are told to release their leases themselves, and `lease_exec` doesn't work. Codex asks again after each update of the plugin.

**OpenCode 2**

```
opencode plugin add lease-please
```

## Example

An agent in `~/proj/shop` needs its dev server:

```ts
lease_acquire({
  name: "port:3000",
  description: "dev server for the checkout page",
})
lease_exec({ lease: "port:3000", command: "npm run dev" })
```

Nobody holds anything, so it gets the lease at once. The second call returns when the server listens on port 3000. Six minutes later, an agent in another project asks for `web-server`:

```text
Nothing taken yet. Other sessions hold:
- port:3000: dev server for the checkout page (session in ~/proj/shop, held for 6 min, server on port 3000)
If yours is one of these, acquire it by that name to wait for it.
If it is something else, repeat this call.
```

It sees that it needs the same port, so it acquires `port:3000` and waits. When the first agent releases the lease or ends its turn, the first server stops and the second agent gets the port.

## Tools

| Tool | What it does |
|---|---|
| `lease_acquire` | Takes a lease. Waits if another session holds that name: 15 minutes, or `wait_minutes` (0 to 60). Never runs anything. |
| `lease_exec` | Runs a command that stops when the lease ends, such as a dev server, an emulator or a tunnel. |
| `lease_release` | Gives back one lease, or all of them without a `name`. |
| `lease_list` | Shows what all sessions hold. |

For you: `lease-please --list` shows the leases of all sessions (see [Command line](#command-line)). In Pi, `/leases` does the same, and the status line shows what the session holds or waits for.

**When a lease ends.** When the agent releases it, when its turn ends (also when you press Esc), or when the session closes. If a session crashes, the next one that looks at the leases cleans up after it. To free a lease yourself, press Esc in the session that holds it. [Limits](#limits) has the exceptions.

**Subagents** are sessions of their own. They don't share the leases of the agent that started them, and theirs end when they stop.

**Names.** Any name works. The agents are told to name the thing and not their task: `port:3000`, `app:excel`, `browser-profile:work`, `screen`. If you want fixed names, or a rule such as "use Excel only with a lease on `app:excel`", put it in your `AGENTS.md` or `CLAUDE.md`.

**Ports.** Only one lease can cover a port. The name `port:3000` says which one it is. For any other name, the agent passes it: `lease_acquire({ name: "web-server", port: 3000, … })`. If something without a lease already uses the port, the agent gets the lease and is told which process that is.

**Commands.** `lease_exec` needs a lease that the session holds. The command runs in the session's folder and must stay in the foreground. If the lease has a port, the call returns when the command listens on it. The agent gets the path of the log file. When the lease ends, the command and everything it started get SIGTERM, and SIGKILL after 5 seconds. If the command can't start, for example because the port is in use, the agent keeps the lease and can try again. lease-please never stops a process that it didn't start.

Why not the agent's own shell? There, a server keeps running when the turn ends, and the next agent gets the lease but not the port.

> [!WARNING]
> `lease_exec` runs any shell command, outside the agent's shell tool.
>
> - **Claude Code and Codex** ask you before an agent uses it, unless your permission mode skips such questions. If you allow it for good, you allow every command. Your rules for the shell tool don't apply to it, and in Codex it runs **outside the sandbox**.
> - **OpenCode** applies your `shell` permission rules, but to the whole command: a rule for `rm *` doesn't match `cd build && rm -r .`.
> - **Pi** doesn't ask. An extension that checks or blocks only the `bash` tool doesn't see these commands, so make it check `lease_exec` too.
>
> If you block the shell tool, block `lease_exec` too. See [Without lease_exec](#without-lease_exec).

## Without lease_exec

The other tools work without `lease_exec`. If you don't want agents to run commands with it, turn it off:

- **Claude Code**: add `"mcp__plugin_lease-please_leases__lease_exec"` to `permissions.deny` in your `settings.json`.
- **Codex**: add this to your `config.toml`:

  ```toml
  [plugins."lease-please@andykog".mcp_servers.leases]
  disabled_tools = ["lease_exec"]
  ```
- **OpenCode**: add `{ "action": "lease_exec", "resource": "*", "effect": "deny" }` to `permissions` in your config.
- **Pi**: start it with `pi --exclude-tools lease_exec`.

Agents then start servers in their own shell. They are told to stop them before they release the lease, but nothing makes sure of that.

## Command line

You can take leases outside these agents too: for your own dev server, in a script, or for other coding agents that can run a shell command. Install the command with `npm install -g lease-please`.

```
lease-please --port 3000 npm run dev
lease-please --name app:excel ./export.sh
lease-please --list
```

`--list` shows all leases. With a command, it waits until the lease is free, runs the command, and gives the lease back when the command ends. Options come before the command: everything from the first other word on belongs to the command. `--port 3000` also names the lease `port:3000`. See `lease-please --help` for the rest.

**Let agents take over your dev server.** With `--yield`, an agent that needs the name or the port stops your command and takes its place:

```
lease-please --yield --port 3000 npm run dev
```

Agents don't see such a lease, so it can't confuse them, and they can't take one themselves. You see it with `--list`, and when your server is stopped it says who took the port. It isn't started again.

## Limits

- Leases work only if everyone asks. Nothing blocks an agent or a person that uses a thing without a lease.
- One user on one machine. Don't put the lease folder on a disk that several machines share.
- One holder per name. When several sessions wait, any of them can be next.
- Two agents that hold one thing each and wait for the other's both wait until the time limit.
- A command that moves itself to the background (a daemon) is not stopped.

Some agents don't say when a turn is over:

- **Codex** runs no hook when a turn fails, for example because of an API error, or when a subagent is interrupted. The lease then stays until the next turn ends or the session closes.
- **Claude Code** runs no hook when a subagent is stopped. Its leases then stay until the main agent ends its next turn. If agent teams are at work, they stay until the session closes.

Also good to know:

- **Codex** gives plugins only a few environment variables, such as `PATH` and `HOME`. A command of `lease_exec` that needs others must set them itself.
- **Codex** without a terminal (`codex exec`) refuses tools that need approval, such as `lease_exec`. To allow it there, set `approval_mode = "approve"` in `[plugins."lease-please@andykog".mcp_servers.leases.tools.lease_exec]` in your `config.toml`.
- **Claude Code** moves a wait of more than 2 minutes to the background. The agent can go on, and gets the lease in a later turn.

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

## Development

```
npm install
npm run check             # types and tests
src/cli.ts                # the command, without a build
pi -e .                   # try it in one session
npm run build && claude --plugin-dir .
```

For OpenCode, add the path of this folder to `plugins` in its config. Codex needs a marketplace file that points to a local copy.

| File | What it does |
|---|---|
| [src/leases.ts](src/leases.ts), [src/process.ts](src/process.ts) | The locks and the servers |
| [src/session.ts](src/session.ts), [src/tools.ts](src/tools.ts) | What an agent session holds, and the tools with their texts |
| [src/pi.ts](src/pi.ts) | Pi extension |
| [src/opencode.ts](src/opencode.ts) | OpenCode plugin |
| [src/server.ts](src/server.ts), [src/mcp.ts](src/mcp.ts) | MCP server for Claude Code and Codex. The hooks in [.claude-plugin/plugin.json](.claude-plugin/plugin.json) and [.codex-plugin/plugin.json](.codex-plugin/plugin.json) call it when a turn ends |
| [src/cli.ts](src/cli.ts) | The command |

The command and the MCP server are built to `dist`, because Node doesn't run TypeScript in `node_modules`. They have no dependencies, because Claude Code and Codex don't install any.

## License

MIT
