# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/), and the project follows semantic versioning once it reaches 1.0.

## Unreleased

## 0.5.0 — Going back a version, interrupted Hooks and files of newer versions

Look at two things, also when an automatic update brings this version. A plugin whose `coreRange` ends before 0.5, such as `^0.4.0`, does not load, and most commands refuse to run until its range is widened. And most misspelled keys in a manifest or a configuration file, which were errors before, are now ignored with a warning: read `warnings` of the first results. Both are under Changed below. When this version causes trouble, `betty update rollback` goes back to the one before it. 0.4.0 and earlier refuse files with keys that they do not know, and do not run the Hooks in `hooks.d/`.

### Added

- `hooks.d/<integration>.json` in the user configuration directory: a Hook file for each tool that builds on the CLI, so that installing or removing one does not change the file of another. The format is that of `hooks.json`, which works as before, and scripts are relative to `hooks.d/`. Its Hooks run after those of `hooks.json` within each stage, by the name of the file. Two integrations can use the same Hook ID: results name the file in `configPath`. A broken file stops the command, as a broken `hooks.json` does, and the error begins with its path. So does a symlink, a directory or anything else that is not a regular file. `add-repo`, which runs Hooks only after its work, reports the error in the `hooks` of its result instead, as for `hooks.json`. Versions up to 0.4.0 do not run these Hooks and do not say so. See [One file per integration](docs/lifecycle-hooks.md#one-file-per-integration).
- `hooks inspect` without a directory shows the global Hook files, the path of `hooks.d/`, and the `.json` files in it that are not read because their name is not valid.
- [Integrating with Betty](docs/integrating.md), a guide for bots, assistants and other tools that build on the CLI, with a [runnable example](examples/integration/README.md).
- On Linux, Hook runs, operations and locks record in `processIdentity` which process their `pid` meant: the host, the boot, the PID namespace and the start time. A run also has the process of the Hook itself, in `hookPid` and `hookProcessIdentity`. The fields are optional, and records of earlier versions are read as before.
- The `error` of an `unknown` Hook run says when the Hook still runs, or something may still run in its process group, and names the process. Nothing is stopped.
- `update rollback` goes back to the version that was in use before the last update. Its files are still on this disk, so it needs neither the network nor npm. It also turns automatic updates off, because the next command would install the newer version again; `update config enable` turns them on. It goes back once, makes the checks of an update before it switches, and has `--dry-run`. It waits up to 15 seconds for another update that holds the lock, then fails with `BLOCKING_STATE` and `lock-held`; `update apply` still returns `busy` at once. When that update has selected another version meanwhile, which may be the one with the fix, the rollback changes nothing and fails with `BLOCKING_STATE`; run it again to leave that version as well. When `update recover` finishes an interrupted rollback, its result has `rollback` too, and says that automatic updates are off. That command runs from the npm package, so this needs one (`bootstrapVersion` in `update status`) of 0.5.0 or later; an automatic update does not replace it. An installation whose npm package is older than this version runs the command from the selected version, so there it needs one that still starts. See [Go back to an earlier version](docs/auto-update.md#go-back-to-an-earlier-version).
- The envelope of every command has `warnings` when a file that it read has keys which this version does not know: next to `data` and next to `error`, in the command log, and without `--json` as a line on stderr. Files with the same keys share an entry, and after ten entries an eleventh only counts the rest. See [Warnings](docs/cli-contract.md#warnings).
- `doctor <task>` names such keys of the manifest in `unknownKeys` of its check, which passes, and `doctor` without a task those of the files of the root.
- `repos.yaml` and `businesses.yaml` may have a `schema_version`, 1 when it is absent. The CLI does not write it, because versions up to 0.4.0 refuse a file that has it, and keeps one that is there.

### Changed

- Ctrl-C (SIGINT), SIGTERM and SIGHUP while `start`, `child create`, `add-repo`, `end` or `hooks retry` runs a synchronous Hook stop the Hook with everything in its process group, SIGTERM first and SIGKILL after two seconds. Before, the Hook went on without a supervisor, and the operation stayed `unknown` and blocked the task until `hooks abandon`. Now the run is recorded as `failed`, later Hooks are not started, the locks are released, and the command prints its complete result or error before it ends by the same signal. Nothing has to be abandoned or unlocked. During a before event the operation does not start, also with `on_failure: warn`, and the error has `details.signal`: run the same command again. During an after event the operation has succeeded: do not run the command again, but run the Hooks that are `failed` with `hooks retry`. A second signal more than 100 milliseconds later ends the command at once. While no synchronous Hook runs, signals work as before. A Hook worker that receives such a signal stops its Hook in the same way. See [A signal during a Hook](docs/lifecycle-hooks.md#a-signal-during-a-hook).
- Automatic updates, and `update check`, `update apply` and `update recover` without `--target`, pass over versions that are deprecated on npm and take the next lower newer one. When every newer version is deprecated, there is no update. `skippedVersions` in the result and in the `state` of `update status` lists them with their texts. `--target` still installs a deprecated version, and `targetDeprecated` has its text. A current version that is deprecated stays. `update recover` runs from the npm package, which an automatic update does not replace: where that is 0.4.0 or earlier, it still installs deprecated versions.
- A key that this version does not know no longer makes a manifest, `repos.yaml`, `businesses.yaml`, `config.yaml`, `pool.yaml`, `plugins.yaml`, `launch.yaml`, `hooks.json` or a Hook file in `hooks.d/` unusable, as long as the `schema_version` is one that it reads: the key is ignored with a warning, and stays where it is when a command writes the file again, also through `remove-repo` and `restore-repo`. Its value stays as well when it is a plain one; one with a YAML tag, or a decimal number with more digits than JavaScript keeps, changes, and comments are lost as before. So a later version can add a key without locking this one out. A higher `schema_version` is refused as before, and so is a file with anything else wrong, or with a key that belongs to an entry of another kind. A misspelled key was an error before: look at `warnings`, because the default of the right key applies until you correct it. Versions up to 0.4.0 still refuse every key that they do not know.
- Some misspelled keys are still errors (`unknown-key`), because their default would run what the file turns off, or pass over what it guards or limits: `hooks` of a repo in `repos.yaml`, `enabled` of a plugin in `plugins.yaml`, `hooks`, `enabled` and `args` in a Hook file, and `args` of an agent in `launch.yaml`. A key counts as one of these when it differs in one letter, in two that have changed places, in upper and lower case, or in `-` and `_`, and the right key is not there; so do `disable` and `disabled` for `enabled`. The hint names both keys. See [Warnings](docs/cli-contract.md#warnings).
- A command that would replace a manifest, `repos.yaml`, `businesses.yaml`, `config.yaml` or `pool.yaml` that has got a higher `schema_version` since the command read it fails with `unsupported-file-version` and leaves the file as it is.
- The hint of `unknown-key` says that such a key by itself can stay, or, when only another kind of entry has it, says that.
- `init --repo-backend` no longer replaces a `config.yaml` with a higher `schema_version`: it fails with `unsupported-file-version` and says to upgrade, as every other command that reads the file. Any other config that cannot be used is replaced as before.
- A plugin whose `coreRange` ends before 0.5, such as `^0.4.0`, does not load with this version (`incompatible-core`), and most commands refuse to run until it does or is disabled. An automatic update does not check this first. Widen the range, for example to `>=0.2.0 <1`; until then, [go back to 0.4.0](docs/auto-update.md#go-back-to-an-earlier-version) with `betty update rollback`, which works while a plugin does not load. The plugin API stays the same.

### Fixed

- `update recover` finishes an interrupted update also after `update recover --target` failed on the way to another version. Before, the state then named the generation of the one with the version of the other, and every `update recover` failed. Now the state keeps the version that belongs to the files it names, so after a failed attempt its `targetVersion` can be that of the attempt before. `update recover` runs from the npm package, so for the command to get unstuck, that one (`bootstrapVersion`) has to be 0.5.0 or later.
- When the stash of a standalone clone cannot be read completely (`<unreadable-stash>`), the clone now stays refused until the last command of the hint, also when a command fails halfway. Before, `end` or `remove-repo --force` could delete an entry with the clone after such a failure, for example when Git could not store it because a `refs/stash.lock` was left.
- When a clone has such a stash and also entries that Git lists (`<stash-entries>`), the hint of `end` no longer says to pop or drop those, but to mend the stash first. To take one out first removed the traces of the damage, and `end` then deleted the entries that were missing. The hint and the operations guide also warn of `git gc`, which does the same.
- The hint for such a stash looks for entries with `git fsck --no-reflogs`, which also finds one that only the log still names, and says how to tell what is missing from what is not. It also says what to do when nothing is found.
- `doctor <task>` says of a manifest that has keys it does not know next to another mistake what `ls` says, and names the keys. Before, it only advised to undo the edit.
- On Linux, a Hook lock, an operation or a run that this version recorded and whose process has exited is no longer taken for a live one because another process has got its PID. The lock is recovered and the run is `unknown`, as for any other process that has exited.

## 0.4.0 — Instructions for one task, searchable archives and safer teardown

This version changes the generated text of a task. `doctor` reports `AGENTS.md` of every existing task as `repairable`, and a plain `doctor <task>` exits with `VALIDATION_ERROR`, until `betty doctor <task> --repair --execute`, `add-repo` or a resumed `start` regenerates it. `context/current-task.md` stays as it is.

### Added

- `start --instructions <text>` and `--instructions-file <path>` give a new task rules of its own. They are in `task.instructions` of the manifest, and `AGENTS.md` renders them as `## Task Instructions`, directly before `## User Instructions`, which they override where the two conflict. A `start` that resumes a task does not change them. A task without instructions has no such key, because versions up to 0.3.0 refuse a manifest that has it. A child task does not get them from its parent. Under `--brief`, the task block has `instructionsChars` instead.
- `prompt sync [<task>...] [--all]` gives existing tasks the current personal prompt, which only new tasks got before. It previews until `--execute` is added, and changes the snapshot in the manifest and `AGENTS.md`, nothing else. A task that fails is listed in `failed` and does not fail the command.
- `archive ls` lists the archives of ended tasks, with filters and, on request, their sizes.
- `archive show <task>` finds an ended task by id, slug, directory name or former path, and says what it ended with. For an old link to a file in the task, it gives the place where the file is now.
- `archive prune <task>...` deletes archives. It previews until `--execute` is added, takes no slug and has no option for all of them, and refuses to delete what may be the only copy of work without `--delete-protected`.
- Each new line of `archive/index.jsonl` has `taskRoot`, the path that the task had, so an old path finds the archive after the root was moved.
- `doctor` without a task lists what is left over or damaged in the agent root: `*.terminating-*` leftovers, directories in `tasks/` without a manifest, which no command showed before, and tasks whose manifest cannot be used. It only reads, exits 0 whatever it finds, and gives the command for the next step with each entry.
- Each repo in `status` has `delivery`: the number of commits since the task began (`commits`) and of those that are not pushed (`unpushed`, by the rule of `end --dry-run`), as of the last fetch, `null` when it is not known. With a branch for which `end` refuses the repo because it cannot be read, `unpushed` is not known, and `error` names the branch.
- `child status <child>` compares each repo of a child task with what the parent has checked out now: `ahead`, `behind` and `canFastForward`, the commits that are not pushed, and whether either side has uncommitted changes. It only reads.
- `child return` lists in `warnings` the local links in the Markdown files it hands back that will lead nowhere in the parent, such as evidence that stays in the child, with the reason and, where that helps, the `--path` to add. `--dry-run` has them too. Nothing is changed or held back. An empty list means that the check was completed and found no broken link among those it looks at; links in HTML, for example, are not. What it skipped, or that it stopped at a limit, is in the list as `not-checked`. The [CLI contract](docs/cli-contract.md#child-tasks) has the limits and what is not looked at.

### Changed

- `AGENTS.md` of a child task says to hand the summary back together with the files it links to, with `child return <child> --path result.md --path evidence`. With `result.md` alone, as before, the links to the evidence led nowhere in the parent.
- `AGENTS.md` no longer names `open --ide cursor`.
- The last line of `## User Instructions` in `AGENTS.md` says that `prompt sync` can update the section.
- The error for an ended task (`task-archived`) has the `archive show` command in its hint, and finds by slug also the tasks that have no line in `archive/index.jsonl`.
- `gc` removes what an interrupted `archive prune` leaves; `gc --dry-run` lists it with the new kind `pruned-archive`.
- `end` refuses a task when the manifest of a child cannot be read but still names the task as its parent. Before, the child was only named in `unreadableManifests`, and the parent could end without it. `children` has such a child as `{ name, root, error }`, and `childrenHint`, or the hint of the refusal, says how to repair it, or how to save its commits and move it away.
- `delivery` is now a reserved `runtimeKey`: a plugin whose checkout provider uses it does not load.
- A plugin whose `coreRange` ends before 0.4, such as `^0.3.0`, does not load with this version (`incompatible-core`), and most commands refuse to run until it does or is disabled. An automatic update does not check this first. Widen the range, for example to `>=0.2.0 <1`; until then, [go back to 0.3.0](docs/auto-update.md#go-back-to-an-earlier-version). The plugin API stays the same.

### Deprecated

- `open`, in a terminal, in the connected IDE and on a remote host. It keeps working, gets no new features and may be removed in a future major release. Every result has the notice in `data.warning`. Instead, run `betty locate <task> --json` and open the directory in `taskRoot`, or the `.code-workspace` file in it, with your own terminal or editor. The bundled Skill uses it only when the user asks for it.
- `terminalLaunchers` of a plugin, which only `open` uses. Existing plugins keep loading and working. Only what a launcher gives under the `resultKey` `warning` is no longer in the result, because the notice is there.

### Fixed

- `end` and `remove-repo` refuse a repository with a branch whose commit cannot be read, instead of leaving the branch out without a word and deleting the commits that only it holds. In a standalone clone every local branch counts, in a worktree the task branch and the one that is checked out. Causes are a missing or damaged commit, a damaged or unreadable file of the branch, a branch that is gone while its log still names commits that nothing else has or is damaged, a branch whose log says that it was at such a commit before something other than Git changed it, or goes on with something damaged after the commit that the branch is at, and a name that is not UTF-8. Such a call went through before, and `--archive-unpushed` and `--force` do not override the refusal, because they could not save these commits either. The plan has every branch with its cause, the commit to keep if that is known for sure, else the last one that was seen, and what Git said. The hint has the commands to get the commits back, keep them or let them go, as examples for the causes when there are more than two branches; see [Branches that cannot be read](docs/operations.md#branches-that-cannot-be-read).
- `end` and `remove-repo` refuse a standalone clone whose stash cannot be read completely, instead of deleting the entries that `git stash list` leaves out without a word. Causes are a `refs/stash` that is damaged, gone or at an entry that is not the last one of its log, a log of the stash that is gone, empty or damaged, or whose own lines name an entry that has no line or do not follow each other, files without read permission, and an entry whose commit, or something that it holds, is missing. Such a call went through before when Git listed no entry, and `remove-repo --force` also when it listed only some; `--archive-unpushed` and `--force` do not override the refusal. When `git stash list` itself fails for one of these reasons, `remove-repo` now has it in its plan instead of failing with `GIT_CACHE_ERROR`. An entry that was taken out by hand with `git reflog delete` and without `--rewrite` leaves the same trace and is refused too; `git stash drop` leaves none. The hint has the commands to list the entries again, bring back what is missing or let them go; see [A stash that cannot be read](docs/operations.md#a-stash-that-cannot-be-read).
- `end` and `remove-repo` fail when Git cannot be started or is killed while they look for unpushed commits, instead of taking that for a branch without commits.
- When a tree that `gc` deletes has a read-only directory next to others, `gc` no longer stops with `UNEXPECTED_ERROR` (`ENOENT`) before the rest is deleted. Every other command that deletes a tree uses the same fix.
- `doctor <task>` no longer advises to change a manifest back that a newer version wrote, which would damage the task: its hint is now that of `ls`, to leave the file as it is and upgrade.

## 0.3.0 — Clearer errors, visible Hook runs and safer teardown

### Added

- `error.details.subcode` says which failure an error is, and `error.details.retryable` whether the same command, run again unchanged a little later, may succeed, so an agent does not have to parse the message. The first values are `task-not-found`, `task-archived`, `task-ambiguous`, `lock-held`, `hook-running`, `unknown-command`, `unknown-option`, `unsupported-file-version` and `unknown-key`; the [CLI contract](docs/cli-contract.md#subcodes) describes them. Error codes, exit codes and messages stay the same.
- `hooks wait --task <task>` waits until no Hook run of a task is queued or running and returns its runs. When a Hook goes on after `start`, `add-repo` or `child create` has returned, the result has this command in `hooksWaitCommand`; a `start` that resumes the task has it as well while the Hook still runs.
- `status` reports the Hook runs of the task in `hooks`: how many are in each status, and the newest 20. A failed Hook changes neither its exit code nor the verdict of `doctor`.
- Each run in the `hooks` of a lifecycle result has `repo`, the name of the repository whose Hook it is, or `null` for a global Hook, and `retryOf`, the id of the run that it retries, or `null`.
- `hooks status --status <status>` and `--limit <n>` narrow a list of runs.
- `ls` takes `--match <text>`, `--parent <task>`, `--limit <n>` and `--fields <names>`, so that a caller with many tasks need not read the whole list. `--fields` also gives `repos`, `businesses`, `realPath` and `lastActivityAt`, which the plain listing does not have. Without these options the output is unchanged.
- An unknown command or option lists the proposed names in `error.details.suggestions`.
- `end --dry-run` gives the size of `context/` in `contextSize`, with its five largest children.
- `end --execute` writes `archive/<task-id>/end-record.json` with `branch`, `head`, `base_ref_resolved_sha` and `has_unpushed_commits` of each repo. The result has its path in `endRecord`, and the directory of the record of the run in `logDir`.
- `end` names the tasks whose manifest cannot be read in `unreadableManifests`, because one of them may be a child of the task that ends. It does not block.
- The bundled Skill has two new references. `references/json-shapes.md` lists the top-level fields of the `--json` results, where a guess usually goes wrong, and `jq` filters. `references/hook-security.md` says who can make a Hook run, what it can reach, and how to look at it first and turn it off.
- The Hook examples have `scripts/check-registry.sh`, an optional block that stops an install within about ten seconds when the npm registry does not answer, and explain how all tasks can use one pnpm store.
- A command that is given an ended task says so: `error.details.archived` and the hint name its archive directory. The task can be given by id, slug, directory name or former path.
- A file that a newer version may have written is reported as such. For a higher `schema_version`, `error.details` has `fileVersion` and `supportedVersion`; for unknown keys, `unknownKeys` has their full paths. The hint gives the upgrade command. Such files are still refused.

### Changed

- The example install scripts for npm, pnpm, Rush and `npm run bootstrap` skip the browser downloads of puppeteer and playwright packages, and have a `Recipe revision` date. Copies in your repositories do not change.
- The errors of a `hooks.json` that does not parse or validate have a hint that names the file.
- A `launch.yaml` with `schema_version: 1` that has `remote_targets` or `remote_apps` is refused with the hint to change `schema_version` to 2.
- When a lock cannot be reclaimed by running the command again, the hint says what to do first: make the directory of the lock writable (mirror, registry, business registry, config and pool config locks).
- A mirror lock whose holder is gone or unknown when the wait for it ends has `details.retryable` `true` instead of `false`, because the next command reclaims it. The hint says to run the command again, and to use `cache unlock` only if it times out on the lock again. `details.ownerAlive` is unchanged. A mirror lock in a directory that this user cannot write has `retryable` `false`, also while its holder is running, where it was `true`: no command of this user can then take the lock.
- `hooks status --task` with the path of a task of another agent root is refused with a `VALIDATION_ERROR` that names the `--root` to pass, and the real path of the task when it was given through a symbolic link, instead of an empty list. The runs of a task are recorded in its own root. The path of an ended task, its archive directory, listed its runs before and is refused as well, with the `hooks status --task-id` command that lists them.
- The error for a damaged Hook run record has the file in `details.filePath`.
- `hooks wait` without a run ID has another message and hint, because `--task` is now the other choice, and no `details.commanderCode`. The error code and the exit code stay the same.
- A plugin whose `coreRange` ends before 0.3, such as `^0.2.0`, does not load with this version (`incompatible-core`), and most commands refuse to run until it does or is disabled. An automatic update does not check this first. Widen the range, for example to `>=0.2.0 <1`; until then, [go back to 0.2.1](docs/auto-update.md#go-back-to-an-earlier-version). The plugin API stays the same.

### Fixed

- When `context/` or a generated file of the task cannot be copied, `end --execute` removes the staging directory it just made in `archive/`, unless something in it is no longer in the task. The error has the path in `details.path`, and names a directory that stays in `details.staging`, with a hint to copy the missing files back before `gc` deletes it.
- Background deletion of an ended task, a removed checkout or a discarded pool entry no longer stops at read-only directories.
- A process that is killed or suspended while it takes over the pool fill lock of a dead process no longer blocks every later `pool fill` and `cache rebuild --execute` of the repository. Before, the marker it left, `fill.lock.reap-*`, had to be deleted by hand.
- When several processes found the pool fill lock of a dead process at the same time, two of them could get it. Now exactly one does, unless a process is suspended for more than five minutes just before it removes the old lock (see [Filling](docs/cli-contract.md#filling)).
- The first entry of `dirty` in `status` keeps the space at its start. A change that is not staged read `M a.txt`, which looks like a staged one, instead of ` M a.txt`. The same goes for `dirty` in the source branch state of a `dangerously-cursor-source` repository, in `start`, `status` and the manifest.
- The background update check no longer counts it as a failure that a prerelease version is installed, which only an explicit `--target` can leave. `update check` and `update apply` without `--target` still fail.
- `update-result.schema.json` accepts the output of a distribution with another product name.

## 0.2.1 — Dependency security updates

### Security

- `zod` is updated from version 3 to a version 4 release that fixes [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5): memory exhaustion while validating oversized collections. Version 3 has no fix.
- `semver` is updated to 7.8.6, which fixes [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6): slow parsing of crafted version ranges.
- The development dependencies are updated to versions without known advisories. They are not part of the package.

### Changed

- Commands, flags, exit codes, defaults and JSON shapes stay the same, and configuration errors keep their wording. These rare inputs are treated differently:
  - An integer beyond ±9007199254740991 is rejected, in configuration files as well as in task manifests, restore points and remote answers.
  - If both the name and the value of an entry are invalid, for example a repository in `pool.yaml`, only the name is reported until it is fixed.
  - A number that breaks two rules at once, such as `0.5` where a whole number of at least 1 is expected, is reported once instead of twice. If the `depth` of an entry in `pool.yaml` is not a whole number, a missing `max_bytes` is reported once `depth` is fixed.
  - An entry named `__proto__` is ignored.
- For plugin authors:
  - A checkout provider written for 0.2.0 keeps working, also after an automatic update: a provider schema built with zod 3 is accepted, and a value it rejects is reported as before. Such a schema still runs in the plugin's own zod 3, so the `zod` fix above does not cover it.
  - The `z` that `@reunion-labs/betty/plugin` exports is now zod 4; the [zod 4 migration guide](https://zod.dev/v4/changelog) lists what differs. In TypeScript, the type of `registrySchema` is now `ZodType<CheckoutPlan>`.
  - An automatic update does not change what an installed plugin imports. Its `z` stays zod 3, and `checkSchema` is missing, until `npm install -g` is run again; see [Plugins and automatic updates](docs/plugins.md#plugins-and-automatic-updates).
  - A plugin that calls zod 3's global `z.setErrorMap` no longer changes the wording of the core's own errors, only of its own schemas.
  - A malformed `coreRange` such as `x.2.x` fails to load with `invalid-export`. The previous `semver` read it as any version.

### Added

- `@reunion-labs/betty/plugin` exports `checkSchema(schema, value)`, which reports validation failures the way the core's own errors do.

## 0.2.0 — Chora is now Betty

The project is renamed from Chora to Betty. This is the first version on npm: 0.1.0 exists only as a tag of the repository, under the old name.

### Changed

- **Breaking:** every product name follows the new one, and the old names are not read. There is no `chora` alias.
  - command `chora` -> `betty`; package `@reunion-labs/chora` -> `@reunion-labs/betty`, with its subpaths `/launch`, `/plugin` and `/testing`;
  - environment variables `CHORA_*` -> `BETTY_*`;
  - default agent root `~/chora` -> `~/betty`, root config directory and repository hook directory `.chora/` -> `.betty/`, user config directory `chora` -> `betty`;
  - bundled Skill `chora` -> `betty`.
- Commands, flags, JSON shapes, exit codes and the plugin API version are unchanged. A plugin has to import `@reunion-labs/betty/plugin` and accept core 0.2 in its `coreRange`.

### Migration

0.1.0 could only be installed from a checkout of the repository. To move such an installation to 0.2.0:

1. Finish or `end` the active tasks with the old command, then uninstall `@reunion-labs/chora`. npm leaves the installed Skill behind: delete the `chora` directory from the skill directories of your agents (`~/.agents/skills`, `~/.claude/skills`).
2. Install `@reunion-labs/betty` and run `betty init`. An agent root made by 0.1.0 is not converted: every command that is pointed at it, `~/chora` for example, fails with `VALIDATION_ERROR` and leaves it untouched. Register your repositories again in the new root, with `betty init --repo-dir <dir>` or `betty repo add`.
3. Move the whole user config directory from `chora` to `betty` (`~/.config/chora` to `~/.config/betty` on Linux). It holds `hooks.json`, `launch.yaml` and `agent-runners.json`, and the scripts and prompt files that `hooks.json` refers to. Correct the absolute paths in these files that name the old directory.
4. Rename the `.chora/` directory of each repository that commits hooks to `.betty/`, with the script paths in its `hooks.json` that start with `.chora/`. Rename every `CHORA_*` variable to `BETTY_*`: the ones you set, and the ones that your hook scripts and runner adapters read (`CHORA_HOOK_CONTEXT`, `CHORA_AGENT_REQUEST` and `CHORA_AGENT_RESULT`).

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
