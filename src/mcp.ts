/** The part of the Model Context Protocol that a stdio server with tools needs. This file knows nothing about leases. */

import { createInterface } from "node:readline";

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
  /** What the client adds to a call, such as the id of the thread that made it. */
  meta: Record<string, unknown>;
  /** Aborts when the client cancels the call or disconnects. */
  signal: AbortSignal;
  /** Tells the client that a long call still runs. */
  progress: (message: string) => void;
}

export interface McpServer {
  info: { name: string; version: string };
  instructions: string;
  tools: object[];
  /** Returns the reply. The message of an error is a reply too. */
  call: (call: ToolCall) => Promise<string>;
  /** Cleans up when the client is gone. Runs next to the calls that end because of that. */
  close: () => Promise<void>;
  /** Stops the server. */
  signal: AbortSignal;
}

interface Message {
  id?: string | number;
  method?: string;
  params?: Record<string, any>;
}

/** Newest first. We use nothing that differs between them. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** Answers requests on stdin until the client closes it, and then cleans up. */
export async function serveMcp({ info, instructions, tools, call, close, signal }: McpServer): Promise<void> {
  const running = new Map<string | number, AbortController>();
  const calls = new Set<Promise<void>>();
  const send = (message: object) => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  process.stdout.on("error", () => {}); // the client can be gone before we clean up

  async function callTool(id: string | number, params: Record<string, any>): Promise<void> {
    const abort = new AbortController();
    running.set(id, abort);
    const token = params._meta?.progressToken;
    let progress = 0;
    const reply = (text: string, isError: boolean) => {
      if (!abort.signal.aborted) send({ id, result: { content: [{ type: "text", text }], isError } });
    };
    try {
      const text = await call({
        name: params.name,
        arguments: params.arguments ?? {},
        meta: params._meta ?? {},
        signal: abort.signal,
        progress: (message) => {
          if (token !== undefined) send({ method: "notifications/progress", params: { progressToken: token, progress: ++progress, message } });
        },
      });
      reply(text, false);
    } catch (error) {
      reply((error as Error).message, true); // for the model, so it can react
    } finally {
      running.delete(id);
    }
  }

  function handle({ id, method, params = {} }: Message): void {
    if (method === "notifications/cancelled") running.get(params.requestId)?.abort();
    if (id === undefined || method === undefined) return; // other notifications, and answers: we never ask anything
    if (method === "initialize") {
      const protocolVersion = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0];
      send({ id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: info, instructions } });
    } else if (method === "ping") send({ id, result: {} });
    else if (method === "tools/list") send({ id, result: { tools } });
    else if (method === "tools/call") {
      const ended = callTool(id, params).finally(() => calls.delete(ended));
      calls.add(ended);
    } else send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
  }

  for await (const line of createInterface({ input: process.stdin, signal })) {
    try {
      handle(JSON.parse(line) as Message);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
  }
  for (const abort of running.values()) abort.abort();
  await Promise.all([...calls, close()]);
}
