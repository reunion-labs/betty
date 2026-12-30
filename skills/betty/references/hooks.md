# Lifecycle Hooks

Read this file when configuring, checking or debugging lifecycle Hooks, turning off a repository's Hooks, taking over the prompts handed to the caller during start/add-repo/end (exit code 6, `--hook-executor caller`), waiting for or retrying a Hook run, or when a command reports a held lock or you must handle the locks an interrupted operation left. The full contract (inputs and outputs, snapshots, every detail of the recovery steps) is the shipped [lifecycle-hooks.md](lifecycle-hooks.md); ready-to-adapt examples and the common pitfalls of install Hooks (husky, browser downloads, an unreachable registry, the pnpm store, Node version, script location, duration, Go repositories) are in [hook-examples/README.md](hook-examples/README.md). Who can make a Hook run, what it can reach and how to look at it first are in [hook-security.md](hook-security.md).

## Where configuration lives

There are only two kinds of configuration: the version-controlled `.betty/hooks.json` inside a repository, and the global ones in the existing user configuration directory: the user's own `hooks.json`, and in `hooks.d/` one file for each integration (a bot, an assistant or another tool that builds on betty). There is no root/single-workspace override, filter, HTTP Hook or Hook plugin system. Every Hook is disabled by default and runs only when the configuration says `enabled: true`. A Repo Hook is committed with the repository and maintained by its owners: once enabled, every task that includes that repository runs it, with no extra authorization step. Betty never writes or enables real configuration automatically.

For the files of integrations:

- `hooks.d/<integration>.json` has the format of `hooks.json`. Its scripts are relative to `hooks.d/` and belong in `hooks.d/<integration>/`.
- To add or remove an integration, touch only its own file and directory: write the directory first and the file last, and delete them in the opposite order. Never merge its Hooks into `hooks.json` or into the file of another one.
- `betty hooks inspect --json`, without a directory, shows the global configurations in the order in which they run, the path of `hooks.d/` in `integrationsDir`, and in `skipped` the `.json` files that are not read because of their name. Look there when an integration has no effect.
- A broken file stops `start`, `child create` and `end` before they change anything, and the message begins with its path. `add-repo` runs Hooks only after its work: it exits with 0 and the repositories are added, but no Hook ran, and the same message is in `hooks[].error` of the result, so look there. Tell the user which integration it is. Repair it or, when the user agrees, remove it: a Hook in it may be there to protect something. A symlink, a directory or anything else that is not a regular file is broken as well; to repair it, put a regular file in its place.
- A key in such a file that this version does not know is ignored, and `warnings` of the envelope names the file and the key. The Hook runs without what the key asks for: it may be misspelled, or the integration may need a newer version, so tell the user. One that looks like a misspelled `hooks`, `enabled` or `args` is an error instead (`unknown-key`), because a Hook that guards something would not run, or a script would run without its arguments.
- Two integrations can use the same Hook ID. For their runs, `configPath` says which one it was.
- Versions up to 0.4.0 do not run these Hooks and do not say so. Tell the user before going back to one.

## Turning off a repository's Hooks

To skip a repository's Hooks, write `hooks: false` on that repository's entry in the repo registry (`<agent-root>/.betty/repos.yaml`), or write it with `betty repo add <name> ... --no-hooks`.

- `repo add` rewrites the whole entry, so pass `--no-hooks` again when re-adding; `repo scan --write` and `init --repo-dir` keep the field. Without it, the Hooks run.
- The value must be the YAML boolean `false`: `no`, `off` or a quoted `"false"` are strings and make registry validation fail (`CONFIG_ERROR`).
- The switch follows the registry entry, so after the entry is renamed or deleted, the Hooks committed in that repository run again.
- When it is off, that repository's root configuration and the selected child-project configurations are neither read nor run for any event, the plan has no entry for it, and no run is produced; global Hooks are unaffected.
- The switch is read live every time an event is planned, so it also takes effect for existing workspaces: start, `child create`, add-repo, end and `hooks plan` all use the current value, and while the switch is off `hooks retry` refuses to retry that repository's runs; when a repository commits a broken configuration you can also turn it off first and wait for the owner to fix it. `hooks inspect` reads by directory and ignores the switch.
- To disable only a single Hook, set it to `enabled: false` in its own configuration. Neither change affects processes that are already queued or running.

## Events and execution order

