/** Connects the leases to pi: three tools, a command, a status line, and release at the end of each turn. */

import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { defaultDir, LeaseStore, normalizeName } from "./leases.ts";
import type { Lease } from "./leases.ts";
import { isRunning, startServer, stopServer } from "./process.ts";

interface AcquireParams {
  name: string;
  description: string;
  command?: string;
  port?: number;
  wait_minutes?: number;
}

const shortPath = (path: string) => (path === homedir() || path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

export default function leasePlease(pi: ExtensionAPI): void {
  const store = new LeaseStore(defaultDir(), stopServer);
  /** The leases of this session, by name. */
  const held = new Map<string, Lease>();
  /** Ids of the leases of other sessions that the agent was told about. */
  const seen = new Set<string>();

  const isOurs = (lease: Lease) => held.get(lease.name)?.id === lease.id;

  function describe(lease: Lease): string {
    const minutes = Math.floor((Date.now() - lease.since) / 60_000);
    const holder = isOurs(lease) ? "this session" : `${lease.session ? "session" : "command line"} in ${shortPath(lease.cwd)}`;
    const facts = [holder, `held for ${minutes || "less than 1"} min`];
    if (lease.server?.port) facts.push(`server on port ${lease.server.port}`);
    if (lease.yields) facts.push("yields to agents");
    return `- ${lease.name}: ${lease.description} (${facts.join(", ")})`;
  }

  /** What agents see. A yielding lease is never in their way, so they don't have to know about it. */
  const listForAgent = async () => (await store.list()).filter((lease) => !lease.yields);

  /** The leases of other sessions that the agent doesn't know yet. After this call it does. */
  function takeUnseen(leases: Lease[]): Lease[] {
    const unseen = leases.filter((lease) => !isOurs(lease) && !seen.has(lease.id));
    for (const { id } of unseen) seen.add(id);
    return unseen;
  }

  function showStatus(ctx: ExtensionContext, waitingFor?: string): void {
    if (!ctx.hasUI) return;
    const parts = [];
    if (held.size > 0) parts.push(`leases: ${[...held.keys()].join(", ")}`);
    if (waitingFor) parts.push(`waiting for ${waitingFor}`);
    ctx.ui.setStatus("lease-please", parts.join(" · ") || undefined);
  }

  async function release(lease: Lease, ctx: ExtensionContext): Promise<void> {
    try {
      await stopServer(lease);
    } finally {
      store.release(lease);
      if (isOurs(lease)) held.delete(lease.name);
      showStatus(ctx);
    }
  }

  const releaseAll = (ctx: ExtensionContext) => Promise.all([...held.values()].map((lease) => release(lease, ctx)));

  /** Starts the server of a lease that we hold, unless the same one runs already. */
  async function serve(lease: Lease, command: string, port: number | undefined, cwd: string, signal?: AbortSignal): Promise<void> {
    const old = lease.server;
    if (old && old.command === command && old.port === port && lease.cwd === cwd && (await isRunning(old))) return;
    await stopServer(lease);

    // Two sessions can take different names and start on the same port at the same moment. Each then
    // sees the port open, whoever opened it. A lease stores its server before the port opens, so the
    // second check always finds the other one.
    const checkPort = async () => {
      const other = port === undefined ? undefined : await store.findPortHolder(port, lease);
      if (other) throw new Error(`Port ${port} belongs to another lease, so ${lease.name} was released:\n${describe(other)}\nTo use the port, acquire ${other.name}.`);
    };
    await checkPort();
    await startServer({
      command,
      port,
      cwd,
      logPath: store.logPath(lease),
      signal,
      onSpawn: (server) => {
        Object.assign(lease, { server, cwd });
        store.update(lease);
      },
    });
    await checkPort();
    // The port could belong to a yielding server that started together with ours and is stopped now.
    if (!(await isRunning(lease.server!))) throw new Error(`\`${command}\` could not keep its port, so ${lease.name} was released. Try again.`);
  }

  async function acquire(params: AcquireParams, signal: AbortSignal | undefined, say: (text: string) => void, ctx: ExtensionContext): Promise<string> {
    const name = normalizeName(params.name);
    let lease = held.get(name);
    const command = params.command ?? lease?.server?.command;
    const port = params.port ?? (params.command ? undefined : lease?.server?.port);
    if (port !== undefined && !command) throw new Error("`port` only works with `command`. To lease a port without a server, put it in the name.");

    if (!lease) {
      const leases = await listForAgent();
      if (!leases.some((other) => other.name === name)) {
        const unseen = takeUnseen(leases);
        if (unseen.length > 0) {
          return [
            "Nothing taken yet. Other sessions hold:",
            ...unseen.map(describe),
            "If yours is one of these, acquire it by that name to wait for it.",
            "If it is something else, repeat this call.",
          ].join("\n");
        }
      }
      const description = params.description.replace(/\s+/g, " ").trim();
      try {
        lease = await store.acquire(
          { name, description, session: ctx.sessionManager.getSessionId(), cwd: ctx.cwd },
          {
            timeoutMs: (params.wait_minutes ?? 15) * 60_000,
            signal,
            onWait: (holder) => {
              showStatus(ctx, name);
              say(`Waiting. Another session holds it:\n${describe(holder)}`);
            },
          },
        );
        held.set(name, lease);
      } finally {
        showStatus(ctx);
      }
    }

    if (command) {
      try {
        await serve(lease, command, port, ctx.cwd, signal);
      } catch (error) {
        await release(lease, ctx);
        throw error;
      }
    }

    const lines = [`You hold ${name}.`];
    if (command) lines.push(`\`${command}\` runs in ${shortPath(ctx.cwd)}${port === undefined ? "" : ` on port ${port}`}. Its output is in ${store.logPath(lease)}.`);
    lines.push(`Call lease_release as soon as you are done. When your turn ends, the lease ends too${command ? " and the server stops" : ""}.`);
    const unseen = takeUnseen(await listForAgent());
    if (unseen.length > 0) {
      lines.push("Other sessions also hold these. If one is the same thing as yours, release yours and acquire it by that name:", ...unseen.map(describe));
    }
    return lines.join("\n");
  }

  pi.registerTool({
    name: "lease_acquire",
    label: "Lease acquire",
    description:
      "Take exclusive use of something on this machine that agents can't share, such as a port, a desktop app or the screen. You choose the name. If another session holds that name, this waits until it is free. If others hold leases that you haven't seen, it takes nothing and shows them: check that yours is not one of them, then call again. With `command`, it also runs a server that stops with the lease.",
    promptSnippet: "Take exclusive use of something agents can't share (a port, an app, the screen), waiting if another session has it",
    promptGuidelines: [
      "Call lease_acquire before you use something on this machine that can't be duplicated and that another agent may use too: a fixed port, a desktop app, a browser profile, the screen, a device. Don't lease what you can have for yourself, such as files. If a server can run on any port, pick a free port and don't lease it.",
      "In lease_acquire, name the thing and not your task: `port:3000`, `app:excel`, `browser-profile:work`, `screen`. If the user or the project gives a name for it, use that.",
      "To run a server on a leased port, pass its `command` and `port` to lease_acquire. Don't start or stop it with bash.",
      "Call lease_release as soon as you are done with the thing, and before you hand the work to a subagent: a subagent is another session and would wait for your lease. All leases end when your turn ends, so call lease_acquire again in a later turn.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "The thing, e.g. `port:3000`, `app:excel`, `browser-profile:work`, `screen`" }),
      description: Type.String({ maxLength: 200, description: "What it is and what you use it for. Other agents read this to see if they need the same thing" }),
      command: Type.Optional(Type.String({ minLength: 1, description: "Shell command of a server to run in the current folder while you hold the lease. It must stay in the foreground" })),
      port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_535, description: "TCP port that `command` opens. The call returns when it listens" })),
      wait_minutes: Type.Optional(Type.Number({ minimum: 0, maximum: 60, description: "How long to wait if another session holds it. Default 15" })),
    }),
    // Sequential, and not callable from scripts: calls next to this one must not run before we hold the lease.
    executionMode: "sequential",
    exposure: "model-only",
    async execute(_id, params, signal, onUpdate, ctx) {
      return result(await acquire(params, signal, (text) => onUpdate?.(result(text)), ctx));
    },
  });

  pi.registerTool({
    name: "lease_release",
    label: "Lease release",
    description: "Give back a lease so that other sessions can take it. Stops its server. Without a name, gives back everything this session holds.",
    promptSnippet: "Give back a lease taken with lease_acquire",
    parameters: Type.Object({ name: Type.Optional(Type.String()) }),
    // Sequential, and not callable from scripts: calls that still use the thing must finish first.
    executionMode: "sequential",
    exposure: "model-only",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const name = params.name === undefined ? undefined : normalizeName(params.name);
      const leases = [...held.values()].filter((lease) => name === undefined || lease.name === name);
      if (leases.length === 0) return result(`This session doesn't hold ${name ?? "any lease"}.`);
      await Promise.all(leases.map((lease) => release(lease, ctx)));
      return result(`Released ${leases.map((lease) => lease.name).join(", ")}.`);
    },
  });

  pi.registerTool({
    name: "lease_list",
    label: "Lease list",
    description: "Show what all sessions on this machine hold now.",
    promptSnippet: "Show the leases of all sessions on this machine",
    parameters: Type.Object({}),
    async execute() {
      const leases = await listForAgent();
      takeUnseen(leases);
      return result(leases.map(describe).join("\n") || "No session holds a lease.");
    },
  });

  pi.registerCommand("leases", {
    description: "Show what the sessions on this machine hold",
    handler: async (_args, ctx) => {
      ctx.ui.notify((await store.list()).map(describe).join("\n") || "No session holds a lease.", "info");
    },
  });

  // An idle session must not keep others waiting.
  pi.on("agent_settled", async (_event, ctx) => void (await releaseAll(ctx)));
  pi.on("session_shutdown", async (_event, ctx) => void (await releaseAll(ctx)));
}
