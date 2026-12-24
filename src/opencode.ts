/** Connects the leases to OpenCode 2: a plugin with the tools, which releases leases when a session stops working. */

import type { Plugin } from "@opencode/plugin"; // only types: the package has no dependencies
import { LeaseSession } from "./session.ts";
import { callTool, GUIDELINES, TOOLS } from "./tools.ts";
import type { ToolName } from "./tools.ts";

export default {
  id: "lease-please",
  async setup(ctx) {
    /** One OpenCode server runs many sessions. Subagents are sessions too. */
    const sessions = new Map<string, LeaseSession>();
    const unload = new AbortController();

    // Each run of a session ends with one of these, whatever ended it.
    const ends = ctx.event.subscribe({
      types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
      signal: unload.signal,
    });
    const report = (error: Error) => {
      if (!unload.signal.aborted) console.error(`lease-please: ${error.message}`);
    };
    void (async () => {
      for await (const { data } of ends) void sessions.get(data.sessionID)?.endTurn().catch(report);
    })().catch(report);

    await ctx.tool.transform((editor) => {
      for (const name of Object.keys(TOOLS) as ToolName[]) {
        const { description, parameters } = TOOLS[name];
        editor.add({
          name,
          description: name === "lease_acquire" ? [description, ...GUIDELINES].join("\n") : description,
          input: parameters,
          // Not callable from scripts: calls next to these could run before we hold the lease or after we released it.
          options: { codemode: name === "lease_list" },
          async execute(input, context) {
            const { sessionID, agent, messageID, id, signal, progress } = context;
            const args = input as Record<string, unknown>;
            if (name === "lease_acquire" && typeof args.command === "string") {
              // The same rules as for the shell tool, although they see the command only as a whole.
              const source = { type: "tool" as const, messageID, id };
              await ctx.permission.assert({ sessionID, agent, source, action: "shell", resources: [args.command], save: [args.command] });
            }
            const session = sessions.get(sessionID) ?? new LeaseSession();
            sessions.set(sessionID, session);
            const say = (status: string) => void progress({ status }).catch(report);
            return { content: await callTool(session, name, args, { session: sessionID, cwd: ctx.location.directory, signal, say }) };
          },
        });
      }
    });

    return async () => {
      unload.abort();
      await Promise.all([...sessions.values()].map((session) => session.close()));
    };
  },
} satisfies Plugin.Plugin;
