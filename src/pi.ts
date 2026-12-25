/** Connects the leases to pi: four tools, a command, a status line, and release at the end of each turn. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LeaseSession } from "./session.ts";
import { callTool, GUIDELINES, TOOLS } from "./tools.ts";
import type { ToolName } from "./tools.ts";

const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

export default function leasePlease(pi: ExtensionAPI): void {
  let ui: ExtensionContext["ui"] | undefined;
  const useContext = (ctx: ExtensionContext) => void (ui = ctx.hasUI ? ctx.ui : undefined);

  const session = new LeaseSession((held, waitingFor) => {
    const parts = [];
    if (held.length > 0) parts.push(`leases: ${held.join(", ")}`);
    if (waitingFor) parts.push(`waiting for ${waitingFor}`);
    ui?.setStatus("lease-please", parts.join(" · ") || undefined);
  });

  const tool = (name: ToolName, label: string, promptSnippet: string) => ({
    name,
    label,
    description: TOOLS[name].description,
    promptSnippet,
    parameters: TOOLS[name].parameters,
    async execute(_id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: ((update: ReturnType<typeof result>) => void) | undefined, ctx: ExtensionContext) {
      useContext(ctx);
      const context = { session: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, signal, say: (text: string) => onUpdate?.(result(text)) };
      return result(await callTool(session, name, params as Record<string, unknown>, context));
    },
  });

  pi.registerTool({
    ...tool("lease_acquire", "Lease acquire", "Take exclusive use of something agents can't share (a port, an app, the screen), waiting if another session has it"),
    promptGuidelines: GUIDELINES,
    // Sequential, and not callable from scripts: calls next to this one must not run before we hold the lease.
    executionMode: "sequential",
    exposure: "model-only",
  });
  pi.registerTool({
    ...tool("lease_exec", "Lease exec", "Run a server or another long-running command that stops when a lease ends"),
    // Sequential, and not callable from scripts: the lease must be there first, and calls after this one need the server.
    executionMode: "sequential",
    exposure: "model-only",
  });
  pi.registerTool({
    ...tool("lease_release", "Lease release", "Give back a lease taken with lease_acquire"),
    // Sequential, and not callable from scripts: calls that still use the thing must finish first.
    executionMode: "sequential",
    exposure: "model-only",
  });
  pi.registerTool(tool("lease_list", "Lease list", "Show the leases of all sessions on this machine"));

  pi.registerCommand("leases", {
    description: "Show what the sessions on this machine hold",
    handler: async (_args, ctx) => ctx.ui.notify(await session.listAll(), "info"),
  });

  const releaseAll = async (_event: object, ctx: ExtensionContext) => {
    useContext(ctx);
    await session.close();
  };
  // An idle session must not keep others waiting.
  pi.on("agent_settled", releaseAll);
  pi.on("session_shutdown", releaseAll);
}
