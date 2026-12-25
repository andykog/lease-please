import { readFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { LeaseStore } from "../src/leases.ts";
import plugin from "../src/opencode.ts";
import { tempDir, until } from "./helpers.ts";

let dir: string;
beforeEach(() => {
  dir = tempDir();
  vi.stubEnv("LEASE_PLEASE_DIR", dir);
});

/** An OpenCode server with the plugin loaded. */
async function load() {
  const cwd = tempDir();
  const tools = new Map<string, any>();
  const events: object[] = [];
  const unload = (await plugin.setup({
    location: { directory: cwd },
    event: {
      async *subscribe({ types, signal }: { types: string[]; signal: AbortSignal }) {
        while (!signal.aborted) {
          const event: any = events.shift();
          if (event && types.includes(event.type)) yield event;
          else await new Promise((resolve) => setTimeout(resolve, 5));
        }
      },
    },
    tool: { transform: async (add: (editor: object) => void) => add({ add: (tool: any) => tools.set(tool.name, tool) }) },
  } as unknown as Plugin.Context)) as () => Promise<void>;
  onTestFinished(unload);

  const session = (sessionID: string) => ({
    end: (how = "succeeded") => void events.push({ type: `session.execution.${how}`, data: { sessionID } }),
    async call(name: string, input: object = {}, { signal = new AbortController().signal, progress = async (_: { status: string }) => {} } = {}): Promise<string> {
      return (await tools.get(name).execute(input, { sessionID, agent: "build", messageID: "m", id: "c", signal, progress })).content;
    },
    acquire(name: string, more: object = {}, options?: object) {
      return this.call("lease_acquire", { name, description: "for a test", ...more }, options);
    },
  });
  return { tools, unload, session };
}

const heldNames = async () => (await new LeaseStore(dir).list()).map((lease) => lease.name).sort();

it("package.json points OpenCode at the plugin", async () => {
  const root = new URL("../", import.meta.url);
  const { exports } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  expect((await import(new URL(exports["./server"], root).href)).default).toBe(plugin);
});

it("keeps the tools that take and release away from scripts", async () => {
  const { tools } = await load();
  expect([...tools].map(([name, { options }]) => [name, options.codemode])).toEqual([["lease_acquire", false], ["lease_release", false], ["lease_list", true]]);
  expect(tools.get("lease_acquire").description).toContain("Call lease_release as soon as you are done");
});

it.each(["succeeded", "failed", "interrupted"])("releases the leases of a session when its run has %s", async (how) => {
  const { session } = await load();
  const [a, b] = [session("a"), session("b")];
  await a.acquire("app:excel");
  await b.call("lease_list");
  await b.acquire("screen");
  a.end(how);
  await until(async () => (await heldNames()).length === 1);
  expect(await b.call("lease_list")).toMatch(/^- screen: for a test \(this session, /);
});

it("lets a session wait for another one", async () => {
  const { session } = await load();
  const [a, b] = [session("a"), session("b")];
  await a.acquire("screen");
  const progress = vi.fn(async () => {});
  const waiting = b.acquire("screen", {}, { progress });
  await until(() => progress.mock.calls.length > 0);
  expect(progress).toHaveBeenCalledWith({ status: expect.stringMatching(/^Waiting\. Another session holds it:\n- screen:/) });
  a.end();
  expect(await waiting).toMatch(/^You hold screen\./);
});

it("releases everything on unload", async () => {
  const { session, unload } = await load();
  await session("a").acquire("screen");
  await unload();
  expect(await heldNames()).toEqual([]);
});
