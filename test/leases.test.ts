import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { LeaseStore, normalizeName } from "../src/leases.ts";
import type { Lease } from "../src/leases.ts";
import { IS_WINDOWS, isAlive, processStart } from "../src/process/index.ts";
import { startWorker, tempDir } from "./helpers.ts";

const request = (name: string, session = "me") => ({ name, description: `${name} for ${session}`, session, cwd: "/work/shop" });
const now = { timeoutMs: 0 };
const soon = { timeoutMs: 10_000, pollMs: 5 };
const files = (dir: string) => readdirSync(dir).sort();

describe("one process", () => {
  it("writes a readable lease file and removes it on release", async () => {
    const store = new LeaseStore(tempDir());
    const lease = await store.acquire(request("port:3000"), now);
    expect(files(store.dir)).toEqual(["port%3A3000.json"]);
    expect(JSON.parse(readFileSync(join(store.dir, "port%3A3000.json"), "utf8"))).toEqual({
      id: lease.id,
      name: "port:3000",
      description: "port:3000 for me",
      session: "me",
      cwd: "/work/shop",
      port: 3000, // from the name
      since: expect.any(Number),
      pid: process.pid,
      processStart: processStart(process.pid),
    });
    expect(await store.list()).toEqual([lease]);
    store.release(lease);
    expect(files(store.dir)).toEqual([]);
  });

  it("keeps two sessions of the same process apart", async () => {
    const dir = tempDir();
    const [a, b] = [new LeaseStore(dir), new LeaseStore(dir)];
    const first = await a.acquire(request("screen", "a"), now);
    await expect(b.acquire(request("screen", "b"), now)).rejects.toThrow("screen is still held by a session in /work/shop (screen for a)");

    const holders: string[] = [];
    const waiting = b.acquire(request("screen", "b"), { ...soon, onWait: (holder) => holders.push(holder.session!) });
    a.release(first);
    const second = await waiting;
    expect(second.session).toBe("b");
    expect(holders).toEqual(["a"]);

    a.release(first); // an old lease must not remove the new one
    expect(() => a.update(first)).toThrow("was lost");
    expect(await a.list()).toEqual([second]);
  });

  it("gives a yielding lease to whoever asks, and tells the old holder", async () => {
    const released: boolean[] = [];
    // The holder notices that its server stops and releases, while the lease is being taken.
    const store: LeaseStore = new LeaseStore(tempDir(), async (lease) => void released.push(store.release(lease)));
    const mine = await store.acquire({ ...request("port:3000"), yields: true }, now);
    const next = await store.acquire(request("port:3000", "b"), now);
    expect(released).toEqual([false]);
    expect(() => store.update(mine)).toThrow("was lost");
    expect(store.release(mine)).toBe(false);
    expect(await store.list()).toEqual([next]);
    await expect(store.acquire({ ...request("port:3000"), yields: true }, now)).rejects.toThrow("still held"); // yielding doesn't take
    expect(store.release(next)).toBe(true);
    expect(files(store.dir)).toEqual([]);
  });

  it("says who still holds it when the time is up", async () => {
    const store = new LeaseStore(tempDir());
    await store.acquire({ name: "app:excel", description: "./export.sh", cwd: join(homedir(), "shop") }, now);
    await expect(store.acquire(request("app:excel"), now)).rejects.toThrow(`app:excel is still held by the command line in ~${sep}shop (./export.sh)`);
  });

  it("stops waiting when the signal aborts", async () => {
    const store = new LeaseStore(tempDir());
    const lease = await store.acquire(request("screen"), now);
    const abort = new AbortController();
    const waiting = store.acquire(request("screen", "b"), { ...soon, signal: abort.signal, onWait: () => abort.abort() });
    await expect(waiting).rejects.toThrow("aborted");
    expect(await store.list()).toEqual([lease]);
  });

  it("treats a reused pid as dead", async () => {
    const store = new LeaseStore(tempDir());
    const lease = await store.acquire(request("screen"), now);
    store.update({ ...lease, processStart: "Thu Jan 1 00:00:00 1970" });
    expect(await store.list()).toEqual([]);
    expect(files(store.dir)).toEqual([]);
  });

  it("names the file when it is damaged", async () => {
    const store = new LeaseStore(tempDir());
    writeFileSync(join(store.dir, "screen.json"), "");
    await expect(store.acquire(request("screen"), now)).rejects.toThrow(`${join(store.dir, "screen.json")} is not a valid lease file`);
    expect(await store.list()).toEqual([]);
  });

  it.runIf(IS_WINDOWS)("releases a lease while another program reads its file", async () => {
    const store = new LeaseStore(tempDir());
    const lease = await store.acquire(request("screen"), now);
    const script = `$file = [IO.File]::Open('${join(store.dir, "screen.json")}', 'Open', 'Read', 'Read'); 'open'; Start-Sleep -Milliseconds 300; $file.Close()`;
    const reader = spawn("powershell", ["-NoProfile", "-Command", script], { stdio: ["ignore", "pipe", "inherit"] });
    await once(reader.stdout, "data");
    expect(store.release(lease)).toBe(true);
    await once(reader, "close");
    expect(files(store.dir)).toEqual([]);
  });

  it("normalizes names", () => {
    expect(normalizeName(" App:Excel ")).toBe("app:excel");
    for (const name of ["", "a\nb", "é", "x".repeat(81)]) expect(() => normalizeName(name)).toThrow("Invalid name");
  });
});