Events: `workspace.create.before` (global, Repo not materialized), `workspace.create.after`, `workspace.repos.added` (only newly added Repos + global once), `workspace.destroy.before`, `workspace.destroy.after`, `workspace.operation.failed`. Resume or an add with nothing new does not replay creation; creation completing only means the workspace is usable.

The execution order is fixed and printed by the CLI (the `hookOrder` of the start/`child create`/add-repo/end dry runs, the `stage` of each item of `hooks plan`):

1. `confirm`: the caller prompts of a before event, executed by the caller and then confirmed with `--confirm`.
2. `run`: the other Hooks of the before event; a blocking failure vetoes the operation.
3. `main`: create, add repositories or destroy.
4. `run`: the other Hooks of the after event; when the operation failed, the other Hooks of `workspace.operation.failed` instead.
5. `follow-up`: the caller prompts of that after/failure event, executed by the caller after the command returns.

Within the same stage, global Hooks come first, then manifest repo order and each configuration's declaration order. Configurations must be written in effective order: the caller prompts of a before event first, those of an after/failure event last, otherwise `CONFIG_ERROR`; when `--hook-executor` changes who the caller is, the rule is validated again on the changed result.

The `--dry-run` of start/add-repo/`child create` and the end dry run neither run Hooks, nor install, nor write the user's working tree; a new repo's Hooks are explicitly unavailable before materialization, and the source checkout is not read to pose as a pre-creation Repo Hook.

## Commands

```bash
betty hooks inspect /path/to/source-repo --json
betty hooks inspect --json
betty hooks plan <task> --event workspace.create.after --json
betty repo add web --local-path ~/code/web --no-hooks --json
betty hooks status --task-id <manifest-task-id> --json
betty hooks status --task <task> --json
betty hooks status --task <task> --status failed --limit 5 --json
betty hooks wait --task <task> --timeout 1800 --json
betty hooks wait <run-id> --timeout 1800 --json
betty hooks retry <failed-run-id> --key reviewed-retry --json
betty hooks prune --json
betty hooks prune --older-than 30 --execute --json
```

`hooks status --task-id` takes the task id from the manifest and also finds the runs of an ended task; `hooks status --task <task>` takes the task the way other commands do (directory name, slug or id) but only an active one. A `--task-id` given a slug or directory name lists no runs: the result then carries `warning` and the task's `resolvedTaskId`, so rerun with that id. `--status` (repeatable) keeps the runs in a status and `--limit <n>` the newest n, with their number before the cut in `total`. `hooks wait --task <task>` waits until no run of the active task is queued or running and returns the same list; it does not wait for `prepared` or `unknown` runs, and a timeout is `BLOCKING_STATE` with the unfinished runs in `details.runIds`, so rerun it to go on waiting. Wait after the command that starts the Hooks has returned: earlier, the wait can return between two Hooks, with the later ones `prepared`. Never call it from a Hook script for the script's own task: it waits for that very run and only ends with its timeout. `The task is not in this agent root.` means that the path names a task of another root: pass the `--root` that the hint names, and the path of the task when the hint gives one (the name of a symbolic link means nothing in the other root). `The task has ended.` means that the path is its archive directory: list its runs with the `hooks status --task-id <id>` command of the hint. When a run record is damaged, every list and every wait for a task fails with the file in `details.filePath`; `hooks wait <run-id>` still works. inspect is the author's view; for the actual scope look at plan.

## Which configurations each checkout reads

Hooks read only one layer per checkout: full reads only the root; checkout types supplied by plugins may name explicit child project directories (see `betty plugins list` and [lifecycle-hooks.md](lifecycle-hooks.md)), and nothing implicitly reads the root, expands dependencies/downstream or nested projects. An explicit projectFolder="." uses the root configuration and root identity.

- When no selected project directory contains a Hook configuration, the result is simply empty; when there is configuration, only the selected projects are validated, and other invalid entries do not matter. A missing configuration, an omitted hooks or an empty list are all allowed.
- After async dispatch it does not wait for the other projects to finish. A child configuration has its own digest, and the digest is bound to the relative directory; the repository's `hooks: false` switches off the root configuration and all child configurations together; repo.path is the root, repo.subdirectory is the child directory, and cwd:repo points at the child root.
- For a plugin-provided checkout, only the selected projects' own configurations are read; the root configuration is not read unless the selected project is the root (projectFolder is `"."`). Put an install Hook in every selected project and use `mode: sync`, so several projects install one after another and do not contend for the repository's install lock.

## Scripts and context

