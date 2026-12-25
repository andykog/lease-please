# Lease files

Other programs can read the leases, for example to show them or to check a port before they use it. Each live lease is one JSON file in `~/.local/state/lease-please`, named after the lease: `port%3A3000.json`, encoded with `encodeURIComponent`.

```json
{
  "id": "c9621364-9ed9-4bf1-9435-d6f8a6851f4e",
  "name": "port:3000",
  "description": "dev server for the checkout page",
  "session": "01a2a890-405b-763f-a063-afd1c0f2f6ed",
  "cwd": "/Users/me/proj/shop",
  "port": 3000,
  "since": 1798146243754,
  "pid": 4242,
  "processStart": "Thu Dec 24 21:04:03 2026",
  "server": {
    "command": "npm run dev",
    "pid": 4310,
    "processStart": "Thu Dec 24 21:04:05 2026"
  }
}
```

- `id` is unique for each lease. Sessions can share a process, so `pid` alone doesn't identify the holder.
- `session` is the id that the agent gives its session. For a subagent of Claude Code it is `<session>/<agent>`. It is missing if the lease was taken on the command line.
- `cwd` is not a path but `an unknown folder` if Codex doesn't run the hooks.
- `port` is missing if the lease isn't for a port.
- `since` is in milliseconds since 1970.
- `"yields": true` is there if the lease was taken with `--yield`.
- `processStart` tells the process from a later one with the same `pid`. On macOS it is the start time in UTC from `ps -o lstart=`. On Linux it is the boot id and the start time from `/proc/<pid>/stat`.
- `server` is there only if a command runs on the lease.

A lease is dead when no process has that `pid` and `processStart`. Don't delete the file of a dead lease: two programs that do this at the same time can delete each other's new lease. The next session that looks at the leases removes it safely.

Next to them are the server logs (`<id>.log`) and files that exist only for a moment (`.tmp`, `.claim`).
