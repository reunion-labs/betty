# Shapes of the `--json` results

Read this file when you parse the output of a command with `jq` or a script and do not know whether `data` is an array or an object, or what a field is called. It lists the top-level fields and the places where a guess usually goes wrong; what a field means is in the reference of its command. The envelope (`ok`, `command`, `data`, `error`, sometimes `warnings`), the exit codes and `error.details.subcode` are in [SKILL.md](../SKILL.md#json-envelope-and-exit-codes).

Look at the shape before you write a filter:

```bash
betty <command> --json | jq '.data | type, (if type == "array" then .[0] // {} else . end | keys)'
```

## Where the schemas are

The npm package has a JSON Schema for each file named in the tables below, in its directory `docs/json-schemas/`. They are not in the directory of this Skill. For an npm installation, `data.executionRoot` of `betty update status --json` is the root of the package that runs. A CLI that runs from a source checkout does not have this field (`supported` is `false`): `docs/json-schemas/` is then in the root of that repository, which you have to find yourself. The schemas also describe the files that commands leave behind: `command-result` for `command-result.json` in `context/runs/`, `run-index-entry` and `archive-index-entry` for the lines of the two `index.jsonl` files, and `end-record` for `archive/<task-id>/end-record.json`.

## Where a guess goes wrong

- **Arrays.** `data` of `ls`, `repo ls`, `business ls` and `cache inspect` is the array itself, without a key such as `tasks` or `repos` around it. All other commands in this file give an object.
- **Failures.** A command that fails prints nothing on stdout; its JSON is on stderr, so `2>/dev/null` throws the reason away. `doctor <task>` fails (exit 1) when a check does not pass: the report is then in `error.details` and not in `data`.
- **The directory of a task** is `root` in `ls`, in `parent` and `child` of `child create`, `child status` and `child return`, and in `children` of `end --dry-run`. It is `taskRoot` in `locate`, `start`, `add-repo`, `child create`, `remove-repo` and `restore-repo`. `status`, `doctor` and `end --dry-run` do not give it: use `locate`. After `end --execute` it is gone, and `archiveRoot` is what is left.
- **`repos`** is an object with the repository names as keys in `status`, `child status` and `business show`. It is an array of names in `start`, `add-repo`, `remove-repo`, `restore-repo` and the items of `business ls`, and an array of objects in `child create`, `repo pull` and the `pool` commands (the name is in `repo`) and in `ls --fields repos` (the name is in `name`).
- **`hooks`** is an array with one entry per event in `start`, `add-repo`, `child create` and `end --execute`, and the runs are in `hooks[].runs[]`. In the dry runs of the first three it is an array of planned Hooks, without runs. In `end --dry-run` it is `{ before, after, failure }`, each an array of planned Hooks. In `status` it is `{ counts, runs, truncated, readiness }`, with `error` when the runs are not known. In `repo ls` and `repo show` it is the switch of the repository, a boolean.
- **A Hook run** has the name of its repository in `repo` when it is in `hooks` of a lifecycle result or of `status`. In `hooks status` and `hooks wait` you get the whole record, where `repo` is an object with the name in `repo.name`. Both are `null` for a global Hook. One of an integration (`hooks.d/`) also has `configPath` in the short form, because two integrations can use the same `hookId`; the whole record always has it. A run that failed does not make these commands fail: read its `status`.
- **One run or a list.** `hooks status <run-id>` and `hooks wait <run-id>` give the run itself. With `--task` or `--task-id` they give `runs`, and `total` only with `--limit`. `--task-id` takes nothing but the `id` of the task: with a slug or a directory name, `runs` is `[]` although Hooks ran. For an active task, `resolvedTaskId` and `warning` in the result say so; for an ended one, nothing does.
- **Branches.** `branch` in `status` is the branch that is checked out now, `""` for a detached `HEAD`. The branch of the task is `taskBranch` in `ls --fields repos` and in `child create`. `head` in `status` is abbreviated, and in `child status` it is the full id.
- **`dirty`** in `status` has the lines of `git status --porcelain`, one per changed file or untracked directory, and is `[]` for a clean checkout. The first two characters are the staged and the unstaged state, and either can be a space (` M a.txt` is not staged, `M  a.txt` is), so do not trim an entry. The path starts at the fourth character, but a rename has two paths (`old -> new`) and Git quotes unusual names: ask Git when you need the paths.
- **The task block** (`task`) has `workspace_name` and `created_at`, as in the manifest. `ls` has `workspaceName` and `createdAt`, and `task` of `locate` has `workspaceName`.
- **An item of `ls` can be `{ name, root, error }`**, for a task whose manifest cannot be read, whatever `--fields` names. Leave out items with `error` before you use `id` or `slug`.
- **`plan` of `end`** has the repository names as keys, and also `__task-files__` for files in the task root and `__quarantine__`. An entry of `block` can be a marker such as `<stash-entries>` instead of a path; the reason and the commands to run are in `errors` of the same key.
- **`dryRun`** is `true` in every dry run. After the real run it is `false` in some results and absent in others, so test for `== true`.
- **`hooksWaitCommand`** of `start`, `add-repo` and `child create` is there only while a Hook of the task is queued or running. It is a whole command, not a run ID.

## Results that are arrays

"Always" are the fields that every item has, "Sometimes" those that depend on the item.

| Command | Schema | Always | Sometimes |
| --- | --- | --- | --- |
| `ls` | `list-result` | `name`, `id`, `slug`, `workspaceName`, `workspaceFile`, `workspacePath`, `root`, `createdAt`, `repoCount` | `parentId` |
| `repo ls` | `repo-list-result` | `repo`, `git_url`, `local_path`, `source_preference`, `base_ref`, `read_only`, `hooks`, `mirror`, `pool` | |
| `business ls` | `business-list-result` | `business`, `repos` | |
| `cache inspect` | none | `repo`, `mirror`, `bytes`, `lastFetch`, `activeTasks` | |

`ls --fields <a,b>` gives only the named fields, in that order. It also takes `repos`, `businesses`, `realPath` and `lastActivityAt`, which the plain list does not have; the schema of such a list is `$defs.selectedFieldsResult` in `list-result`. `--match`, `--parent` and `--limit` change which tasks are listed, not their shape.

## Results that are objects

With the global `--brief`, a result with a doctor report also has `brief: true`.

### Commands that only read

| Command | Schema | Always | Sometimes |
| --- | --- | --- | --- |
| `locate` | `locate-result` | `schemaVersion`, `selector`, `platform`, `agentRoot`, `tasksRoot`, `taskRoot`, `taskName`, `task` | |
| `status` | `status-result` | `task`, `repos`, `hooks` | |
| `doctor` | `root-doctor-result` | `root`, `leftovers`, `withoutManifest`, `brokenManifests`, `notChecked` | `unknownKeys` |
| `doctor <task>` | `doctor-result` | `ok`, `health`, `operational`, `summary`, `task`, `checks` | `before`, `repair`, `after` |
| `child status` | `child-status-result` | `child`, `parent`, `repos` | |
| `end --dry-run` | `end-result` | `dryRun`, `task`, `hasBlock`, `contextSize`, `requiresArchiveUntracked`, `requiresArchiveUnpushed`, `plan`, `hooks`, `hookOrder` | `children`, `childrenHint`, `unreadableManifests`, `unreadableManifestsHint`, `executeBlockers` |
| `repo show` | `repo-show-result` | `repo`, `git_url`, `local_path`, `source_preference`, `base_ref`, `read_only`, `hooks`, `mirror`, `pool`, `mirror_path`, `pool_config` | |
| `business show` | `business-show-result` | `business`, `repos` | |
| `hooks status --task` | none | `runs`, `readiness` | `total` |
| `hooks status --task-id` | none | `runs`, `readiness` | `total`, `resolvedTaskId`, `warning` |
| `hooks wait --task` | none | `runs`, `readiness` | |
| `hooks plan` | none | `dryRun`, `event`, `plan` | |
| `hooks inspect` | `hook-inspect` | `configPath`, `hooks`, `configs` | `digest`, `resources`, `integrationsDir`, `skipped` |
| `hooks locks` | `hook-locks-result` | `locks` | |
| `archive ls` | `archive-list-result` | `total`, `archives`, `ignored` | `truncated` |
| `archive show` | `archive-show-result` | `id`, `slug`, `workspaceName`, `createdAt`, `endedAt`, `archiveRoot`, `taskRoot`, `taskName`, `protected`, `parentId`, `repos`, `paths`, `bundles`, `size`, `file` | `error` |
| `config show` | `config-result` | `configPath`, `config` | `warning` |
| `prompt show` | `prompt-result` | `configPath`, `configured`, `prompt` | |
| `plugins list` | `plugins-list-result` | `apiVersion`, `core`, `distribution`, `plugins` | |
| `pool status` | `pool-status-result` | `repos` | |
| `gc --dry-run` | `gc-result` | `dryRun`, `sentinels` | |

- `status`: each repository has `path`, `logicalPath`, `branch`, `head`, `dirty`, `origin`, `source`, `materialization`, `sourceBranch`, `checkout`, `businesses`, `runtime`, `lastFetch` and `delivery`, which is `{ commits, unpushed }`, with `error` when Git failed (`command`) or branches cannot be read (`reason`, `branches`); both numbers can be `null`. `hooks.counts` has a number for each run status that occurs, over all runs; `hooks.runs` has the newest 20.
- `child status`: each entry of `repos` has `baseSha`, `child`, `parent`, `ahead`, `behind`, `canFastForward` and `unpushed`, with `reason` when the middle three are `null`, and `error` when Git failed. `child` and `parent` there are `{ branch, head, hasUncommittedChanges }`; `parent` is `null` when the parent does not have the repo any more. At the top level they are the two tasks.
- `doctor` without a task: `leftovers`, `withoutManifest` and `brokenManifests` are each `{ count, items, hint }`, without `hint` when `count` is 0. When they could not be looked for, `count` is `null` and `error` says why, so do not take a missing number for 0. Every item has `path` and `nextCommand`. `unknownKeys` has the same form and is there only when a file of the root has keys that this version ignores; its items have `filePath` and `unknownKeys`.
- `doctor <task>`: a check has `check`, `ok`, `state` and `category`, with `repo` for a check of a repository, and `hint` or `repairAction` when there is something to do. `state` is `pass`, `drift`, `repairable` or `error`. `before`, `repair` and `after` come with `--repair`.
- `end --dry-run`: every key of `plan` has `block`, `archive`, `delete`, `unpushed` and `errors`, as arrays. `contextSize` is `{ bytes, files, largest, unreadable, truncated }`. An entry of `children` is `{ id, slug, name, root }`, or `{ name, root, error }` for a child whose manifest cannot be read; `childrenHint` is there with the second kind. An entry of `unreadableManifests` is `{ name, code }`, with `subcode` when the error has one.
- `hooks status`, `hooks wait` and `hooks plan` have no schema for the whole result: `hook-run` describes one run and `hook-plan` the array in `plan`.
- `hooks inspect`: without a configuration in the root of the checkout, `configPath` is `null`, `hooks` is `[]`, and `digest` and `resources` are missing. `configs` has every configuration, the one of the root included; `subdirectory` is missing in that one. Without a directory the command reads the global configurations: `configPath`, `digest`, `hooks` and `resources` are then those of `hooks.json`, `configs` also has the files of `hooks.d/`, and only then are there `integrationsDir`, the path of `hooks.d/`, and `skipped`, `{ path, reason }` for each `.json` file in it that is not read because of its name.
- `archive ls`: an item of `archives` has the first eight fields of `archive show`, `repos` as an array of names and `protected` as an array of kinds, with `size` when sizes were asked for and `error` when the manifest cannot be read. In `archive show`, `repos` is an array of objects; it is `null` in both when the repositories are not known.
- `update status` is a flat object with `update-result` as its schema. It has `activeVersion`, `executionRoot`, `state` and `locked` only when `supported` is `true`.

### Commands that change something

| Command | Schema | Always | Sometimes |
| --- | --- | --- | --- |
| `start` | `start-result` | `taskRoot`, `workspaceFile`, `workspacePath`, `resumed`, `task`, `repos`, `businesses`, `businessRepoSelections`, `repoSelections`, `localRefresh`, `sourceBranchStatus`, `doctor`, `mainOperation`, `hooks`, `dependencies` | `resumedHint`, `worktreePool`, `quarantined`, `seed`, `warning`, `hooksWaitCommand`, `maintenanceError`, `callerFollowUps` |
| `start --dry-run` | `start-result` | `dryRun`, `taskRoot`, `task`, `resumed`, `repos`, `hooks`, `hookOrder`, `repoHooks`, `dependencies` | `resumedHint`, `warning` |
| `add-repo` | `add-repo-result` | `taskRoot`, `workspaceFile`, `workspacePath`, `task`, `repos`, `addedRepos`, `alreadyPresentRepos`, `businesses`, `businessRepoSelections`, `repoSelections`, `localRefresh`, `sourceBranchStatus`, `doctor`, `mainOperation`, `hooks`, `dependencies` | `worktreePool`, `quarantined`, `seed`, `warning`, `hooksWaitCommand`, `maintenanceError`, `callerFollowUps`, `restorePointHints` |
| `add-repo --dry-run` | `add-repo-result` | `dryRun`, `taskRoot`, `task`, `addedRepos`, `alreadyPresentRepos`, `hooks`, `hookOrder`, `repoHooks`, `dependencies` | `warning`, `restorePointHints` |
| `child create` | `child-create-result` | `taskRoot`, `workspaceFile`, `workspacePath`, `task`, `parent`, `repos`, `inputs`, `repoLocalFiles`, `receipt`, `doctor`, `mainOperation`, `hooks`, `dependencies` | `hooksWaitCommand`, `maintenanceError`, `callerFollowUps` |
| `child create --dry-run` | `child-create-result` | `dryRun`, `taskRoot`, `task`, `parent`, `repos`, `inputs`, `repoLocalFiles`, `receipt`, `hooks`, `hookOrder`, `repoHooks`, `dependencies` | |
| `child return` | `child-return-result` | `dryRun`, `child`, `parent`, `destination`, `files`, `warnings` | `warningsHint` |
| `remove-repo` | `remove-repo-result` | `dryRun`, `taskRoot`, `task`, `force`, `removedRepos`, `alreadyRemovedRepos`, `repos`, `plan`, `restorePoints`, `workspaceFile`, `workspacePath`, `doctor` | |
| `remove-repo --dry-run` | `remove-repo-result` | `dryRun`, `taskRoot`, `task`, `force`, `hasBlock`, `requiresForce`, `removedRepos`, `alreadyRemovedRepos`, `repos`, `plan`, `restorePoints`, `workspaceFile`, `workspacePath` | |
| `restore-repo` | `restore-repo-result` | `dryRun`, `taskRoot`, `task`, `restoredRepos`, `alreadyRestoredRepos`, `repos`, `restorePoints`, `verification`, `workspaceFile`, `workspacePath`, `doctor` | `quarantined` |
| `restore-repo --dry-run` | `restore-repo-result` | `dryRun`, `taskRoot`, `task`, `restoredRepos`, `alreadyRestoredRepos`, `repos`, `plan`, `restorePoints`, `workspaceFile`, `workspacePath` | |
| `end --execute` | `end-result` | `dryRun`, `mainOperation`, `archiveRoot`, `archiveIndex`, `endRecord`, `logDir`, `removedTaskRoot`, `unpushedBundles`, `plan`, `hooks` | `reclaim`, `worktreePrune`, `unreadableManifests`, `unreadableManifestsHint`, `maintenanceError`, `callerFollowUps` |
| `init` | `init-result` | `root`, `registry`, `config`, `repoBackend`, `tasks`, `mirrors`, `registeredRepos` | `repoActions`, `warning` |
| `repo add` | none | `repo`, `entry` | |
| `repo scan` | `repo-scan-result` | `scanned` | `registry`, `actions` |
| `repo pull` | `repo-pull-result` | `repos`, `summary` | |
| `business add` | `business-add-result` | `business`, `repo`, `checkout` | |
| `prompt sync` | `prompt-sync-result` | `dryRun`, `prompt`, `changed`, `unchanged`, `failed`, `counts` | `notice` |
| `pool set` | `pool-set-result` | `repo`, `configPath`, `pool`, `fillDispatched` | |
| `pool fill` | `pool-fill-result` | `repos` | |
| `pool prune` | `pool-prune-result` | `dryRun`, `all`, `repos`, `totals` | |
| `archive prune` | `archive-prune-result` | `dryRun`, `archives` | `removed` |
| `cache gc` | `cache-gc-result` | `destructivePrune`, `dryRun`, `mirrors`, `maintenance`, `message`, `hint` | |
| `hooks prune` | `hooks-prune-result` | `dryRun`, `olderThanDays`, `cutoff`, `pruned`, `skipped`, `totals` | |
| `gc` | `gc-result` | `reaped`, `skipped` | `hint` |

- `start` and the other lifecycle commands: an entry of `hooks` has `event` and `runs`, or `event` and `error` when the Hooks of the event could not be planned or started. A run has `id`, `hookId`, `repo`, `status`, `mode`, `error`, `exitCode`, `stdoutPath`, `stderrPath` and `retryOf`.
- `child return`: an entry of `warnings` has `file`, `line`, `link` and `reason`, with `path` for `not-returned` and `detail` for `not-checked`. `file`, `line` and `link` can be `null` for `not-checked`. `warnings` is `[]` when the check was completed and found no broken link among those it looks at. That is not every link: it leaves out those in HTML and in files other than `.md`, paths that begin with `~/` or a drive letter, absolute paths outside of the child task, and a name such as `gone.go:80` when there is no such file.
- `child create`: an entry of `repos` has `repo`, `path`, `parentBranch`, `baseSha` and `taskBranch`.
- `prompt sync`: `ok` is `true` although tasks failed, so read `failed` (`name`, `taskRoot` and `error`, as in a failure envelope). `changed` has `name`, `id`, `taskRoot`, `change`, `previousChars`, `chars` and `agentsDrifted` of each task; `unchanged` has directory names only. `notice` is there when `changed` is not empty.
- `archive prune`: an item of `archives` is one of `archive ls` with `size`, `requires` and `protected` as an array of `{ kind, path, files, items }`. `removed` is there with `--execute`. When something is refused or fails, read `error.details.problems`, or `removed` and `failed`.
- `end --execute`: `archiveIndex`, `endRecord` and `logDir` are paths, or `null` when that file could not be written; the task has ended all the same. `reclaim` and `worktreePrune` are missing when the cleanup failed: `maintenanceError` then says why.

The results of `open` are in [open-terminal.md](open-terminal.md), [open-workspace.md](open-workspace.md) and [remote-open.md](remote-open.md).

## Filters

Replace what is in angle brackets. Each of them prints nothing when there is nothing to report, unless its comment says otherwise.

```bash
# The ID, slug and directory of every task that can be read
betty ls --json | jq -r '.data[] | select(.error | not) | [.id, .slug, .root] | @tsv'
# The tasks with a text in their name, without reading the whole list
betty ls --match <text> --fields slug,root --json | jq -r '.data[] | select(.error | not) | [.slug, .root] | @tsv'
# The slugs of the five newest tasks, the newest first
betty ls --limit 5 --fields slug --json | jq -r '.data[] | select(.error | not) | .slug'
# The child tasks of a task
betty ls --parent <task> --fields slug --json | jq -r '.data[].slug'
# The repositories of every task with their task branch
betty ls --fields slug,repos --json | jq -r '.data[] | select(.error | not) | .slug as $task | .repos[] | [$task, .name, .taskBranch] | @tsv'
# The tasks whose manifest cannot be read, with the file to fix
betty ls --json | jq -c '.data[] | select(.error) | {name, code: .error.code, file: .error.details.filePath}'
# Each repository of a task: the branch checked out now and the number of changed files
betty status <task> --json | jq -r '.data.repos | to_entries[] | [.key, .value.branch, (.value.dirty | length)] | @tsv'
# How many Hook runs of a task are in each status; error is null unless the runs are not known
betty status <task> --json | jq -c '.data.hooks | {counts, error}'
# The Hook runs of a task that did not succeed, with the log to read
betty hooks status --task <task> --json | jq -r '.data.runs[] | select(.status != "succeeded") | [.hookId, (.repo.name // "global"), .status, .stderrPath] | @tsv'
# The checks of doctor that did not pass, whether the command failed or not
betty doctor <task> --json 2>&1 | jq -c '(.data // .error.details).checks[]? | select(.state != "pass") | {check, repo, state}'
# What the end of a task would meet: always one line
betty end <task> --dry-run --json | jq -c '.data | {hasBlock, blocked: [.plan | to_entries[] | select(.value.block | length > 0) | .key], contextBytes: .contextSize.bytes, unreadable: [.unreadableManifests[]?.name]}'
# Which failure it was: the error code and the subcode, "-" when there is none
betty status <task> --json 2>&1 >/dev/null | jq -r '.error | [.code, .details.subcode // "-"] | @tsv'
```
