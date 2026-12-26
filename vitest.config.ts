import { defineConfig } from "vitest/config";

// On Windows, each question about a process starts PowerShell.
export default defineConfig({ test: { testTimeout: process.platform === "win32" ? 60_000 : 5_000 } });
