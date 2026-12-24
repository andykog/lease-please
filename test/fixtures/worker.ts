// A separate process that uses leases. Usage: worker.ts <mode> <dir> <name>
import { appendFileSync, closeSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LeaseStore } from "../../src/leases.ts";
import { startServer } from "../../src/process.ts";

const [mode, dir, name, command, port] = process.argv.slice(2) as [string, string, string, string?, string?];
const request = { name, description: mode, session: `worker-${process.pid}`, cwd: process.cwd() };
const wait = { timeoutMs: 30_000, pollMs: 5 };

const modes: Record<string, () => Promise<void>> = {
  /** Takes the lease and never gives it back. */
  async hold() {
    await new LeaseStore(dir).acquire(request, wait);
    console.log("held");
    await sleep(60_000);
  },

  /** Takes the lease, starts a server and never stops it. */
  async serve() {
    const store = new LeaseStore(dir);
    const lease = await store.acquire(request, wait);
    await startServer({
      command: command!,
      port: Number(port),
      cwd: dir,
      logPath: store.logPath(lease),
      onSpawn: (server) => store.update({ ...lease, server }),
    });
    console.log("serving");
    await sleep(60_000);
  },

  /** Takes and releases the lease. Fails if another worker is inside at the same time. */
  async use() {
    const store = new LeaseStore(dir, async (dead) => {
      appendFileSync(join(dir, "cleaned"), `${dead.id}\n`);
      await sleep(20);
    });
    for (let i = 0; i < 5; i++) {
      const lease = await store.acquire(request, wait);
      const inside = join(dir, "inside");
      closeSync(openSync(inside, "wx")); // throws if it exists
      await sleep(5);
      rmSync(inside);
      store.release(lease);
    }
  },

  /** Takes a yielding lease again and again and releases it, often while another worker takes it away. */
  async yield() {
    const store = new LeaseStore(dir, () => sleep(5));
    for (let i = 0; i < 40; i++) {
      const lease = await store.acquire({ ...request, yields: true }, wait);
      await sleep(Math.random() * 10);
      store.release(lease);
    }
  },

  /** Starts to clean up a dead lease and hangs in the middle. */
  async "clean-up-forever"() {
    const store = new LeaseStore(dir, async () => {
      console.log("cleaning");
      await sleep(60_000);
    });
    await store.list();
  },
};

await modes[mode]!();
