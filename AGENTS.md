# Repository guidelines

```
npm install
npm run check             # types and tests
src/cli.ts                # the command, without a build
pi -e .                   # try it in one session
npm run build && claude --plugin-dir .
```

For OpenCode, add the path of this folder to `plugins` in its config. Codex needs a marketplace file that points to a local copy.

| File | What it does |
|---|---|
| [src/leases.ts](src/leases.ts) | The locks |
| [src/leftovers.ts](src/leftovers.ts) | Servers that agents leave running |
| [src/process/index.ts](src/process/index.ts) | Processes and ports: find and stop. What differs between systems is in [darwin.ts](src/process/darwin.ts), [linux.ts](src/process/linux.ts) and [windows.ts](src/process/windows.ts) |
| [src/session.ts](src/session.ts), [src/tools.ts](src/tools.ts) | What an agent session holds, and the tools with their texts |
| [src/pi.ts](src/pi.ts) | Pi extension |
| [src/opencode.ts](src/opencode.ts) | OpenCode plugin |
| [src/server.ts](src/server.ts), [src/mcp.ts](src/mcp.ts) | MCP server for Claude Code and Codex. The hooks in [.claude-plugin/plugin.json](.claude-plugin/plugin.json) and [.codex-plugin/plugin.json](.codex-plugin/plugin.json) call it when a turn ends |
| [src/cli.ts](src/cli.ts) | The command |

Other programs read the lease files. When you change their format, update [docs/how-it-works.md](docs/how-it-works.md#lease-files).

The command and the MCP server are built to `dist`, because Node doesn't run TypeScript in `node_modules`. They have no dependencies, because Claude Code and Codex don't install any.
