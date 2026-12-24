# lease-please

**Lets your coding agents take turns.**

Several [Pi](https://pi.dev) sessions on one machine get in each other's way when they need the same thing: port 3000, a desktop app, a signed-in browser profile, the screen. lease-please gives them leases. An agent takes a lease before it uses such a thing, others wait until it is free, and the lease ends by itself when the agent stops working.

There is nothing to configure. Agents name the things themselves and see what others hold.

## Install

```
pi install npm:lease-please
```

macOS and Linux.

## Example

An agent in `~/proj/shop` needs its dev server:

```ts
lease_acquire({
  name: "port:3000",
  description: "dev server for the checkout page",
  command: "npm run dev", // optional, stops with the lease
  port: 3000,             // optional, ready when it listens
})
```

Nobody holds anything, so it gets the lease at once, with the server running. Six minutes later, an agent in another project asks for `web-server`:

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
| `lease_acquire` | Takes a lease. Waits if another session holds that name: 15 minutes, or `wait_minutes` (0 to 60). |
| `lease_release` | Gives back one lease, or all of them without a `name`. |
| `lease_list` | Shows what all sessions hold. |

For you: the status line shows what the session holds or waits for, and `/leases` lists the leases of all sessions.

**When a lease ends.** When the agent releases it, when its turn ends (also when you press Esc), or when the session closes. If a session crashes, the next one that looks at the leases cleans up after it. To free a lease yourself, press Esc in the session that holds it.

**Names.** Any name works. The agents are told to name the thing and not their task: `port:3000`, `app:excel`, `browser-profile:work`, `screen`. If you want fixed names, or a rule such as "use Excel only with a lease on `app:excel`", put it in your `AGENTS.md`.

**Servers.** `command` runs in the session's folder and must stay in the foreground. When the lease ends, the command and everything it started get SIGTERM, and SIGKILL after 5 seconds. The agent gets the path of the log file. If something else already uses the port, the call fails and says which process it is. lease-please never stops a process that it didn't start.

> [!WARNING]
> The `command` of `lease_acquire` is a shell command. An extension that checks or blocks only the `bash` tool doesn't see it. If you use one, make it check `lease_acquire` too.

## Command line

You can take leases outside Pi too: for your own dev server, in a script, or for other coding agents that can run a shell command.

```
lease-please --port 3000 npm run dev
lease-please --name app:excel ./export.sh
```

It waits until the lease is free, runs the command, and gives the lease back when the command ends. Options come before the command: everything from the first other word on belongs to the command. `--port 3000` also names the lease `port:3000`. See `lease-please --help` for the rest.

**Let agents take over your dev server.** With `--yield`, an agent that needs the name or the port stops your command and takes its place:

```
lease-please --yield --port 3000 npm run dev
```

Agents don't see such a lease, so it can't confuse them, and they can't take one themselves. You see it in `/leases`, and when your server is stopped it says who took the port. It isn't started again.

`pi install` doesn't put the command on your `PATH`. Install it with `npm install -g lease-please`, or use the copy that Pi has: `~/.pi/agent/npm/node_modules/.bin/lease-please`.

## Limits

- Leases work only if everyone asks. Nothing blocks an agent or a person that uses a thing without a lease.
- One user on one machine. Don't put the lease folder on a disk that several machines share.
- One holder per name. When several sessions wait, any of them can be next.
- Two agents that hold one thing each and wait for the other's both wait until the time limit.
- A server that moves itself to the background (a daemon) is not stopped.

## Lease files

Other programs can read the leases, for example to show them or to check a port before they use it. Each live lease is one JSON file in `~/.cache/lease-please` (or `LEASE_PLEASE_DIR`), named after the lease: `port%3A3000.json`, encoded with `encodeURIComponent`.

```json
{
  "id": "c9621364-9ed9-4bf1-9435-d6f8a6851f4e",
  "name": "port:3000",
  "description": "dev server for the checkout page",
  "session": "01a2a890-405b-763f-a063-afd1c0f2f6ed",
  "cwd": "/Users/me/proj/shop",
  "since": 1798146243754,
  "pid": 4242,
  "processStart": "Thu Dec 24 21:04:03 2026",
  "server": {
    "command": "npm run dev",
    "port": 3000,
    "pid": 4310,
    "processStart": "Thu Dec 24 21:04:05 2026"
  }
}
```

- `id` is unique for each lease. Sessions can share a process, so `pid` alone doesn't identify the holder.
- `session` is missing if the lease was taken on the command line.
- `since` is in milliseconds since 1970.
- `"yields": true` is there if the lease was taken with `--yield`.
- `processStart` tells the process from a later one with the same `pid`. On macOS it is the start time in UTC from `ps -o lstart=`. On Linux it is the boot id and the start time from `/proc/<pid>/stat`.
- `server` is there only if the lease has a command.

A lease is dead when no process has that `pid` and `processStart`. Don't delete the file of a dead lease: two programs that do this at the same time can delete each other's new lease. The next session that looks at the leases removes it safely.

Next to them are the server logs (`<id>.log`) and files that exist only for a moment (`.tmp`, `.claim`).

## Development

```
npm install
npm run check   # types and tests
pi -e .         # try it in one session
src/cli.ts      # the command, without a build
```

[src/leases.ts](src/leases.ts) has the locks, [src/process.ts](src/process.ts) the servers and [src/cli.ts](src/cli.ts) the command. Only [src/index.ts](src/index.ts) depends on Pi. The published command is built to `dist`, because Node doesn't run TypeScript in `node_modules`.

## License

MIT
