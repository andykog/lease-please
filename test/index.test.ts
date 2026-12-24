import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("package.json points pi at a file that exports an extension", async () => {
  const root = new URL("../", import.meta.url);
  const { pi } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  for (const path of pi.extensions) expect(typeof (await import(new URL(path, root).href)).default).toBe("function");
});
