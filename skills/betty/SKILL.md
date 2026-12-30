---
name: betty
description: "Use betty to manage local multi-repo task workspaces: locate tasks, open a local task in Cursor, Codex or Claude or hand over a remote one, initialize the repo registry, create, add repositories to, remove and restore repositories of, list, resume, inspect and end tasks, find what is left on the disk or damaged in the agent root, and check lifecycle Hooks plus AGENTS.md, current-task and the manifest."
metadata:
  version: "0.4.0"
---

# Betty Guide

This file is everything to read before the first command: the principles, the JSON envelope and exit codes, and the everyday loop (find a task, create it and add repositories, keep records inside it, check its health, close it out). For anything else, read only the file that the [When to read what](#when-to-read-what) table at the end names; each reference stands on its own.

## Principles

- Use Node 22+. Every command and Hook mode shares that minimum; Node 20 and older are not supported, and the CLI never installs a runtime. On a lower version every command (`--version` and `--help` included) ends at once with exit code 1 and `NODE_UNSUPPORTED`, does nothing and schedules no background update: switch to Node 22+ and rerun the same command, without changing its arguments.
- `betty` creates isolated multi-repo task workspaces under `~/betty`. Full checkouts default to, and mainly use, mirror-backed Git worktrees. Checkout types beyond `full` come from plugins (`betty plugins list --json`). `dangerously-cursor-source` is an explicitly enabled, Cursor-only exception that is deprecated: do not choose it for new tasks on your own (what to do when a result carries its `warning` is in [setup-and-config.md](references/setup-and-config.md#root-configuration-and-backends)).
- Prefer JSON: `betty --json <command>`, or `--json` at the end of the command.
- Use the absolute paths and branch names that results, `AGENTS.md` and the manifest give you; never build them from a task name or a registered repository name.
- Do not hand-edit an active task's manifest in place of a lifecycle command, and do not rely on a workspace command-forwarding layer, aliases or source paths.
- Preview before changing state: pass `--dry-run` to `start`, `add-repo`, `remove-repo`, `restore-repo`, `child create`, `open` and `gc`; `end`, `prompt sync`, `archive prune`, `pool prune`, `hooks prune` and `cache gc` only preview until you add `--execute`.
- Ask the user before `remove-repo --force`, `end --archive-untracked`, `end --archive-unpushed`, `archive prune --execute` (and once more, on its own, before `--delete-protected`), `gc`, `cache gc --execute`, `pool set`, `pool prune`, a foreground `pool fill`, `prompt sync --execute`, or a change to the root configuration (backend, `checkout-workers`).

If the CLI is not installed:

```bash
npm install -g --allow-scripts=@reunion-labs/betty @reunion-labs/betty
betty --version
```

A global install also installs the bundled Skill, and by default later normal invocations update the CLI and the Skill together to newer stable releases of the same major version in the background. When such an update causes trouble, `betty update rollback --json` goes back to the version before it and turns automatic updates off: read the steps first. Installation, updates, going back, version checks and Skill recovery are in [installation-and-updates.md](references/installation-and-updates.md).

## JSON envelope and exit codes

Success prints `{"ok": true, "command": "<command>", "data": {...}}` to stdout. Failure prints `{"ok": false, "command": "<command>", "error": {"code": ..., "message": ..., "hint": ..., "details": {...}}}` to stderr; an absent `hint` or `details` is omitted. Read `error.code` first, then act on `error.hint` and `error.details`; do not guess the cause or retry blindly. A command in backticks in a hint carries every argument it needs and can be run as printed; only a placeholder in angle brackets needs a value. Hints do not repeat global options: if you passed `--root`, pass it again.

When you only need the verdict of a doctor report, add the global `--brief` (`betty --json --brief <command>`). The results of `start`, `add-repo`, `child create`, `remove-repo`, `restore-repo` and `doctor`, and their error details, then begin with `brief: true`: each doctor report keeps its `summary` and only the checks that did not pass, the task block gives `personalPromptChars` instead of the personal prompt text (and `instructionsChars` instead of the instructions of the task, when it has any), and `doctor --repair` returns its assessment once. Leave the flag out when you need the passing checks or the prompt text; a command that changes the task logs its full result in `context/runs/` either way.

| Exit | `error.code` | What to do |
| ---: | --- | --- |
| 0 | — | Success. Some commands still need their per-item results read: the run `status` in `hooks wait` and in `hooks` of `status` (a failed Hook also exits 0), `data.repos[].status` of `pool fill`, `summary.localFailed`/`summary.mirrorFailed` of `repo pull`, `maintenanceError` of `end` |
| 1 | `VALIDATION_ERROR` | Invalid input or a request incompatible with the existing task; change the request as the hint says. A usage error (unknown command or option, missing argument or required option, an argument more than the command takes) carries `details.commanderCode` and a hint naming the command's `--help`: read that help and fix the command line. `doctor` also returns it when a check fails, with the checks in `details`; how to read them is in [Status, health checks and recovery](#status-health-checks-and-recovery) |
| 1 | `NODE_UNSUPPORTED` | See the Node 22+ principle above |
| 1 | `DEPS_REMOVED` | The automatic dependency commands and `--deps auto\|force` are gone; install dependencies with an explicit Hook ([hooks.md](references/hooks.md)) |
| 1 | `UPDATE_FAILED` | An explicit update or `update rollback` failed; read `error.details.result` ([installation-and-updates.md](references/installation-and-updates.md)) |
| 1 / 2 | `REMOTE_UNSUPPORTED` / `REMOTE_NEEDS_USER_ACTION` | A remote open is unsupported or needs the user ([remote-open.md](references/remote-open.md)) |
| 2 | `BLOCKING_STATE` | The task state must be resolved first (uncommitted changes, unpushed commits, a held lock, a busy parent task); read `details` and do not work around it. For a lock left by a killed command, rerunning the same lifecycle command recovers a lock whose holder has exited; if it is still refused, identify the lock as [hooks.md](references/hooks.md#which-lock-is-it) says. With `details.signal`, the command was interrupted during a before Hook and changed nothing else: run it again ([hooks.md](references/hooks.md#errors-interruptions-and-retries)) |
| 3 | `CONFIG_ERROR` | Configuration, registry, manifest or task identity is wrong; `details.filePath` (or `details.configPath`) names the file to fix, `details.issues` the fields of a schema error, and `details.line` and `details.column` the position of a YAML syntax error in `repos.yaml`, `businesses.yaml`, `config.yaml`, `pool.yaml` or a manifest (exit 3, not 5). A plugin that fails to load makes every command except `plugins list`, `doctor` and `update` return it ([setup-and-config.md](references/setup-and-config.md#plugins)) |
| 4 | `GIT_CACHE_ERROR` | A mirror, mirror lock or Git failure. A Git command that fails (for example a network or permission error while fetching) returns it. The `hint` is what Git printed, after one short sentence when the failure is a refused access (check the SSH key or token), a missing remote ref (check `--base-ref`) or a dropped connection (run the same command again). `details` has `command`, `args`, `status` and the last 16 KiB of `stdout` and `stderr` (`stdoutTruncated` or `stderrTruncated` is true when cut). A failed `main`/`master` base fetch adds `details.alternate`, the fallback's result. `cache gc --execute` with a failed mirror is the exception: `details` holds its whole result, see [setup-and-config.md](references/setup-and-config.md). Fix the cause and rerun the same command. A mirror lock timeout is covered in [hooks.md](references/hooks.md#which-lock-is-it) |
| 5 | `UNEXPECTED_ERROR` | An unclassified failure; keep the full output and report it to the user |
| 6 | `HOOK_CONFIRMATION_REQUIRED` | A before event has prompts handed to the caller: perform `error.details.prompts`, then rerun the same command with `--confirm <details.token>` ([hooks.md](references/hooks.md#prompt-hook-caller-protocol)) |

`error.details.subcode`, when present, says which failure it is without parsing `message`, and `error.details.retryable` whether the same command, run again unchanged a little later, may succeed. When `retryable` is `true`, wait and rerun it; when it is `false`, change something first; when it is absent, the CLI cannot tell (a Git or network failure, for example), so go by the hint. New values may appear: treat an unknown one as absent.

`warnings`, next to `data` or `error`, is there when a file that the command read has keys which this version does not know. They were ignored, and the command did its work without them: `unknownKeys` names them and `filePath` the file. Look whether one is misspelled before you run the next command: it can be meant to turn something off or to limit it, and until it is corrected the default applies. Tell the user, and correct it only after that. (A misspelled `hooks`, `enabled` or `args`, whose default would run what the file turns off or drop what it guards, is not ignored: the file is refused with `unknown-key`.) Otherwise a newer version wrote it: leave it where it is, and suggest an upgrade. The CLI keeps such keys when it writes the file. An entry with `otherFiles` stands for that many more files as well. Without `--json` the same is a line on stderr that begins with `warning: `.

`data` is an array for some commands and an object for others, and names such as `repos` and `hooks` do not have the same shape everywhere. Before you write a `jq` filter, look in [json-shapes.md](references/json-shapes.md), which also has filters for `ls`, `status`, `hooks status`, `doctor` and `end`.

| `details.subcode` | What to do |
| --- | --- |
| `task-not-found` | No active or ended task has this name; look it up with `ls --match <text>` |
| `task-archived` | The task has ended. Read its files in `details.archived[].archiveRoot` (newest first), or run `archive show` as the hint says; do not recreate it only to read them |
| `task-ambiguous` | Pass one of the directory names in `details.matches` |
| `lock-held` | `retryable: true`: wait and rerun the same command instead of unlocking; the holder ends, or the rerun recovers its lock. If the lock is still refused after a long wait, check whether the PID in `details.owner` still belongs to a betty process; if it does not, follow [hooks.md](references/hooks.md#a-pid-that-no-longer-belongs-to-betty). `false`: a rerun cannot get the lock; do what the hint says first ([hooks.md](references/hooks.md#which-lock-is-it)) |
| `hook-running` | `retryable: true`: wait for the runs (`hooks wait --task <task>`), then rerun. `false`: at least one run has to be inspected and resolved first ([hooks.md](references/hooks.md)) |
| `unknown-command`, `unknown-option` | Use a name from `details.suggestions` if one fits, else read the `--help` that the hint names |
| `unsupported-file-version` | A newer version wrote the file (`details.fileVersion` against `details.supportedVersion`): do not edit it, upgrade the CLI |
| `unknown-key` | The file has another mistake (`details.issues`), and also keys that this version does not know (`details.unknownKeys`): a misspelled one is often the reason, so correct it; one that a newer version wrote can stay. Or this version has the key only in an entry of another kind, or the key looks like a misspelled `hooks`, `enabled` or `args`, as the hint then says: tell the user, and write the right key; for `disabled` or `disable`, also turn the value around. For `remote_targets` or `remote_apps` in a `launch.yaml` with `schema_version: 1`, set `schema_version` to 2 |

## Finding a task

```bash
betty ls --match <text> --fields name,slug,workspaceName,root --json
betty ls --limit 10 --json
betty ls --json
betty locate <task> --json
```

Narrow the list instead of reading all of it when there are many tasks. The options can be combined; they filter, then cut, then select fields:

- `--match <text>`: the text is in the directory name, slug or workspace name, in any case.
- `--parent <task>`: the direct child tasks of an active task. For an ended task it normally fails with `task-archived`, because children end before their parent. A child whose manifest cannot be read is missing here without a sign: `children` of `end <task> --dry-run` has it, and so has `ls` without `--parent`, as an item with an `error`.
- `--limit <n>`: the n newest tasks, newest first. Exactly n entries can mean that there are more.
- `--fields <a,b,c>`: only these fields. Besides the ones below it takes `repos` (`name`, `path`, `taskBranch`, `baseRef`, `checkout`, `readOnly`), `businesses` (names, `[]` when there is none), `realPath` and `lastActivityAt` (the newest of the creation and the changes of `context/current-task.md` and the files in `context/notes/`; it does not see code changes, other files in `context/` or the work of child tasks, so a parent that coordinates several children can look untouched for a long time, and an old time alone does not make a task safe to end).

Each `ls` item contains `name`, `id`, `slug`, `workspaceName`, `workspaceFile`, `workspacePath`, `root`, `createdAt`, `repoCount`, and child tasks additionally carry `parentId`. A task whose manifest cannot be read is listed as `{ name, root, error }` instead (`error.code` `CONFIG_ERROR`, `error.details.filePath` the file to fix), and `ls` still succeeds, so check every item for `error` rather than relying on the exit code; `--fields` never shortens such an item. A zero-repo task has `repoCount` 0, its `status` returns `repos: {}`, and `doctor` runs only the task structure and entry-file checks. `locate` resolves one active task to its canonical paths, read-only.

The `<task>` argument of a command can be the task directory name, the absolute task root, or the manifest's `slug` or `id`; exact matches win, a substring of the directory name is tried last, and more than one match is a `CONFIG_ERROR`. `locate` and `ls --parent` accept only an exact directory name, `id` or `slug`, and no path.

For a task that has ended, or an old link into `tasks/` that no longer opens, use `betty archive show <id, slug, old directory name or old path> --json`: `archiveRoot` is where the task is now, and `file.archivedPath` where the file of the link is. `betty archive ls --match <text> --json` searches the ended tasks ([closeout.md](references/closeout.md#ended-tasks)).

After entering the task root, read in order `AGENTS.md`, `context/current-task.md`, `context/manifest.yaml`. When the user asks to open the workspace (Codex, Cursor, Claude or a terminal), first read the opening reference that the table at the end names and decide local versus remote by its rules; do not try a GUI launch command directly.

## Creating or resuming a task

```bash
betty start investigate \
  --repo repo-a \
  --base-ref repo-a=release/2026-07 \
  --workspace-name "Investigate a production issue" \
  --goal "Locate and verify the root cause" \
  --success-criteria "Code and runtime evidence agree" \
  --expected-output "Conclusion, evidence, verification commands" \
  --json
betty start fix-webapp --business-repo webapp/api --json
betty start fix-webapp --business-all webapp --json
```

- `--repo` gives a full checkout; selecting through a business uses the full or plugin-provided strategy in the registry.
- Give an ASCII slug and put a name in another language in `--workspace-name`: a slug with nothing ASCII left becomes `task-<8 hex digits>` (the rule is in [task-creation.md](references/task-creation.md#the-slug)).
- What the user wants in every task from now on goes into the personal prompt (`prompt set`), and what they want in this task only into `start --instructions <text>` or `--instructions-file <path>`: both become rules in `AGENTS.md`. Existing tasks get a changed prompt with `prompt sync` ([setup-and-config.md](references/setup-and-config.md#personal-prompt)).
- The same slug resumes only when the repository set, checkout type, backend, business ownership, source, base reference and task branch are all compatible. Create a new slug when you need a different topology.
- When `start` reports `resumed: true`, read `resumedHint` if the result has it: the name you gave is not the slug of the task that was resumed, only gives the same slug, and may not be the name that task was created with. If that is not the task you meant, start a new one under a name with a different slug, with the command the hint prints (see [task-creation.md](references/task-creation.md#the-slug)).
- Every repository of a new task is on the same task branch, `task/<slug>/<id>`, whether it came from `start`, `add-repo` or `child create`. A task created by an earlier version keeps its per-repository `task/<slug>/<repo>/<id>` branches: commands use the branch recorded in `context/manifest.yaml`, never rename it, and resume accepts both forms; a repository added to such a task later gets `task/<slug>/<id>`. Read the branch from the manifest or the `Task Branch` line of `AGENTS.md` rather than building it.
- Giving no repository selection (`--repo`, `--business-repo`, `--business-all`) creates a zero-repo task, for work that only changes a prompt, configuration and the like; keep drafts in the task root or `context/`, and add the first repository with `add-repo` when code needs to change (not to a task whose slug has two dots in a row: see [task-creation.md](references/task-creation.md#the-slug)).
- When `start` fails, look for `details.taskRoot` first. If it is there, the directory of the worktree or plugin-checkout task was kept (it failed after the entry files were written, for example on a network error while fetching the mirror or creating a checkout): fix the cause and rerun `start` with the same slug and repositories to continue, or `end` it if it is no longer needed. Without it, fix the cause and rerun the same `start`.
- A repository with a pre-warmed pool may claim a pool entry, and `worktreePool` in the result says what happened; a fallback has already completed as an ordinary checkout and needs no rerun.
- `start`/`add-repo` install no dependencies (the result says `dependencies.readiness=unverified`); an async install Hook that a repository configures keeps running after the command returns. The result then has `hooksWaitCommand`: run it before building or testing, with your global options such as `--root` and, for a long install, `--timeout 1800` added (`betty hooks wait --task <task> --timeout 1800 --json`). A `start` that resumes the task in a later session has the field too while such a Hook still runs, so check it there as well. Do not poll in a loop of your own. Exit 0 only means that no run is queued or running any more; read `status` of each entry in `data.runs`: only `succeeded` means the script succeeded (it still does not prove the dependencies are ready). For any other status, look at `hooks status <run-id> --json` and tell the user; retries are in [hooks.md](references/hooks.md#errors-interruptions-and-retries). A wait that times out exits 2 (`BLOCKING_STATE`) and does not cancel the Hook. Wait only after the `start` or `add-repo` has returned, also one of another session: before that, the wait can return while later Hooks are still `prepared`.
- The details of zero-repo tasks, the state a failed `start` leaves, `--base-ref <repo>=<commit>`, `--seed-path`, `--no-refresh-local`, repository paths and the rebuild rules on resume are in [task-creation.md](references/task-creation.md).

## Adding repositories to an existing task

```bash
betty add-repo <task> --repo repo-b --json
betty add-repo <task> --business-all webapp --json
betty add-repo <task> --repo repo-c --repo-backend worktree --json
```

It creates only the repositories newly selected this time, reuses the task slug/id, keeps `context/current-task.md`, and regenerates `AGENTS.md`, `CLAUDE.md`, the Cursor rules and the `.code-workspace`. An existing repository must be compatible with the request. This is also how you add the first repo to a zero-repo task: the task identity, `context/` content and task-root artifacts are all kept, only the newly selected repo is checked out/refreshed, and other registered repos are not touched; after the first repo is added the task runs the ordinary lifecycle with repos (including that repo's `workspace.repos.added` Repo Hook). A zero-repo task whose slug has two dots in a row cannot take a repo: `add-repo` fails with `CONFIG_ERROR` before it changes anything; create the task again under another name with its repos. A child task cannot add repositories (`VALIDATION_ERROR`); when another repo is needed, create another child task from the parent task. When the result carries `restorePointHints`, the repository was removed earlier with `remove-repo` and `add-repo` made a new checkout; to get the old one back see [remove-restore.md](references/remove-restore.md). Rerunning an interrupted or failed `add-repo`, and the doctor error every later `add-repo` gives until then (`details.incompleteRepos` and a hint with the two ways out), are covered in [task-creation.md](references/task-creation.md#resume-and-rebuild).

## Working inside a workspace

All business commands use the concrete cwd recorded in Active Repositories; do not assemble paths from a repository's registered name:

```bash
git -C <concrete-path-from-Active-Repositories> status --short
pnpm -C <concrete-path-from-Active-Repositories> test
```

Do not run a repository's install, build, test, lint, commit or push directly in the task root: it is not a repository. Work in each repo's `Path`. For a task-local repo (a worktree or a plugin-provided checkout), `Path` is relative to the task root, and `Source` and `Local Path` name the registered source the checkout was created from, outside the task, so do not edit, build or commit there; a `dangerously-cursor-source` repo is that source checkout, and its absolute `Path` is where you work. A repo marked `Read Only: true` is for reading: do not edit, commit or push in it. Before changing a repository, read its own `AGENTS.md` or contributor guide, and develop following its flow. For a plugin-provided checkout, update Git or the checkout scope with the tools that plugin documents.

The generated `AGENTS.md` contains a Record Keeping section that only fixes where records go and what shape they take, and does not prescribe how to work:

- `context/current-task.md` is the current state: when facts change, rewrite the corresponding section in place, do not append "Latest ..." sections, and keep the length readable in one pass (about 200 lines).
- History goes in `context/notes/log.md`, one event per line, with a date.
- Conclusions such as designs, investigation reports and Review go in `context/notes/<topic>.md`.
- Record every check (cross-repo validation and ordering included) as one row of the `context/notes/validation.md` table: what was checked, how, the result, the evidence path; a new task is created with the header.
- Raw output such as JSON, logs, stderr and screenshots goes in `context/evidence/<YYYYMMDD>-<topic>/`, linked from the conclusion.
- `context/runs/` is written by betty, and Agents put no files in it. Only commands that change the task (start, add-repo, remove-repo, restore-repo, `child create` (written into the new child task), `child return` (written into the parent task), `doctor --repair --execute`, `end --execute`, acceptance create/run) keep a log and append a line to `context/runs/index.jsonl`; status, doctor without `--repair --execute`, end without `--execute`, locate, open, dry runs, the removed deps commands and the hooks commands (recorded in `<agent-root>/hook-runs`) write none.
- Files of integrations such as bot orchestrators go in `context/<integration>/`.

New tasks no longer generate `context/notes/plan.md`. After the generated wording is upgraded, derived files such as `AGENTS.md` of existing tasks show as `repairable`, so an ordinary `doctor` returns `VALIDATION_ERROR`; run `betty doctor <task> --repair --execute --json` to refresh, and `add-repo` or a resuming `start` also refreshes.

The common-dir of a worktree repo is the manifest `cache` mirror. While a task is active, do not delete, prune or rebuild that mirror by hand. The `origin` of each worktree points at the authoritative remote; the local source repo is used only to speed up creation. When an origin mismatch is reported, do not edit the manifest or the remote, or delete a `url.<base>.insteadOf` rule, to get around it; read [task-creation.md](references/task-creation.md#origin-checks) first.

## Status, health checks and recovery

```bash
betty status <task> --json
betty doctor <task> --json
betty doctor <task> --repair --dry-run --json
betty doctor <task> --repair --execute --json
betty hooks status --task-id <manifest-task-id> --json
betty doctor --json
```

`status` outputs physical/logical paths, branch, HEAD, uncommitted state, origin, source, `materialization`, checkout type, business, runtime information (including the value a checkout provider reports) and the latest fetch. `delivery` of a repo has two numbers of commits: `commits` since the task began, and `unpushed`, as many as the `end` dry run lists. They say whether a task moves on, not whether it is done or merged. They are as of the last fetch, and `null` means not known, not 0; with an `error` that has `branches`, these cannot be read, and `end` refuses the repo for them: its dry run has the commands to mend them. Without an `error`, the repository is often shallow (`git rev-parse --is-shallow-repository` says `true`): run `git fetch --unshallow` in the checkout, which helps if `origin` has the whole history, then ask again. Its `hooks` counts the Hook runs of the task by status and lists the newest 20 (`repo`, `hookId`, `status`, `error`, `exitCode`, log paths, `retryOf`), so a failed install shows there; the exit code stays 0. A failed run stays in the list after a retry: when another run has its id in `retryOf`, go by the last attempt. An `error` in `hooks` means that the runs are not known, not that no Hook ran: a record could not be read, the task is in another agent root and the command needs its `--root`, or the task has ended and the `hooks status --task-id` command in the text lists them.

Each `doctor` check contains `state: pass | drift | repairable | error` and a `category`, and the aggregate result contains the strict `ok`, `health` and `operational`. As soon as one check is not `pass`, an ordinary `doctor` (and a repair that is still not strictly OK after execute) returns `VALIDATION_ERROR` with the full result in `error.details`; a repair dry run only shows the plan and returns success. Act on the `state` of each check that is not `pass`:

- `drift`: most often a repository with uncommitted changes (`dirty`, untracked files included), one that is not on its task branch (`branch`), or a baseline that is no longer an ancestor of HEAD (`base-ancestor`). Uncommitted changes are the normal state while work is in progress: with `operational: true` the workspace is usable as it is, and `--repair` does not touch these checks and does not need to. When every failing check is drift, the error's hint says exactly that, also after an execute that left only drift (which still exits 1). When the other failing checks of a plain `doctor` are all core checks that `--repair` fixes (each carries a `repairAction`), the hint names the two repair commands and says that the drift needs no repair; otherwise, for example with an `error` check, the hint asks you to inspect the checks.
- `repairable`: limited to the derived AGENTS/CLAUDE/Cursor/workspace files, worktree hooks and a definite in-task origin; look at the plan with `--repair --dry-run` and fix with `--repair --execute`. A repair does not modify branches, baselines, business files, the manifest, the source-repo checkout or an intermediate Git state.
- `error`: a structural problem, such as a missing repository or Git directory, a merge or rebase in progress, a worktree that became bare or whose common-dir is not the recorded mirror, an `error` from a check that a checkout provider adds, a checkout provider that is not loaded (category `plugins`), or a source checkout that is not at its recorded source path; `operational` is then `false`, so deal with that check before you go on.

A failing check without a `repairAction` carries a `hint` with what to do, written for this task: for example the `add-repo` command that recreates a missing checkout, the resumed `start` that replaces a broken one, or that drift needs no repair. Follow it rather than working the recovery out yourself.

When resuming a task and an unhealthy worktree is found, it is first moved into the task quarantine (`quarantine/`) and then rebuilt from the mirror and origin. The quarantine is never deleted automatically and blocks `end`; inspect and export what needs to be kept first. The result's `quarantined` (or `details.quarantined` of a failed run) names each moved checkout, see [task-creation.md](references/task-creation.md#resume-and-rebuild).

`hooks status --task-id` takes the task id from the manifest (the generated `AGENTS.md` prints the exact command); `hooks status --task <task>` takes any task selector of an active task. `--status failed` and `--limit 5` narrow a list. Planning, waiting for, retrying and unlocking Hooks are covered in [hooks.md](references/hooks.md).

### The agent root as a whole

When the user asks whether something is left on the disk, or whether the agent root is in order, run `betty doctor --json` without a task. It only reads, and exits 0 whatever it finds: read `count` of `leftovers` (what ended tasks and an interrupted `archive prune` left), `withoutManifest` (directories in `tasks/` that no other command shows) and `brokenManifests`. `count: null` with an `error` means that it could not look, not that there is nothing.

Show the user the items before you clean up anything, and run only what they agree to. `nextCommand` of an item is ready to run; it deletes only what `gc` deletes anyway and empty directories, and otherwise only looks. A leftover whose `since` is a few minutes ago is most likely still being deleted, so leave it. A directory without a manifest that is not empty may be somebody's work: list its files, tell the user what they are, and let the user decide. More in [closeout.md](references/closeout.md#what-is-left-on-the-disk).

## Closeout

```bash
betty end <task> --dry-run --json
betty end <task> --execute --json
```

Dry-run first, resolve every block, then execute; the blocks, the classification rules and the result fields are in [closeout.md](references/closeout.md). Nothing has to run before it, neither `status` nor `doctor`: the dry run itself checks each repo for uncommitted changes, untracked files and unpushed commits (as of the last fetch).

- The dry run sorts files into `block`, `archive` and `delete`, and lists in `unpushed` the commits of worktree and plugin-provided checkout repos that no remote-tracking branch or baseline commit contains. Tracked-file changes, Git read failures, uncommitted changes of a source repo, ignored directories that the dry run needs to check but cannot read fully, or a non-empty quarantine all block; so do stash entries of a plugin-provided standalone clone, also when Git cannot read all of them (`<unreadable-stash>`), and initialized submodules and branches whose commit cannot be read or that were lost while their log was not (`<unreadable-branches>`) of any worktree or clone, whose `errors` hint gives the commands that keep or clear them.
- `archive` holds the files that execution keeps under `archive/<task-id>/`: every untracked file that is not ignored, also under build-output names such as `dist/` or `build/` (only dependency installs and caches such as `node_modules/` or `.venv/` go to `delete`), and an ignored file only when it matches a protected pattern (such as `.env*`, `*.local`, `*.patch`, keys and certificates, `notes*`); other ignored files are deleted with the task.
- When the task still has active child tasks, `children` of the dry run lists them (`hasBlock: true`) and `--execute` refuses with `BLOCKING_STATE`: end the child tasks one by one first. An entry with `error` instead of `id` is a child whose manifest cannot be read: do what `childrenHint` says, and ask the user before you move anything ([child-tasks.md](references/child-tasks.md#a-child-whose-manifest-cannot-be-read)).
- `unreadableManifests` in the dry run names other tasks whose manifest cannot be read. One of them may still be a child, which its file does not show, and `end` does not stop for it: look at them before `--execute` ([closeout.md](references/closeout.md#notices-that-do-not-block)). `contextSize` says how much `context/` adds to the archive.
- When `archive` is not empty (`requiresArchiveUntracked: true`), get the user's confirmation first, then run `betty end <task> --execute --archive-untracked --json`.
- `end` deletes the task branch, and when `unpushed` is non-empty (`requiresArchiveUnpushed: true`) it refuses `--execute`. It checks the task branch and the current `HEAD`, and for a plugin-provided standalone clone, which is deleted whole, every local branch; `unpushedBranches` names the other branches that hold such commits. Prefer pushing those commits; when they are listed even though pushed, first run `git fetch origin` in that repository and dry-run again. Run `betty end <task> --execute --archive-unpushed --json` only when the user confirms they merely need to be kept; when both kinds must be kept, give both flags in one command.

After `end --execute` was interrupted or failed, rerun `end <task> --dry-run --json` to see the blocks, then rerun `--execute`: `end --execute` recovers a lock whose holder has exited when no Hook run is unfinished (a never-dispatched `prepared` run of an operation that already ended does not count; a dry run recovers nothing). When the dry run reports `executeBlockers` (a leftover `archive/<task-id>/` or staging directory), or `--execute` reports `details.staging`, an existing `archive/<task-id>/` or a lock again, follow [closeout.md](references/closeout.md#what-happens-when-execution-fails). `betty gc --json` leaves every staging directory that still holds protected files or whose task is locked (it lists them in `skipped`); `betty gc --delete-protected --json` deletes those that hold protected files, of every task, so ask the user before running it, and run `betty gc --dry-run --json` first: it removes nothing, and `--delete-protected` may run only once the files of every entry with `holdsProtectedFiles: true` have been copied back.

## When to read what

| When | Read |
| --- | --- |
| The user asks to open a task in Codex, Cursor, Claude or another graphical client; you must decide whether the task is local or remote for that client or hand off; the user asks for `open --ide cursor` (deprecated) | [references/open-workspace.md](references/open-workspace.md) |
| The user asks for `betty open` in a terminal, which is deprecated (`open --agent`/`--terminal`/`--mode`, cmux, plugin launchers, `launch.yaml`, `custom_terminals`). For any other request to work in a task, use the `taskRoot` of `betty locate <task> --json` with an ordinary terminal or editor | [references/open-terminal.md](references/open-terminal.md) |
| The user asks for `open --target --app`, which is deprecated: the Agent runs on the user's local graphical client and opens a remote task over SSH, or handles its errors | [references/remote-open.md](references/remote-open.md) |
| `init`, the repository registry (`repo add`/`repo scan`/`repo ls`/`repo show`/`repo pull`), root configuration and backends, `checkout-workers`, mirror maintenance (`cache gc`), business configuration, the personal prompt, plugins | [references/setup-and-config.md](references/setup-and-config.md) |
| Zero-repo task details, the state a failed `start` leaves, commit baselines, `--seed-path`, local refresh, repository paths and the manifest, origin mismatch reports, resume and `add-repo` reruns | [references/task-creation.md](references/task-creation.md) |
| The pre-warmed worktree pool (`pool` commands, `worktreePool` in results) | [references/worktree-pool.md](references/worktree-pool.md) |
| Taking a repository out of a task or restoring it (`remove-repo`, `restore-repo`, `restorePointHints`) | [references/remove-restore.md](references/remove-restore.md) |
| Parent and child tasks (`child create`, `child status`, `child return`) | [references/child-tasks.md](references/child-tasks.md) |
| Configuring or debugging lifecycle Hooks, the `hooks` commands, a failed Hook run or a retry, exit code 6 and `--hook-executor caller`; a command that reports a held lock (operation, workspace or mirror lock) or an interrupted operation | [references/hooks.md](references/hooks.md); the full contract is [references/lifecycle-hooks.md](references/lifecycle-hooks.md) |
| Judging whether the Hooks of a repository may run: who can change them, which environment and files they reach, how to look at them first and turn them off | [references/hook-security.md](references/hook-security.md) |
| Writing a dependency install, event recording, session recycle or Agent prompt Hook for a repository: ready-to-adapt examples and common pitfalls | [references/hook-examples/README.md](references/hook-examples/README.md) |
| Finding an ended task or a file of it, deleting archives, closeout classification and block details, `neverCreated`, `__task-files__`, archives and bundles, recovery after a failed or interrupted `end`, `--reclaim-sync`, what is left on the disk | [references/closeout.md](references/closeout.md) |
| Installing, refreshing or troubleshooting the CLI and the Skill, the `update` commands, confirming the actual version, rolling back to an older version | [references/installation-and-updates.md](references/installation-and-updates.md) |
| Multi-repo development: the task root cannot discover repository Skills and repository `AGENTS.md`, so start one tmux-hosted native session per repository | [references/repo-session-examples/README.md](references/repo-session-examples/README.md) |
| The user writes a tool that builds on betty, such as a bot or an assistant: which commands and fields to use, its own Hook file in `hooks.d/`, and what not to touch | [The guide](https://github.com/reunion-labs/betty/blob/main/docs/integrating.md) with a runnable example, in the Betty repository; its Hook file is also in [references/hooks.md](references/hooks.md#where-configuration-lives) |
| Parsing `--json` output with `jq` or a script: array or object, field names, where the schemas are, ready filters | [references/json-shapes.md](references/json-shapes.md) |
| Creating or running the built-in acceptance samples | [references/acceptance.md](references/acceptance.md) |
