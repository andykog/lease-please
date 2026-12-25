# lease-please

![Two robots in a relay race pass on a baton that says port:3000](https://raw.githubusercontent.com/andykog/lease-please/main/docs/images/banner.jpg)

**Lets your coding agents take turns, politely.**

Several agent sessions on one machine get in each other's way when they need the same thing: port 3000, a desktop app, a signed-in browser profile, the screen. With lease-please, an agent takes a lease before it uses such a thing. Others wait until it is free. The lease ends by itself when the agent stops working.

It works in [Pi](https://pi.dev), [Claude Code](https://code.claude.com), [Codex](https://learn.chatgpt.com/docs) and [OpenCode 2](https://opencode.ai), and they all share the same leases. There is nothing to configure.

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

Then start Codex and trust the hooks of lease-please when it asks, or in `/hooks`. They release the leases when a turn ends. Codex asks again after each update.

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

Six minutes later, an agent in another project asks for `web-server`:

```text
Nothing taken yet. Other sessions hold:
- port:3000: dev server for the checkout page (session in ~/proj/shop, held for 6 min, server on port 3000)
If yours is one of these, acquire it by that name to wait for it.
If it is something else, repeat this call.
```

It sees that it needs the same port, so it acquires `port:3000` and waits. When the first agent is done, its server stops and the second agent gets the port.

## What agents can do

| Tool | What it does |
|---|---|
| `lease_acquire` | Takes a lease, or waits for it: 15 minutes, unless the agent chooses another limit |
| `lease_exec` | Runs a command that stops when the lease ends, such as a dev server |
| `lease_release` | Gives back one lease, or all of them |
| `lease_list` | Shows what all sessions hold |

Agents choose the names themselves. If you want fixed names or rules, put them in your `AGENTS.md` or `CLAUDE.md`, for example "use Excel only with a lease on `app:excel`".

To free a lease yourself, press Esc in the session that holds it.

## Why `lease_exec`

An agent can start a dev server in its own shell, but there the server often keeps running when the turn ends. The next agent then gets the lease on port 3000, but the port is still in use.

`lease_exec` ties the server to the lease:

- **The port is really free for the next agent.** When the lease ends, the server and everything it started stop, also if the agent forgets about them.
- **The agent knows when the server is ready.** The call returns when the server listens on the port of the lease.
- **Your own servers are safe.** It never stops a process that lease-please didn't start.

### Permissions for `lease_exec`

> [!WARNING]
> `lease_exec` runs any shell command, outside the agent's shell tool. If you block the shell tool, block `lease_exec` too.
>
> - **Claude Code and Codex** ask you before an agent uses it, unless your permission mode skips such questions. If you allow it for good, you allow every command. Your rules for the shell tool don't apply to it, and in Codex it runs **outside the sandbox**.
> - **OpenCode** applies your `shell` permission rules, but to the whole command: a rule for `rm *` doesn't match `cd build && rm -r .`.
> - **Pi** doesn't ask. An extension that checks or blocks only the `bash` tool doesn't see these commands, so make it check `lease_exec` too.

The other tools work without it: [how to turn it off](https://github.com/andykog/lease-please/blob/main/docs/how-it-works.md#turn-off-lease_exec).

## Command line

You can take leases too: for your own dev server, in a script, or for other coding agents.

```
npm install -g lease-please

lease-please --list                          # show all leases
lease-please --port 3000 npm run dev         # hold port 3000 while the command runs
lease-please --name app:excel ./export.sh    # hold anything else
```

It waits until the lease is free, runs the command, and gives the lease back when the command ends. `--port 3000` also names the lease `port:3000`. Put options before the command: everything after its first word belongs to the command. See `lease-please --help` for all options. In Pi, `/leases` shows all leases too.

**Let agents take over your dev server.** With `--yield`, an agent that needs the name or the port stops your command and takes its place:

```
lease-please --yield --port 3000 npm run dev
```

Agents don't see such a lease, and they can't take one themselves. You see it with `--list`. When your server is stopped, it says who took the port. It isn't started again.

## Good to know

- Leases work only if everyone asks. Nothing blocks an agent or a person that uses a thing without a lease.
- They work for one user on one machine.

More in [how it works](https://github.com/andykog/lease-please/blob/main/docs/how-it-works.md): names, ports, all limits, notes for each agent, and the format of the lease files.

## License

MIT
