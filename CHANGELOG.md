# Changelog

## [0.1.3](https://github.com/andykog/lease-please/compare/v0.1.2...v0.1.3) (2026-12-27)


### Bug Fixes

* **leftovers:** close the gaps in stopping watchers between restarts ([#11](https://github.com/andykog/lease-please/issues/11)) ([6da4c0c](https://github.com/andykog/lease-please/commit/6da4c0cb74ad0a1cd937a55d9108a2db15e06c8e))
* recognize Next.js servers left by agents on macOS ([#9](https://github.com/andykog/lease-please/issues/9)) ([e751224](https://github.com/andykog/lease-please/commit/e7512247eb66e6a1b9cf7c08806a5deaecb566f4))

## [0.1.2](https://github.com/andykog/lease-please/compare/v0.1.1...v0.1.2) (2026-12-27)


### Bug Fixes

* stop tracked watchers between server restarts ([#7](https://github.com/andykog/lease-please/issues/7)) ([dae00cd](https://github.com/andykog/lease-please/commit/dae00cd72082d6ff4d2b4e1e93c0dbea647443db))

## [0.1.1](https://github.com/andykog/lease-please/compare/v0.1.0...v0.1.1) (2026-12-26)


### Features

* support Windows ([#5](https://github.com/andykog/lease-please/issues/5)) ([39bb9df](https://github.com/andykog/lease-please/commit/39bb9df70964da16ccd5619a0c5e7878d442ed3a))

## 0.1.0 (2026-12-25)


### Features

* add a plugin for OpenCode 2 ([f5794f5](https://github.com/andykog/lease-please/commit/f5794f5d8b628d0fe9f24cf56182eff231b6f404))
* add an MCP server for Claude Code and Codex ([3d377b5](https://github.com/andykog/lease-please/commit/3d377b5bb9071b3ec54d313a9668ceab664aa562))
* add lease-please --list ([2f4674e](https://github.com/andykog/lease-please/commit/2f4674e44d24bf722f395431c9b2b7ab97a8111c))
* add leases that one session holds at a time ([a21a6a4](https://github.com/andykog/lease-please/commit/a21a6a4b9656cf51ed42b5e241dabe0c576f3519))
* add the lease tools, the /leases command and release at turn end ([43c34f9](https://github.com/andykog/lease-please/commit/43c34f9518753fcda24cd7c15e8ce66df4650bac))
* add the lease-please command and --yield ([ba179ee](https://github.com/andykog/lease-please/commit/ba179ee1e4d2b12fd2d61703b78813c3ac141ba6))
* add the plugin files for Claude Code and Codex ([bb0da7a](https://github.com/andykog/lease-please/commit/bb0da7adfb0eb923ed71f402694f2e880f76c295))
* run a server that stops with its lease ([2b7ca4f](https://github.com/andykog/lease-please/commit/2b7ca4f9e7200ff53e6c581827e50e943c9dfbaa))
* run commands with lease_exec instead of lease_acquire ([e282e07](https://github.com/andykog/lease-please/commit/e282e072b4a1f00aabe5fa0061d5c9e6eed259f4))
* stop servers that agents leave running, and remove lease_exec ([ff9b17a](https://github.com/andykog/lease-please/commit/ff9b17a0709dbfe338ea4654d9e224716762bbb0))


### Bug Fixes

* keep servers on other leased ports, and find servers on Linux without lsof ([af92075](https://github.com/andykog/lease-please/commit/af92075bfce9e83b4e3545dbf0f35fec9630e2d4))
* release the leases of a Claude Code subagent that was stopped ([8f4e603](https://github.com/andykog/lease-please/commit/8f4e603e558e9c32705e4a90e7921aa214fc266d))
* shorten the home folder to ~ in the messages of the command ([c55f8e1](https://github.com/andykog/lease-please/commit/c55f8e14e549554799fe24b924dd4102d53f7659))
* shorten the texts for agents and make their lease names more alike ([74de846](https://github.com/andykog/lease-please/commit/74de846230a752400b4f9ec166c14ac35a12223a))
* show the leases of others again in each turn ([730ea17](https://github.com/andykog/lease-please/commit/730ea17e22716b8928c199566b74b683e0a0cb1a))
* stop the command also when the signal comes right after the start ([f2dc5f0](https://github.com/andykog/lease-please/commit/f2dc5f055577c2fe2363daba7de0ab2ae372b459))
* tell agents what to do when they don't get the lease ([5152459](https://github.com/andykog/lease-please/commit/5152459c0220e7e6088a766759e035930fbd1e7b))
* wait for a lease that is still being released ([d613025](https://github.com/andykog/lease-please/commit/d613025c0258750db003aaf2b15de96af2ecf2d0))
