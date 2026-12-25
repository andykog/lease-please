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
```

Then it starts the server in its shell, as usual.

Six minutes later, an agent in another project asks for `web-server`:

```text
Nothing taken yet. Other sessions hold:
- port:3000: dev server for the checkout page (session in ~/proj/shop, held for 6 min)
If yours is one of these, acquire it by that name to wait for it.
If it is something else, repeat this call.
```

It sees that it needs the same port, so it acquires `port:3000` and waits. When the first agent is done, the second one gets the lease. If the first agent left its server running, lease-please [stops it](#servers-that-agents-leave-running).

## What agents can do

| Tool | What it does |
|---|---|
| `lease_acquire` | Takes a lease, or waits for it: 15 minutes, unless the agent chooses another limit |
| `lease_release` | Gives back one lease, or all of them |
| `lease_list` | Shows what all sessions hold |

Agents choose the names themselves. If you want fixed names or rules, put them in your `AGENTS.md` or `CLAUDE.md`, for example "use Excel only with a lease on `app:excel`".

To free a lease yourself, press Esc in the session that holds it.

## Servers that agents leave running

An agent can leave its dev server running when its turn ends, on purpose or not. You can still look at it. When another session takes the lease on that port, lease-please stops the server first, and tells the agent which one it was.

It stops a server only if all of this is true:

- The session that started it had the lease on that port.
- The server started during that lease.
- The server has the id of that session in its environment. Agents set it for every command in their shell.

Anything else on the port, such as **a server that you started yourself**, keeps running. The agent is told what it is and to ask you before it stops it. More in [how it works](https://github.com/andykog/lease-please/blob/main/docs/how-it-works.md#servers-that-agents-leave-running).

## Command line

Start your own dev server without blocking your agents:

```
npm install -g lease-please
lease-please --yield --port 3000 npm run dev
```

- `--yield`: when an agent needs the port, your server stops, and the command prints who took the port and exits. Without `--yield`, agents wait until you stop the server.
- `--list`: shows all leases on this machine and who holds them. In Pi, `/leases` does the same.

If an agent already holds the port, the command waits for it. For things other than ports, use `--name`, such as `lease-please --name app:excel ./export.sh`. See `lease-please --help` for the rest.

## Good to know

- Leases work only if everyone asks. Nothing blocks an agent or a person that uses a thing without a lease.
- They work for one user on one machine.

More in [how it works](https://github.com/andykog/lease-please/blob/main/docs/how-it-works.md): names, ports, all limits, notes for each agent, and the format of the lease files.

## License

MIT
