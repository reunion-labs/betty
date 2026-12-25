# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/), and the project follows semantic versioning once it reaches 1.0.

## Unreleased

## 0.1.0 — Initial public release

The first published version, so everything below is new. The [CLI contract](docs/cli-contract.md) describes each command in full.

### Added

Command line:

- Non-interactive CLI with a stable JSON envelope (`--json`), fixed exit codes and structured errors on every command, usage errors included. A hint that recommends a command prints it complete, so it runs as printed.
- `--brief` reduces the doctor reports inside a result to their summary and the checks that did not pass.
- JSON Schemas for the result shapes under `docs/json-schemas/`.

Agent root and repositories:

- Agent root, `~/chora` by default (`--root` or `CHORA_ROOT` name another), with a repository registry (`init`, `repo scan`, `repo add`, `repo pull`) and shared Git mirrors. `repo add --if-absent` registers a name only when it is free, and `repo scan --write` keeps the settings of a repository that is already registered unless `--replace` is given. Concurrent commands do not lose each other's changes to the root files.
- A root that belongs to another product (a hidden directory with a `config.yaml` and a `repos.yaml`) is refused by every command that reads or writes a root, and left untouched.
- `cache inspect`, `cache fetch`, `cache rebuild` and `cache unlock` for the mirrors, and `cache gc`, which reports the size of each mirror and, with `--execute`, repacks it without pruning any object. `cache rebuild` refuses a mirror that an active task, a restore point or an existing worktree still needs.

Tasks:

- Task lifecycle: `start` (resumable, with `--dry-run`), `add-repo`, `ls`, `status`, `doctor`, `locate` and `end`. Every repository of a task gets its own Git worktree on the branch `task/<slug>/<id>`, created from the shared mirror with parallel checkout, optionally from a pool of prepared worktrees (`pool`).
- `start` and `add-repo` accept `--seed-path <repo=directory>`, which creates a missing mirror with the objects of a local clone instead of downloading them.
- An unhealthy checkout found on resume is moved to `quarantine/`, never deleted, and reported in `quarantined`.
- Each failing `doctor` check carries a repair action or a hint written for the task. `doctor --repair` fixes only what a fixed list allows.
- `end` shows its plan by default and acts only with `--execute`. It refuses to drop uncommitted changes, unpushed commits, initialized submodules or untracked files; `--archive-unpushed` and `--archive-untracked` keep commits and files in the archive.
- `gc` reclaims what an interrupted `end` left. It leaves directories that may hold the only copy of a file, unless `--delete-protected` is given; `gc --dry-run` lists them.
- `remove-repo` and `restore-repo` take a repository out of an active task and bring it back. Every removal writes a restore point under `context/restore-points/` with the manifest entry, the branches, a bundle of the unpushed commits and, with `--force`, the uncommitted and untracked work. Both commands can be run again after an interruption.
- Repository-free tasks (`start` without a repository selection; `--no-repos` is an alias) and child tasks (`child create`, `child return`).
- Task context files: `context/manifest.yaml`, `context/current-task.md`, generated `AGENTS.md` and `CLAUDE.md`, an editor workspace file, and a log of every command with its duration under `context/runs/`.

Hooks, terminals and editors:

- Lifecycle hooks (script, runner and prompt hooks) from the repository and the user configuration, with commands to plan, confirm, inspect and recover their runs.
- `open` launches terminals, coding agents and IDEs in a task, with built-in terminal adapters and user-defined terminals and agents. `open --target` opens a task of a remote host from the local machine.

Plugins:

- Plugin API version 1 with checkout providers, terminal launchers and distribution profiles, `plugins list` and `plugins.yaml`.
- Package entry points: `.` (the CLI and the distribution API), `./plugin` (the plugin API), `./launch` (a light entry for the bin and the workers of a distribution) and `./testing` (test helpers and environment isolation for plugin authors).

Skill and updates:

- Bundled `chora` Skill for coding agents, with one reference per topic and an example of repository sessions in tmux.
- Automatic updates of a global npm installation within its major version, and the `update` commands to check, apply, recover and switch them off.
- The installed CLI uses Node's compile cache to start faster (`NODE_DISABLE_COMPILE_CACHE=1` turns it off).