describe("several processes", () => {
  it("lets one in at a time", async () => {
    const dir = tempDir();
    const workers = Array.from({ length: 8 }, () => startWorker("use", dir, "screen"));
    await Promise.all(workers.map((worker) => worker.done));
    expect(files(dir)).toEqual([]);
  }, 60_000);

  it("lets one in at a time while yielding leases are taken away", async () => {
    const dir = tempDir();
    const workers = ["yield", "yield", "use", "use", "use", "use"].map((mode) => startWorker(mode, dir, "screen"));
    await Promise.all(workers.map((worker) => worker.done)); // "use" fails if two are inside at once
    expect(files(dir).filter((file) => file !== "cleaned")).toEqual([]);
  }, 60_000);

  it("takes over from a holder that was killed", async () => {
    const store = new LeaseStore(tempDir());
    const holder = startWorker("hold", store.dir, "screen");
    await holder.said("held");
    const lease = store.read("screen")!;
    expect(isAlive(lease)).toBe(true);
    await expect(store.acquire(request("screen"), now)).rejects.toThrow("still held");
    await holder.kill();
    expect(isAlive(lease)).toBe(false);
    expect((await store.acquire(request("screen"), now)).session).toBe("me");
  });

  it("cleans up a dead lease once when many wait for it, and never removes the next lease", async () => {
    for (let round = 0; round < 5; round++) {
      const dir = tempDir();
      const holder = startWorker("hold", dir, "screen");
      await holder.said("held");
      const { id } = new LeaseStore(dir).read("screen")!;
      const workers = Array.from({ length: 6 }, () => startWorker("use", dir, "screen"));
      await holder.kill();
      await Promise.all(workers.map((worker) => worker.done));
      expect(readFileSync(join(dir, "cleaned"), "utf8")).toBe(`${id}\n`);
      expect(files(dir)).toEqual(["cleaned"]);
    }
  }, 60_000);

  it("goes on when a session was killed while it cleaned up", async () => {
    const cleaned: Lease[] = [];
    const store = new LeaseStore(tempDir(), async (dead) => void cleaned.push(dead));
    const holder = startWorker("hold", store.dir, "screen");
    await holder.said("held");
    await holder.kill();

    for (const _ of [1, 2]) {
      const cleaner = startWorker("clean-up-forever", store.dir, "screen");
      await cleaner.said("cleaning");
      await expect(store.acquire(request("screen"), now)).rejects.toThrow("still held"); // the cleaner lives
      await cleaner.kill();
    }
    await store.acquire(request("screen"), now);
    expect(cleaned).toHaveLength(1);
    expect(files(store.dir)).toEqual(["screen.json"]);
  });

  it("lets others try again when a clean-up fails", async () => {
    const dir = tempDir();
    const holder = startWorker("hold", dir, "screen");
    await holder.said("held");
    await holder.kill();
    const failing = new LeaseStore(dir, () => Promise.reject(new Error("can't stop it")));
    await expect(failing.list()).rejects.toThrow("can't stop it");
    expect(await new LeaseStore(dir).list()).toEqual([]);
    expect(files(dir)).toEqual([]);
  });
});
