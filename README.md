# lease-please

![Two robots in a relay race pass on a baton that says port:3000](https://raw.githubusercontent.com/andykog/lease-please/main/docs/images/banner.jpg)

**Lets your coding agents take turns, politely.**

Several agent sessions on one machine get in each other's way when they need the same thing: port 3000, a desktop app, a signed-in browser profile, the screen. With lease-please, an agent takes a lease before it uses such a thing. Others wait until it is free. The lease ends by itself when the agent stops working.

It is an agreement, not a lock: nothing blocks an agent or a person that uses a thing without a lease.

It works in [Pi](https://pi.dev), [Claude Code](https://code.claude.com), [Codex](https://learn.chatgpt.com/docs) and [OpenCode 2](https://opencode.ai), and they all share the same leases. There is nothing to configure.


https://github.com/user-attachments/assets/f1491372-03e8-44de-867c-1d540f7e58d8


## Install

**Pi**

```
pi install npm:lease-please
```

**Claude Code**

```
claude plugin marketplace add andykog/lease-please
claude plugin install lease-please@andykog
```

**Codex**

```
codex plugin marketplace add andykog/lease-please
codex plugin add lease-please@andykog
```

Recommended: trust the hooks of lease-please when Codex asks, or in `/hooks`. They release the leases when a turn ends, so you don't rely on agents to do it.

**OpenCode 2**

```
opencode plugin add lease-please
```

## Example

An agent in `~/proj/shop` needs its dev server, so it takes a lease on the port:

```ts
lease_acquire({
  name: "port:3000",
  description: "dev server for the checkout page",
})
```

Then it starts the server in its shell, as usual.

Six minutes later, an agent in another project needs port 3000 too. It asks for the same lease, and waits:

```text
Waiting. Another session holds it:
- port:3000: dev server for the checkout page (session in ~/proj/shop, held for 6 min)
```

When the first agent is done, the second one gets the port.

## Your own dev server

When an agent needs the port of your own dev server, the server can make room by itself. Start it like this:

```
npm install -g lease-please
lease-please --yield --port 3000 npm run dev
```

When an agent takes the port, your server stops, and the command prints who took it. Without `--yield`, agents wait until you stop the server. If an agent already holds the port, the command waits for it.

`lease-please --list` shows all leases on this machine and who holds them. In Pi, `/leases` does the same.

The command also works for things other than ports, such as `lease-please --name app:excel ./export.sh`. See `lease-please --help` for the rest.

## What agents can do

| Tool | What it does |
|---|---|
| `lease_acquire` | Takes a lease, or waits for it: 15 minutes, unless the agent chooses another limit |
| `lease_release` | Gives back one lease, or all of them |
| `lease_list` | Shows what all sessions hold |

Agents choose the names themselves. If you want fixed names or rules, put them in your `AGENTS.md` or `CLAUDE.md`, for example "use Excel only with a lease on `app:excel`".

To free a lease yourself, press Esc in the session that holds it.

## Servers that agents leave running

If an agent leaves its dev server running when its turn ends, you can still look at it. lease-please stops it when another session takes the lease on that port.

**A server that you started yourself** keeps running, unless you used `--yield`. If it runs without a lease, an agent that needs its port is told to ask you first. See [how it tells them apart](https://github.com/andykog/lease-please/blob/main/docs/how-it-works.md#servers-that-agents-leave-running).

## Good to know

It works on macOS, Linux and Windows. Leases work for one user on one machine.

More in [how it works](https://github.com/andykog/lease-please/blob/main/docs/how-it-works.md): names, ports, all limits, notes for each agent, and the format of the lease files.

## License

MIT