Scripts use an argument array, a shell must be an explicit interpreter; the event, task/workspace/repo, the result and the real archiveRoot are obtained from the v1 JSON that `BETTY_HOOK_CONTEXT` points at, and the context is never concatenated into a shell command.

## Dependencies

The core never guesses the package manager or installs dependencies on its own. A repository's own local bootstrap/install script must be explicitly configured as a create-after/repos-added Hook and committed to the repository. With no Hook nothing is installed.

- `--deps auto|force` and `deps status/wait/retry/run` explicitly report `DEPS_REMOVED`; the `--deps off` compatibility input returns a deprecation warning and does not turn off explicit Hooks (to turn off a repository's Hooks use `hooks: false`).
- start/add outputs `dependencies.readiness=unverified`; a script exiting 0 does not mean the dependencies/business are verified ready. An async install is still running after start returns, so before building or testing run the `hooksWaitCommand` of the result (`hooks wait --task <task> --json`; add `--timeout 1800` for a long install) instead of polling, then read the `status` of each run. A `start` that resumes the task has the field too while the install still runs.
- See the "Dependencies" section of [lifecycle-hooks.md](lifecycle-hooks.md) for details.
- Before writing an install Hook, read [hook-examples/README.md](hook-examples/README.md): adapt one of its scripts and handle its Pitfalls (husky, browser downloads, registry, pnpm store, Node version, script location, duration, Go repositories). To close the associated sessions at task reclaim, use the two-phase example of its "Closing sessions on workspace destruction" section.

## Records, retention and reclaim

State/events/logs/snapshots live in `<agent-root>/hook-runs`, remain queryable after the target workspace is destroyed, and are not cleaned automatically.

- `hooks prune` only previews by default, and only `--execute` deletes; it deletes per task as a whole, on the condition that the task directory no longer exists, all runs have finished or are a never-started prepared, all operations have finished, and the newest record is older than `--older-than` days (default 30). An unknown run must be resolved first (resolve/abandon refresh the record time, so wait one more retention window or use a smaller `--older-than`); the workspace lock and the lock-resolutions evidence are never deleted.
- Destroy and failure Hooks must snapshot cwd, and all scripts plus explicit file resources are prepared before the irreversible reclaim; a missing resource/path escape blocks the reclaim. create/add Repo Hooks may use the live repo cwd (such as installing dependencies); a repo-cwd run that is still active or unknown blocks the reclaim: the error lists each run with its `status`, `hookId` and `repo` in `details.runs`, and its hint says to `hooks wait` for queued or running runs and to inspect, then `hooks resolve`, prepared or unknown ones.
- A sync pre defaults to veto (can be configured to warn), a sync post failure reports separately that the main operation succeeded and the Hook failed; async neither vetoes nor waits for other projects to finish.

## Errors, interruptions and retries

- When `hooks wait` returns a run with the `status` `failed` or `timed-out`, or the `hooks` of a lifecycle result or of `status` lists one, read the run's `error` (`Hook exited with code <N>.` for a nonzero exit), `exitCode`, `stdoutPath` and `stderrPath` for the cause (a vetoing before Hook is named in the error's hint as `hooks status <run-id> --json`), fix it, then create a new attempt with `hooks retry <run-id> --key <new idempotency key> --json` (the failed run stays in every list, and the new one names it in `retryOf`: when a failed run already has a retry, go by the last attempt); for `unknown`, first confirm the process and its effects as described below.
- Hook JSON syntax errors and schema errors are both classified as `CONFIG_ERROR` (with `details.subcode` `unsupported-file-version` when a newer version wrote the file; `unknown-key` when a field looks like a misspelled `hooks`, `enabled` or `args`, as the hint then says; any other field that is only unknown is ignored and named in `warnings` of the envelope, so look there when a Hook does not do what its configuration says); when inspect/plan or pre-validation propagates it directly it is exit 3, and `details.configPath` marks the configuration to fix; an error about one Hook also names it in `details.hookId` (for a shebang with an argument such as `#!/usr/bin/env node`, set `interpreter` in the configuration instead); a runner catalog error while planning a prompt Hook names the catalog in `details.configPath` and the Hook in `details.hookId` and `details.hookConfigPath`. A post configuration failure after the main operation has completed still keeps the main operation successful and is reported separately in `hooks`.
- Ctrl-C, SIGTERM (also from `timeout`) or SIGHUP while a synchronous Hook runs: the command stops the Hook, prints its complete JSON and then ends by the signal, so read the output although there is no exit code. `error.details.signal` with `mainOperation: "not-completed"` means that nothing was created or removed: run the same command again. A result with `mainOperation: "succeeded"` means that only after Hooks are missing: `hooks retry` those runs in `hooks` that are `failed` with `Interrupted: ...` or `Not started: ...`. Nothing has to be abandoned, resolved or unlocked. This does not hold for SIGKILL, for a second signal, or for a signal outside a synchronous Hook (no output): go on with the next point. Details: [lifecycle-hooks.md](lifecycle-hooks.md#a-signal-during-a-hook).
- An interrupted result is unknown, is not replayed automatically, and exactly-once is not guaranteed. An explicit retry uses a new run ID, the same event ID, retryOf and an idempotency key; creating a new attempt for unknown/abandoned needs `--ack-unknown`; prepared does not allow a direct retry.
- The `error` of an unknown run says when its Hook still runs, or may still run, and names the process. It was not stopped: wait for it, or ask the user before you stop it.
- After observing the actual process/effects and confirming the workspace is no longer used, `hooks resolve <run-id> --note <evidence> --execute` can mark it abandoned; that command does not kill, roll back or pose as a successful execution.
- When a reservation→queued transition was interrupted, first check and resolve the prepared child, then create the next attempt for that child with a new key and `--ack-unknown`; the old abandoned record is not revived. The same key of a parent attempt only ever reads back the existing child. Only the child pointed at by the parent reservation may continue the retry chain; a concurrent loser/an orphan that did not obtain the reservation is refused a retry, and you check the winner or the parent by the error's `details.runId`.

## Program requirements on POSIX

On POSIX, the program that a Script/Runner Hook launches (the interpreter, the runner, or the script itself when there is neither) must be a native program, or a script whose absolute `#!` interpreter is a native program.

- On Linux a native program means an ELF that passes the checks before the kernel launches it (byte order, word size and CPU must match the current Node; plus the program type, the program header table, the interpreter path with the same header and program-header-table checks on the interpreter itself, the GNU property note; 32-bit ARM also the ABI and entry address). Partially truncated or damaged builds of those parts are rejected; when other parts such as the code segment are truncated or damaged the check cannot find it and the program may crash, but it is likewise not rerun through a shell. On macOS it means Mach-O.
- Only x64, arm64, arm, ia32, ppc64, riscv64 and s390x of macOS and Linux are supported, and Script/Runner Hooks on other POSIX platforms or CPUs are always rejected.
- Only the first word of this one level of `#!` is checked (it must end within the first 127 bytes of the file, because kernels before Linux 5.1 use only this part of the `#!` line), so an interpreter or runner script may use `#!/bin/sh` or `#!/usr/bin/env node` (the Hook script's own shebang still cannot carry arguments, and when arguments are needed declare `interpreter`).
- An enabled global Hook, or an enabled Repo Hook in a repository not turned off by the switch, that does not satisfy this at planning time reports `CONFIG_ERROR`, `details.hookId` identifies the Hook and `details.problem` says which file to fix and why; it is checked again before each run starts (retry does not replan, it only does this one check), and if not satisfied that run is recorded as `failed` and never falls back to `/bin/sh`.
- When this happens, tell the user `details.problem`, and the user adds an absolute `#!` line pointing at a native interpreter to that program, switches to a full build for this machine's CPU, points it at a native executable, or disables the Hook (when the platform or CPU is unsupported it can only be disabled); do not bypass with a shell wrapper, and do not modify real Hook or runner configuration on your own.
- The core does not resolve a repository's Node version or pick fnm/nvm; dependency and runtime preparation is managed by the explicit Repo Hook script itself and does not install Node automatically.

## Prompt Hook caller protocol

A Hook can explicitly declare `type: prompt` + `prompt_file`. The Repo/global Hook scope, the digest and the repository's `hooks: false` switch apply equally; non-interactive runner names are configured in `agent-runners.json` in the user configuration directory. It is managed separately from `launch.yaml/custom_agents`, which open interactive sessions, and from the root's personal-prompt used to generate AGENTS.md.

- When the current Agent takes over a synchronous prompt, explicitly pass `--hook-executor caller --json` to start/`child create`/add-repo/end; a real end still needs `--execute`. The identity is not inferred from the TTY, the parent process or the environment. An async Hook keeps its explicit runner, and an `async + caller` configuration is rejected.
- Betty never executes or waits for a caller prompt: when its stage arrives it only freezes the request (the prompt text and context), and the run is recorded as `handed-off`. Before acting, dry-run with the same arguments (including `--hook-executor caller`) and look at `hookOrder`; `hooks plan` shows `stage` only by the executor in the configuration.
- When a before event (create.before / destroy.before) has a caller prompt, start, `child create` and `end --execute` without a matching `--confirm` are rejected with exit code 6 (`HOOK_CONFIRMATION_REQUIRED`); the `details.context.task` of `child create` carries `parent_id`. At that point no lock, operation or Hook record is created and nothing is executed (end still writes the ordinary command log), and no failure Hook is triggered. Execute in the current session in the order of `error.details.prompts` (together with `details.context`), and after everything is done rerun the same command with `--confirm <details.token>`. Do not pass `--confirm` if nothing was actually executed. When the configuration, digest, repository Hook switch, executor or repository selection changes, it returns 6 again with a new token (with `staleConfirmation`), and you must execute again by the new prompts and then confirm.
- The caller prompts of an after/failure event are handed out after the other Hooks of that event: in `callerFollowUps` of a successful result, and on failure in `error.details.callerFollowUps` (alongside `failureHooks`). The main operation has already ended; after the command returns, execute each item's `request.prompt` in order; put the output of destroy.after and of failure events outside the task (the workspace may no longer exist). Do not wait on yourself with `hooks wait`.
- Work that must be completed before reclaim uses the caller prompt of destroy.before (reclaim starts only after confirmation) or a sync runner.
- An ordinary terminal/automation uses the runner per the Hook configuration; the runner must wait for the real Agent to finish and write a structured receipt, and exit 0, starting a session or sending a message are each not enough alone to prove completion. For the full input/result, snapshot and recovery notes see [lifecycle-hooks.md](lifecycle-hooks.md).

## Hook locks and interrupted operations

### Which lock is it

When later commands report a lock after a command was killed (for example an interrupted `end --execute`), identify the lock from the error. While the PID is alive you are waiting for another command: let it finish and rerun; do not unlock (unless [the PID no longer belongs to betty](#a-pid-that-no-longer-belongs-to-betty)). Each error below has `details.subcode` `lock-held`, and `details.retryable` says whether a rerun of the same command can get the lock: `true` while the holder is alive, when it has just released the lock, and when the rerun reclaims or recovers the lock of a holder that has exited. `false` means that something has to be done first; the table and the hint say what.

| Error | What it is | What to do |
| --- | --- | --- |
| `BLOCKING_STATE` `A lifecycle operation still owns this workspace.` with `operationId`, `status` and `phase` in `details` | An unfinished lifecycle operation; `unknown` once its owner has exited | One without any Hook run is abandoned automatically by the next start/add-repo/`child create`/end; otherwise use `hooks operation`/`hooks abandon` below |
| `BLOCKING_STATE` `Workspace Hook execution or teardown is locked.` with `id`, `taskId`, `runId` and `pid` in `details.owner` | An operation lock (`taskId` is `operation:<slug>`), the workspace lock or a run lock | Rerun the original command: a dead-PID operation lock is always recovered, and `end`/`remove-repo`/`restore-repo` also take over a workspace lock that meets the conditions below; when `details.recovery.runIds` lists unfinished Hook runs that kept a dead owner's lock, inspect each with `hooks status`, wait for it or resolve it, and rerun (`retryable` is `true` when all of them are `queued` or `running`, so waiting is enough); if it is still refused, use `hooks unlock` below |
| `BLOCKING_STATE` `Workspace Hook lock was released while this command checked it.` with `details.owner: null` | The holder finished while the command read its lock | Rerun the command |
| `GIT_CACHE_ERROR` `Timed out waiting for lock` with `details.lockDir`, `details.owner`, `details.ownerAlive` and `details.retryable` | A repository's mirror lock | Rerun the command. `ownerAlive: true`: the holder is still cloning, fetching or running `cache gc --execute`, which can take minutes, so rerun once it has ended and do not force the lock. `ownerAlive: false`: the holder is gone or unknown, and the rerun reclaims the lock when it starts. Only if it times out on the lock again, run `betty cache unlock <repo> --json`. If that returns `removed: false` with `reason: "owner-changed"`, another command took the lock in the meantime: check the new `owner` before doing anything else (`owner: null`: the lock was already gone or is being created again; run `cache unlock` again or look at `cache/locks/<repo>.lock`). `retryable: false`: you cannot write `cache/locks/`; make it writable first |
| `BLOCKING_STATE` `Timed out waiting for the repo registry lock` | The registry lock `repos.lock` | Held for milliseconds; the next command reclaims it once its holder has exited or it is older than 30 seconds, so rerun shortly |
| `BLOCKING_STATE` `Timed out waiting for the business registry lock` / `the config lock` / `the pool config lock` | `businesses.lock` of `business add`, `config.lock` of `config set` and `init`, `pool.lock` of `pool set` (all in `<config dir>`) | As for `repos.lock`: held for milliseconds; the next command reclaims it once its holder has exited or it is older than 30 seconds, so rerun shortly |

To unlock a workspace or run lock by hand (its holder must have exited, for a dry run too), first confirm the process has stopped and inspect the task and the effects, then use the exact IDs from `details.owner` or `hooks locks`:

```bash
betty hooks locks --json
betty hooks unlock --task-id <taskId> --lock-id <id> --note "Owner stopped; workspace and effects inspected" --json
betty hooks unlock --task-id <taskId> --lock-id <id> --note "Owner stopped; workspace and effects inspected" --execute --json
```

Run one unlock per lock at a time. `--execute` reads the lock again under the claim automatic recovery uses: `Another recovery of this Hook lock is in progress.` means a rerun command is recovering that lock right now (wait, then query `hooks locks` again; a claim whose process exited or that is older than five minutes is taken over, so unlock works again by then), and `does not match the inspected lock ID` with the current owner in `details.owner` means the lock was replaced or removed after your query (query again; never unlock a new owner that is alive).

`hooks unlock` does not resolve unknown runs, kill processes, replay Hooks or finish a partly completed teardown; handle those separately.

### A PID that no longer belongs to betty

A holder that died leaves its PID in the lock, and the system may give that PID to another process later. The lock then looks held. When a lock is refused for much longer than its work can take, look at the process (`ps -o pid,lstart,args -p <pid>`; the PID is in `details.owner`, for a pool fill in `fill.pid` of `pool status`, and for a lifecycle operation in `pid` of `hooks operation <id>`): one that is no betty command, or that started after the time in the lock, is not the holder. What to do depends on the lock:

- Registry, business registry, config and pool config lock: nothing. A lock older than 30 seconds is reclaimed whatever its PID; rerun the command.
- Mirror lock: it is reclaimed after 6 hours whatever its PID. To go on sooner, run `betty cache unlock <repo> --force --json`; never for a holder that is still a betty process.
- Pool fill lock: it is taken over 6 hours after its last renewal whatever its PID. `start` and `add-repo` do not need it.
- Operation, workspace and run lock, and an unfinished lifecycle operation: with `processIdentity` in the record (Linux), another process with the PID does not count as the holder, so rerun the command, or unlock or abandon as described here. Without it, or when the record comes from another host or container, `hooks unlock` and `hooks abandon` refuse while any process has the PID. Tell the user; once that process has ended, go on in the same way.

### Automatic recovery and manual steps

Before resuming by exact ID, query interrupted Hook locks with `betty hooks locks --json` (lock ID, task ID, optional run ID and PID).

- An operation interrupted by its owner is unknown: inspect with `hooks operation <id>`, and only after confirming the process has stopped and the effects have been verified run `hooks abandon <id> --note <evidence> --execute`. It does not kill, roll back or prove success.
- A new start/add-repo/`child create`/end recovers a dead-PID `operation:<slug>` ownership lock and writes lock-resolutions evidence; live PIDs still block, and reused ones where the lock has no `processIdentity`. Only unknown operations with empty runIds in all events and no associated orphan run auto-abandon with a resolution note; any prepared/disabled run still needs `hooks abandon`.
- `end`, `remove-repo` and `restore-repo` take over a dead-owner workspace lock automatically only when the owner has exited, runId=null, and no cwd of the task (snapshot cwds included) has an unfinished Hook run; a never-dispatched `prepared` run of an operation that has already succeeded, failed or been abandoned does not count. This is distinct from zero-run operation abandonment.
- Other workspace/run lock acquisition remains manual: use `hooks unlock` with the result of `hooks locks` and the recovery steps of [lifecycle-hooks.md](lifecycle-hooks.md).
- Only actually executed lifecycle commands recover automatically; dry-run/status/plan/operation/locks observation writes no state. Missing or malformed event evidence still needs manual inspection and cannot be treated as zero runs.
