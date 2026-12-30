# Operations

## Inspect before mutation

```bash
betty ls --json
betty ls --match <text> --limit 10 --json
betty status <task> --json
betty doctor <task> --json
betty hooks status --task-id <manifest-task-id> --json
betty hooks status --task <task> --json
betty doctor --json
```

`doctor` without a task lists what is left over or damaged in the agent root; see [Leftovers in the agent root](#leftovers-in-the-agent-root).

`delivery` of each repo in `status` has the number of commits since the task began (`commits`) and of those that are not pushed (`unpushed`, by the rule of `end`), as of the last fetch. `null` means not known, not none; see [Delivery](cli-contract.md#delivery).

`hooks status --task-id` matches the exact manifest task id, so it also finds the runs of an ended task. `hooks status --task <task>` takes the usual task selector (directory name, root, slug or id) of an active task. A slug or directory name given to `--task-id` matches no run: the result keeps `runs: []` and, when the value names exactly one active task, adds `resolvedTaskId`, that task's manifest id, and a `warning` that names both `--task-id <resolvedTaskId>` and `--task`.

`doctor` reports strict consistency separately from operability. `drift` and `repairable` make `ok=false` and `health=degraded`; structural `error` makes `operational=false` and `health=unhealthy`. Inspect the state counts and each check's category before deciding whether work may continue. When every failing check is `drift` (for example uncommitted changes, another branch, a base commit HEAD no longer contains, or a source checkout whose origin is not the registered remote), the `VALIDATION_ERROR` hint of a plain `doctor`, or of a `--repair --execute` that left only drift, says that the workspace is usable and that no repair changes drift: carry on, and do not discard work to clear it. When the failing checks of a plain `doctor` that are not drift are all repairable and carry a repair action, the hint names the two repair commands below for that task; otherwise it asks to inspect the checks. Each failing check that no repair fixes carries its own `hint` with the recovery for that task: the `add-repo` that recreates a missing checkout, one for all of them when several are missing ([Add repositories](#add-repositories)), the resumed `start` that moves a broken checkout into `quarantine/` and checks it out again ([Start and resume](#start-and-resume)), for a child task ending it and creating it again ([Child tasks](#child-tasks)), or what to finish or leave in the checkout ([Remove and restore repositories](#remove-and-restore-repositories) covers a Git operation in progress).

A command can warn of unknown keys in a manifest or a configuration file: with `--json` in `warnings` of the envelope, without it in a line on stderr. It ignored these keys and did its work without them. Look at each key before you run the next command. For a misspelled one, the default of the right key applies until you correct it, and that can be the opposite of what the file asks for. A few keys that turn something off, guard or limit it are not ignored when they are misspelled (`hook: false` instead of `hooks: false` for a repo, for example): the file is refused, and the hint names the key. Any other unknown key was written by a newer version, for example when machines or accounts that share a root do not upgrade at the same time: leave it, every command that writes the file keeps it, and upgrade when you want what it does. `doctor <task>` names the keys of a manifest, and `doctor` without a task those of the files of the root. Versions up to 0.4.0 do not ignore such a key: they refuse the file, so before you go back to one, take the key out or restore the file from a copy. See [Warnings](cli-contract.md#warnings).

Preview and execute only whitelisted repairs:

```bash
betty doctor <task> --repair --dry-run --json
betty doctor <task> --repair --execute --json
```

Repair may regenerate AGENTS/CLAUDE/Cursor/workspace files and restore worktree hooks or a deterministic task-local origin. It never changes a branch, base ref, business file, manifest, source checkout, or Git intermediate state. Execute reruns doctor; repeat execution is idempotent.

## Start and resume

```bash
betty start <slug> --repo <repo> --json
```

The command resolves sources, derives a safe task-local path for each new repo, rejects invalid repo/branch identities plus exact/prefix/case-insensitive path collisions, and creates and verifies parent directories one segment at a time before local/source/mirror Git mutation and manifest persistence. Provisioning performs best-effort path rechecks before mirror and checkout work. These checks reject existing and creation-time symbolic links; they are not an OS sandbox against a same-user process replacing directories after the final check. It then refreshes eligible clean local worktrees, records the manifest, renders task surfaces and the seeded `context/current-task.md`, provisions the selected materialization, renders the surfaces again, runs doctor, and emits workspace.create.after for new creation. Resume does not replay creation Hooks. If a new worktree or provider-checkout task fails after that first render, its directory stays with a marked failure note in `current-task.md`; fix the cause and re-run the same `start` to resume. A failed new source-backed task is removed. A safe network remote preserves its path below `repos/`; local filesystem forms, raw empty/dot URL paths, Windows reserved or trailing-dot segments, and other unsafe/unparseable remotes use the registered name when it is a safe path segment. Only a valid repo identity that is unsafe as a cross-platform directory segment receives a deterministic sanitized-and-hashed fallback. Resume uses the path already recorded in the manifest, but refuses case-folded aliases before repo access.

Starting the same slug resumes the active task only when its repo set, checkout plan, backend, business membership, source identity, base refs, and task branches match. Use a new slug for a different topology. The slug is derived from the name given (see [Start and resume](cli-contract.md#start-and-resume)); a name with nothing ASCII left, such as one written only in Chinese, gets `task-<8 hex digits>` from its SHA-256, so pass an ASCII slug with `--workspace-name` for a readable one. A task an earlier version created from such a name has the slug `task` and is not resumed by that name any more: address it by its id or directory name from `ls --json`. `start` takes an active task whose slug is the given name exactly before it derives one, so the slug from `ls --json` resumes its task even where the derivation would not give it back (a slug that ends in `-`).

Worktree checkouts of `start`, `add-repo` and `child create` use Git parallel checkout (`checkout.workers`), `min(8, CPU cores)` workers by default; Git writes the files from several processes once at least 100 files are checked out. If a slow disk or an antivirus tool misbehaves under parallel writes, or a checkout needs to be serial for diagnosis, run `betty config set checkout-workers 1 --json`; `config set checkout-workers auto` restores the default and `config show --json` lists a configured value as `data.config.workspace.checkout_workers`. The value applies to the next command that creates a worktree and never rewrites existing checkouts. Provider checkouts and `dangerously-cursor-source` checkouts are not Git worktrees created by the core and are unaffected. See [Parallel checkout](cli-contract.md#parallel-checkout).

Recovery: a hand-edited `checkout_workers` outside 1–64 makes every command that reads the root config fail with `CONFIG_ERROR` (`config show`, `config set` for either key, `init` without `--repo-backend`, `start`, `add-repo`, `child create`), and that includes `config set checkout-workers auto`, which reads the file first. Fix or delete the `checkout_workers` line in `<agent-root>/.betty/config.yaml`, or run `init --repo-backend <backend>`, which replaces a config that cannot be used.

A selection with a checkout type supplied by a plugin needs that plugin loaded (see [Plugins](plugins.md#checkout-providers)). If a repo's checkout type has no loaded provider, `start` (new or resume) and `add-repo` fail with `CONFIG_ERROR` before they create the task, change its manifest, or run any Hook, while `status`, `ls` and `end` keep working. A provider may also run its own preflight (for example a required executable on `PATH`) at the same point, before any persistence; fix the reported cause and rerun the same command.

A new task also snapshots the workspace personal prompt: `betty prompt show|set|clear` manages `personal-prompt.md` under the agent root's `.betty/` config directory (honoring `--root`/`BETTY_ROOT`), and `start` stores its normalized content in `task.personal_prompt` (`null` when unconfigured) before the first surface render. Resume keeps the existing snapshot, so changing or clearing the workspace prompt alone affects only later tasks. To give the new prompt to existing tasks, preview with `betty prompt sync --json` and read `changed` (`agentsDrifted` marks an `AGENTS.md` in which more than the prompt changes), then run `betty prompt sync --all --execute --json`, or name the tasks. Read `failed` in the result: a task whose lock is held or whose manifest cannot be read does not fail the command, and running it again changes only what is left. Agent sessions that are already running may go on with the old rules until they are resumed. The `## User Instructions` section is a generated surface — hand edits to it are reported as drift and overwritten by `doctor --repair`, exactly like the rest of `AGENTS.md`. An unreadable prompt file fails `start` with a `CONFIG_ERROR` naming the path; fix the permissions or remove the file rather than editing the manifest.

Worktree recovery is automatic and conservative: an unhealthy task worktree is moved into `quarantine/` before a replacement is created from the mirror and authoritative origin. Quarantined content is never deleted automatically. The result of the command that moved it (`start`, `add-repo`, `restore-repo`) lists each moved checkout in `quarantined` with where it went (`path`) and the branch it was given (`quarantineBranch`, or `null`); a command that fails after it moved one lists them in `details.quarantined`. A worktree that holds submodule repositories cannot be moved (Git refuses, also after `git submodule deinit`, while the worktree's `modules/` directory exists, and for an embedded repository that `.gitmodules` does not register): the command fails with `BLOCKING_STATE` and `details.reason: "submodules-initialized"` without changing anything; `details.gitlinks` lists the paths of the repositories Git counts. Make the checkout healthy again (`doctor <task> --json` names the failing checks; switch back to the task branch, finish or abort a merge or rebase, or `doctor <task> --repair --execute --json` for origin and hooks path) so that the resume keeps it, or push the work in those repositories, run `git submodule deinit --all --force` in it and delete `details.modules`, move any other repository in `details.gitlinks` out of it, and re-run the command. A replacement keeps an existing task branch that still has commits outside the resolved base instead of resetting it. A provider checkout that fails while it is being created is not quarantined: the core removes what the failed provisioning created (when that removal itself fails, the provider's error is still reported and the next resume quarantines what is left), so after fixing the cause (for example a mistyped selector) the same command resumes without leaving a copy under `quarantine/` for each attempt.

For `dangerously-cursor-source`, a dirty source remains on its current branch. The result reports `sourceBranchStatus.status: skipped` and `reason: dirty-source-repo`; do not auto-stash, discard, or commit it.

`start <slug>` without any repository selection (or with the `--no-repos` alias) runs the same lifecycle with no repositories: the manifest records `repos: {}`, no `repos/` directory, mirror, or registry refresh is created, and only global Hooks run. `--base-ref`, `--seed-path`, `--repo-backend`, `--deps` and `--no-refresh-local` are rejected without a selection, and a selection that expands to no repository remains `CONFIG_ERROR`. Resume a repository-free task with the same `start <slug>`. Such a task can be initialized even in an agent root with no registered repositories.

## Add repositories

```bash
betty add-repo <task> --repo <repo> --json
```

The command constructs and validates every selected new manifest entry in memory before creating parent directories, refreshing local sources, or persisting anything. It then provisions selected new repos only, preserves `context/current-task.md`, regenerates task surfaces, runs doctor, and emits workspace.repos.added for the new-repo delta. Do not edit manifest entries by hand. Adding the first repo to a `--no-repos` task follows the same path and keeps the task identity, `context/`, and task-root drafts; unselected registered repos are neither refreshed nor mirrored. A child task refuses `add-repo` with `VALIDATION_ERROR`; create another child task from the parent instead.

`add-repo` records the new manifest entries before it provisions them. If provisioning fails, fix the cause and re-run `add-repo` with the same repos to finish them, or take them out with `remove-repo`. Until then every later `add-repo` fails its final doctor (`Task doctor failed after add-repo.`) even though it added its own repos; that error lists the unfinished repos in `details.incompleteRepos`, and its hint names one `add-repo` command that finishes all of them and, when `remove-repo` can take every one of them, one `remove-repo` command that takes them all out; either call alone clears the task. The `add-repo` command selects each repo the way the task holds it (`--business-repo <business>/<name>` for each business a repo joined through, `--repo <name>` otherwise), since `--repo` for a repo that came from a business is refused as a different selection. It provisions each repo with the base ref its entry records: when that base ref does not exist, take the repo out with `remove-repo` and add it again with the right `--base-ref`.

## Remove and restore repositories

```bash
betty remove-repo <task> --repo <repo> --dry-run --json
betty remove-repo <task> --repo <repo> [--force] --json
betty restore-repo <task> --repo <repo> --json
```

Worktree checkouts and the repositories of a checkout provider that supplies a `restore` block (standalone clones, see [Plugins](plugins.md#removing-and-restoring-a-providers-repositories)) can be removed and restored; a provider without it is refused before anything changes. A standalone clone can be a partial clone: building its restore point bundle may download the objects of the bundled commits, taking time and space that grow with `bundleCommits` in the plan, and a failed download or no network stops the command before anything is deleted. A clone also keeps every local branch and its stash entries in the restore point (stashes need `--force`). Always dry-run first and read `bundleCommits`: `plan[repo].blockers` lists what would stop the removal. Without `--force` uncommitted, untracked, protected ignored and unpushed work blocks; `--force` keeps it in the restore point (`context/restore-points/<repo>/<id>/`, with a Git bundle for commits and a `snapshot/` for files). A Git operation in progress is never forced through: finish or abort it in the checkout. Neither is a branch whose commit cannot be read (see [Branches that cannot be read](#branches-that-cannot-be-read)) or a stash that is not read completely (see [A stash that cannot be read](#a-stash-that-cannot-be-read)). The task branch of a worktree repo is never deleted and `end` does not delete it either for a repo already removed, so it stays in the shared mirror. Delete it by hand only when you no longer need the restore point and every commit on the branch is either pushed or inside that restore point's `repo.bundle`; deleting it earlier can lose unpushed commits. Check first:

```bash
git --git-dir <mirror> log <branch> --not --remotes --oneline                 # must print nothing, or only commits listed by the next command
git bundle list-heads <task>/context/restore-points/<repo>/<id>/repo.bundle   # the bundle's refs; git bundle verify <file> must succeed
git --git-dir <mirror> worktree list --porcelain                              # must not show branch refs/heads/<branch>
git --git-dir <mirror> branch -D <branch>
```

`--force` snapshots are written with `git diff --no-relative`, which needs Git 2.28 or later on the machine that runs `remove-repo`. Removing a worktree checkout unlocks it, renames it to `archive/.removing-<repo>-<id>` inside the task and runs `git worktree prune` on the mirror; the renamed directory is reclaimed in the background (a standalone clone is renamed and reclaimed the same way). If a repo was removed, added again with `add-repo` and you want the first checkout back: `betty remove-repo <task> --repo <repo>` for the new checkout (its restore point is newer), then `betty restore-repo <task> --repo <repo> --restore-point <old id>`; the ids are the directory names under `context/restore-points/<repo>/`, and the `add-repo` `restorePointHints` name the old one. Restore points are archived with the task and never expire. While an active task has a restorable worktree point of a repo, `cache rebuild` of that repo refuses (the point relies on the mirror for the task branch and the pushed commits). If the mirror was lost anyway (deleted by hand), `restore-repo` takes the missing commits from the bundle and, as a fallback, with one fetch of every branch of the task's `origin`; it fails with `details.missing` when a commit is in neither, and `details.fetch` carries the fetch's outcome: when the origin could not be reached, retry once it can.

Recovery: both commands are resumable. If one is interrupted or fails part-way, fix the cause and re-run the same command; it continues from the restore point, and a failed batch error names `removedRepos`, `failedRepo` and `pendingRepos`. A `remove-repo` whose final doctor fails because of other broken repos has removed what it was asked to: its error `Task doctor failed after remove-repo.` names `removedRepos`, `restorePoints` and `failingChecks`, and its hint gives the one `remove-repo` call for the repos whose checkout directory is gone (take every broken repo out in one call, not one repo per call). A killed `remove-repo` whose checkout is still in place deleted nothing: re-run it, and it inspects the repo again and makes a new restore point (blockers and `--force` apply as usual); the old point is marked `discarded` if it was `prepared` and `removed` if it was `removing`, so a `removing` point with the only copy of a snapshot stays usable with `restore-repo --restore-point <old id>`; one whose checkout is already gone is finished. A repo that cannot be removed because of an initialized submodule (`submodules-initialized`) needs its submodules' work pushed and `git submodule deinit --all` run in the checkout first; a repository that `.gitmodules` does not register, which `deinit` leaves and the hint names, has to be moved out of the checkout after its work is pushed, with its directory left empty. A killed command can leave the per-task workspace lock behind; as with `end`, a lock whose owner is dead is recovered automatically when no Hook run is unfinished, so re-run the same command; no `hooks unlock` is needed. `BLOCKING_STATE` "The checkout does not match its restore point." means a leftover checkout from an interrupted `restore-repo` is in the way; the hint holds the exact command that deletes it. A `restore-repo` that fails (for example a fresh clone of a standalone-clone repo cannot find the recorded commits, `GIT_CACHE_ERROR` with `details.missing`) removes only what it created; the bundle in the restore point is untouched for manual recovery with `git bundle unbundle`. If the failed `restore-repo` leaves a checkout at the path (one it kept because it was there before, or one it could not remove), the point stays `restoring` and the same command resumes it; otherwise the point returns to `removed`. A cleanup step that fails is named in `details.cleanupErrors` next to the original error. Both commands take the per-task operation lock, so `BLOCKING_STATE` for a lock means another `start`, `add-repo`, `end` or removal is running.

## Child tasks

```bash
betty child create <parent> <slug> --repo <repo> --input context/notes/<file>.md --dry-run --json
betty child create <parent> <slug> --repo <repo> --input context/notes/<file>.md --json
betty child status <child> --json
betty child return <child> --path result.md --dry-run --json
betty child return <child> --path result.md --path evidence --json
```

Commit the work in the selected parent checkouts first. A parent checkout with uncommitted changes, untracked files that Git does not ignore, or an unfinished merge, rebase, cherry-pick, revert or bisect fails with `BLOCKING_STATE` and lists them in `details.repos`; nothing is created. Every invalid selection (an `--input` outside the parent's `context/` or inside `context/runs/`, a missing path, a path that leaves its directory or goes through a symbolic link, overlapping inputs, or a tracked `--repo-local-file`) fails with `VALIDATION_ERROR`, and `details.problems` lists all of them at once; these are reported before a dirty checkout. Read the dry-run before executing: it shows each repo's `baseSha` and new `taskBranch` and the paths that will be copied. Name everything the child needs; nothing else of the parent is copied.

Like `start`, `child create` first reads the root config (`<agent-root>/.betty/config.yaml`), `--dry-run` included, for the checkout worker count of the child's worktrees (see [Parallel checkout](cli-contract.md#parallel-checkout)). A root config that fails validation returns `CONFIG_ERROR` before the parent is resolved, any Hook runs or anything is created; earlier versions did not read it here.

The parent must be an active task of the same agent root. If another command holds the parent's operation lock while the child is recorded, for example the parent's own `end`, or the parent has ended meanwhile, `child create` fails with `BLOCKING_STATE` after its before Hooks have run and removes the child directory: run it again when the parent is free; an ended parent can no longer get children. Copying is not atomic, so leave the selected materials unchanged until `child create` returns.

A child task cannot be resumed. If `child create` fails after the child's task files exist, its directory stays with a marked failure note in `current-task.md`, and `start` refuses its slug: run `end <child> --dry-run --json`, end it, then run the same `child create` again. This works whichever repo step failed: a checkout that was created but failed its origin check is ended like any clean checkout, and one whose `git worktree add` failed leaves no task branch, so the plan marks it `neverCreated` (see [End](#end)). A failure never changes the parent task.

The child and its parent never synchronize. `child status <child>` shows how far apart they are, per repo: `ahead` and `behind` in commits against what the parent has checked out now, `canFastForward`, what is not pushed (`unpushed`), and on which side something is not committed. It only reads and recommends nothing. To use newer parent commits, create a new child task; to bring child code into the parent, merge or cherry-pick its task branch into the parent branch after review. Hand back notes and evidence with `child return`, which copies into the parent's `context/child-results/<child>/` and needs `--replace` for paths it already copied. Look at `warnings` of the dry run first: it names the links in the Markdown files that will not work in the parent, with the `path` to hand back as well where that helps; correct the others in the child before it ends. Check yourself what it marks as `not-checked` and what it does not look at, such as links in HTML. Name every file that `result.md` links to, and leave out `--path evidence` when the child has no `context/evidence/`: one missing path fails the whole command. It holds the child's operation lock while it checks and copies, so it fails with `BLOCKING_STATE`, touching nothing, while the child's `end` or another operation on the child runs: rerun it afterwards, before ending the child. End the children before the parent: a parent's end dry-run lists its active children in `children`, and `--execute` refuses with `BLOCKING_STATE` until they have ended. A child's unpushed commits are checked like any task's, so push its task branch, or end it with `--archive-unpushed`, even after merging it into the parent locally. Local repo files copied into it that match a protected pattern, such as `.env.local`, are protected at `end` as in any task: end it with `--archive-untracked` or remove them first. Other copied ignored files are deleted with the task.

## Lifecycle Hooks and dependencies

Dependency installation is an explicit Repo Hook. Betty does not infer a package manager or automatically install anything. Commit `<repo>/.betty/hooks.json` for `workspace.create.after` and `workspace.repos.added`; global workspace Hooks live in user-config `hooks.json`, and those of a tool that builds on the CLI in `hooks.d/<integration>.json` beside it, with no root/workspace override or filter. A Hook runs only when its config sets `enabled: true`; Repo Hooks are maintained by the repository's owners and need no separate approval. To skip every Hook of a repository, set `hooks: false` on its entry in `repos.yaml` (or `repo add <name> ... --no-hooks`); start, add-repo, end and retry read it each time, so it also covers existing workspaces. The bundled Skill ships install examples and pitfalls in `references/hook-examples/`. See [Lifecycle Hook contract](lifecycle-hooks.md) for events, ordering, snapshot closure and failure semantics.

A repository-free task runs only global Hooks; once `add-repo` adds its first repository, that repository's `workspace.repos.added` Repo Hooks run as for any task.

```bash
betty hooks inspect /path/to/source-repo --json
betty hooks inspect --json
betty hooks plan <task> --event workspace.create.after --json
betty hooks status --task-id <manifest-task-id> --json
betty hooks wait --task <task> --timeout 1800 --json
betty hooks retry <run-id> --key reviewed-retry --json
```

Runs, snapshots and logs persist at `<agent-root>/hook-runs`, outside reclaimed workspaces. The directory is private to the user who runs the CLI (mode 0700); one an earlier version created with the default mode is tightened the next time a lock is taken or an event is prepared, unless another user owns it. When an async Hook goes on after `start`, `add-repo` or `child create`, the result names the command that waits for it in `hooksWaitCommand`, and so does a later `start` that resumes the task while the Hook still runs; `status <task>` then shows in `hooks` whether a run failed. Hook completion does not verify dependency readiness. `--deps auto|force` and all `deps status/wait/retry/run` commands fail with `DEPS_REMOVED`; `--deps off` is accepted with a deprecation warning and does not disable explicit Hooks.

## End

Always plan first:

```bash
betty end <task> --dry-run --json
```

The plan classifies paths and commits:

- `block`: tracked changes, dirty source repos, unreadable Git state, an ignored directory that `end` searches but cannot read completely, or non-empty quarantine. The repo of a provider whose checkouts are standalone clones (`usesMirror: false`), or of a checkout type that no loaded plugin provides when the checkout is not a linked worktree, is deleted whole, so it also blocks on its stash entries (`<stash-entries>`), as `remove-repo` does; the `errors` entry gives the count and a hint with the `git -C <clone> ...` commands that keep or clear them, or, together with `<unreadable-stash>`, says to mend the stash first; a stash that Git cannot list blocks as `<git-stash-failed>` with the failed command in `errors`, and one that is not read completely as `<unreadable-stash>` (see [A stash that cannot be read](#a-stash-that-cannot-be-read)). A worktree's stash, also that of a provider whose checkouts are worktrees of the shared mirror, lives in the mirror and does not block. A branch that would go and whose commit cannot be read blocks as `<unreadable-branches>` (see [Branches that cannot be read](#branches-that-cannot-be-read)). Every worktree and clone repo blocks on initialized submodules (`<submodules-initialized>`, with their `paths`), as `remove-repo` does, because teardown deletes their repositories: a clone holds them in its git dir, and a worktree in the mirror's record of it, which goes when the worktree is pruned (for a core worktree by the prune after the rename, for a provider's worktree of the shared mirror at the next prune of that mirror). The hint says to push each submodule's work first and then run `git -C <checkout> submodule deinit --all`, and names any repository that `.gitmodules` does not register, which `deinit` leaves (move it out of the checkout and leave its directory empty). An index that Git cannot list blocks as `<git-ls-files-failed>` with the failed command in `errors`.
- `archive`: untracked files that Git does not ignore, which are unsaved work even under a build-output name such as `dist/`, `build/`, `target/` or `coverage/`, and ignored files that match a protected pattern, such as local config, patches, captured data, and notes. This includes those inside an ignored directory, which Git reports as one entry: `end` looks inside it and lists each protected file, and each protected directory as a whole, that it finds, while the directory itself stays in `delete`. The search skips `.git` and the fixed build and cache names that `delete` always covers, such as `node_modules`, `dist`, and a virtualenv's `site-packages`; other ignored directories such as `vendor/` are searched, so a `cacert.pem` bundled there is listed as well.
- `delete`: ignored build output and caches, and untracked dependency installs and caches such as `node_modules/` or `.venv/`, reclaimed with the task sentinel. An ignored file inside an untracked directory that is archived whole is not listed; it goes into the archive with the directory.
- `__task-files__`: present only when the task root contains unmanaged top-level entries. Managed entries are `context/`, `repos/`, `archive/`, `quarantine/`, `AGENTS.md`, `CLAUDE.md`, `.cursor/`, and the canonical `.code-workspace`. Any other entry uses the same archive/delete classification as repo files, so a Prompt/configuration draft or a stray `dist/` is archived to `task-files/` while a stray `node_modules/` rides the sentinel. A `.claude/` directory is planned per entry: Claude Code's runtime lock `.claude/scheduled_tasks.lock` and an empty `.claude/` (listed as `.claude`) are `delete`, so a Claude Code session started at the task root no longer makes teardown require `--archive-untracked`; any other entry such as `.claude/settings.local.json` is listed as `.claude/<name>` and classified like any other entry, and a `.claude/` that cannot be listed is archived whole. This is what protects work products in repository-free tasks; repository-only tasks without unmanaged top-level entries never show the key, while a Claude Code session at the task root adds a delete-only `.claude/scheduled_tasks.lock` entry.
- `unpushed`: commits reachable from the task branch or the checked-out `HEAD` in worktree or provider-checkout repos that no remote-tracking branch or the recorded base commit contains. Tags do not count, because a tag can exist only locally. Teardown deletes the task worktree and branch, so these would be lost. For a standalone clone every local branch counts too, because the clone is deleted with all of them, and `unpushedBranches` names the branches other than the task branch that hold such commits; push or delete them with the commands `unpushedBranchesHint` prints, or keep them in the bundle with `--archive-unpushed`.
- `neverCreated: true`: marks a worktree or provider-checkout repo whose checkout was never created, which a `start`, `add-repo` or `child create` that failed part-way can leave in the manifest. Its directory is missing, no directory that betty did not create is under the task's `repos/`, `archive/` or `.cursor/` (betty creates only the registered checkouts, the directories that lead to them and `.cursor/rules` there; files and symlinks do not count), and, for a worktree, the shared mirror either does not exist or can be read and holds neither the task branch nor a worktree registered at that path, so there is nothing to protect: its lists stay empty and it does not block. A never-created repo registered under a reserved plan key still blocks with `<reserved-plan-key>`. A missing checkout still blocks with `<git-status-failed>` while such a directory exists, because it could be the checkout renamed or moved, and while its mirror cannot be read, still has the task branch or a registered worktree, or registers a worktree whose path cannot be resolved. First move a renamed checkout back to its registered path, and any other such directory either to the task root, where teardown plans it, or out of the task; teardown deletes any such directory still there without planning it, even after a rerun recreates the checkout. If the plan still blocks, rerun the same `start` or `add-repo` to finish the checkout, then plan again; a child task cannot be rerun (see [Child tasks](#child-tasks)).
- `executeBlockers`: present only when an earlier `end --execute` that was interrupted or failed left something that makes `--execute` refuse: a leftover `archive/<task-id>/` (`{ reason: "archive-exists", archiveRoot }`), or staging directories `archive/<task-id>.terminating-*` that still hold `protected-untracked/` or `task-files/` (`{ reason: "stranded-staging", staging }`). Either one sets `hasBlock: true`. The recovery for both is at the end of this section; `--execute` checks again.

`git worktree add -B` creates the task branch before it checks out the tree. When that checkout fails, for example because a smudge or LFS filter fails, `start`, `add-repo` and `child create` delete the branch again if they had just created it, so the plan marks the repo `neverCreated`. Earlier versions kept the branch, and the plan blocked with `<git-status-failed>`; a command killed during the checkout, or a failed `branch -D`, still keeps it. For a child task, which cannot be rerun, clear such a branch by hand. First run `end <child> --dry-run --json` and confirm that the repo's directory is missing and its only block is `<git-status-failed>`. Take `<mirror>` and `<task_branch>` from the repo's `cache` and `task_branch` in the child's `context/manifest.yaml`. Delete the branch only when it still points at the repo's `base_ref_resolved_sha` and no worktree has it checked out; then it holds no work:

```bash
git --git-dir <mirror> rev-parse --verify refs/heads/<task_branch>   # must print base_ref_resolved_sha
git --git-dir <mirror> worktree list --porcelain                     # must not show branch refs/heads/<task_branch>
git --git-dir <mirror> branch -D <task_branch>
```

Plan again and confirm `neverCreated: true` for the repo before `end --execute`.

Execute only after reviewing the plan:

```bash
betty end <task> --execute --json
betty end <task> --execute --archive-untracked --json
betty end <task> --execute --archive-unpushed --json
```

`--archive-untracked` is required only when protected files must be preserved. Source backend files are never archived or deleted by Betty; any source dirty state blocks execution.

Prefer pushing unpushed commits. When they should only be kept, `--archive-unpushed` saves them as `archive/<task-id>/unpushed/<repo>.bundle`. To recover, run `git bundle verify <bundle>` in a clone of the same repository, then fetch each ref listed in the result's `refs` into its own branch, for example `git fetch <bundle> refs/heads/<task-branch>:refs/heads/<new-branch>` or `git fetch <bundle> HEAD:refs/heads/<new-branch>`; `verify` reports prerequisite commits the clone lacks, such as a base commit that exists only in a local source repository. The check uses the refs from the last fetch: if commits that were already pushed still show as unpushed, run `git fetch origin` in that repo and plan again. If the branch was squash-merged and deleted on the remote and its remote-tracking ref has since been pruned (for example by `git fetch --prune`), its original commits show as unpushed again; bundle them to continue.

Teardown stages `context/`, `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/task-context.mdc`, the canonical `.code-workspace`, any unpushed-commit bundles, the protected untracked files it moves out of the repos, and unmanaged task-root entries under `task-files/` in a temporary `archive/<task-id>.terminating-*` directory. Of the four generated files, it stages only those that exist; a `start` that failed before rendering the task leaves none. If `context/` or one of these files cannot be copied, `end` removes the temporary directory again and fails with the path in `details.path`: usually the one in the task that could not be copied, or that of the temporary directory when `archive/` is not writable. Nothing was moved yet, so fix that path and retry. It keeps the directory, listed in `details.staging`, only when a file in it is no longer in the task or when it cannot be removed. Copy such a file back before you retry or run `gc`, which deletes the directory. `end --dry-run` shows beforehand how large `context/` is (`contextSize`). It then performs a final repo-state check, moves that directory to `archive/<task-id>/`, and renames the task root to `*.terminating-*`. If the final check finds changed state, `end` aborts with `BLOCKING_STATE`, puts the moved protected files back into their repos (and task-root files back at the task root), and deletes the staged directory. A path recreated in the meantime keeps its new content; the moved copy is written beside it as `<path>.betty-restored-<timestamp>` and listed in `details.restoredAside` with the repo name or `__task-files__` as prefix. If moving a protected file fails part-way, for example because a file cannot be read, `end` puts back the files already moved in the same way, deletes the staged directory, and fails with `BLOCKING_STATE`; `details.error` carries the underlying error. The same happens if moving the staged directory to `archive/<task-id>/` or renaming the task root fails, for example because `tasks/` is not writable; the task stays live, so fix the cause in `details.error` and retry. If `archive/<task-id>/` already exists, which only an interrupted or failed earlier run leaves behind, `end --execute` refuses instead of replacing it, and `end --dry-run` reports it in `executeBlockers` (`archive-exists`); copy anything you still need from it back into the repos and move it out of `archive/` first. Read-only directories inside a tree that `end` removes itself (moved protected paths, discarded staging or archives, and the task root with `--reclaim-sync`) or that `gc` removes are made writable and the removal is retried. The allowlist is the only filter on task-root entries: a user file whose name contains the `.terminating-` infix is still archived, since end's own sentinels never sit inside a live task root. A registered repository named `__task-files__` or `__quarantine__` blocks teardown with a `reserved-plan-key` error and is shown under the escaped plan key `__repo:<name>`; rename the repository to proceed. Renaming the task root is the logical commit point. It then appends the task's id, slug, workspace name, times, archive root, former task root, and repo names to `archive/index.jsonl`, so an archive can be found by slug or display name, and writes `archive/<task-id>/end-record.json` with the branch, commit, base commit and unpushed state of each repo.

After commit, worktree metadata is pruned and ended task branches are deleted from mirrors. Recursive disk removal runs in a detached background process, which makes read-only directories inside the tree writable when `rm -rf` fails and runs it again; if something still cannot be removed, the sentinel stays until `gc` removes it. `--reclaim-sync` requests removal before return; `reclaim.reclaimed === true` proves the disk was freed; a later Hook lock release failure may append `maintenanceError` without negating that result. Inspect the maintenance warning separately. Logical main-operation success can coexist with a reclamation or post-Hook error.

Interrupted sentinels are reclaimed idempotently. `gc` deletes the `*.terminating-*` entries under `tasks/` and `archive/`, but leaves an archive staging directory whose task's workspace lock a live process holds (`task-locked`: its `end --execute` may still be running) and one that still holds `protected-untracked/` or `task-files/` (`holds-protected-files`), and lists those in `skipped` with a `hint`. Such a directory is what an `end --execute` that was killed, or failed with an unexpected error, leaves after it moved protected untracked files: the task root is still live and those files exist only under `archive/<task-id>.terminating-*/protected-untracked/<repo>/` (files moved out of the repos) or `archive/<task-id>.terminating-*/task-files/` (unmanaged drafts moved from the task root; the task-root scan runs for every task, not only repository-free ones). While it exists, `end --execute` refuses with `BLOCKING_STATE` and lists it in `details.staging`, and `end --dry-run` reports the same directories in `executeBlockers` (`stranded-staging`). To recover:

1. `betty gc --dry-run --json` removes nothing and lists every sentinel: each staging directory with `holdsProtectedFiles` (the test `end` applies), `taskLocked` (true while the task's workspace lock is held by a live process) and `skipReason` (why a plain `gc` would leave it).
2. Wait until no entry you mean to remove is `taskLocked`; `gc` never removes those.
3. For each entry with `holdsProtectedFiles: true`, of every task, copy anything under `protected-untracked/<repo>/` that is missing from that task's repos back to its path, and anything under `task-files/` that is missing from the task root back beside it, or confirm that it is not needed.
4. `betty gc --delete-protected --json` removes them (or remove one directory yourself to leave the others); `betty gc --dry-run --delete-protected --json` first shows what it removes.
5. Retry `end --execute`.

A plain `gc` stays safe to run at any time: it removes task roots, staging directories without protected files and nothing a running `end` owns.

```bash
betty gc --dry-run --json
betty gc --json
betty gc --delete-protected --json
```

## Find and delete archives

After `end`, a task is in `archive/<id>`, so old links into `tasks/` no longer open. `betty archive show <task> --json` takes such a link as it is and gives the new place in `file.archivedPath`; it also takes the id, the slug or the old directory name. `betty archive ls --match <text> --json` searches all archives.

`archive/` only grows. To free space:

```bash
betty archive ls --sort size --limit 10 --json     # the largest; can take a minute on a cold disk
betty archive prune <id> <id> --json               # preview: size, and in protected what may be the only copy
betty archive prune <id> <id> --execute --json     # deletes them, or none when one has a problem
```

`protected` lists commits that were never pushed, protected untracked files, files of the task root and restore points. Get back what is still needed first ([End](#end) says how to fetch commits from a bundle), and then add `--delete-protected`. There is no way back. If the command is killed while it deletes, run `betty gc --json`: it removes what is left.

## Cache

```bash
betty cache inspect --json
betty cache fetch <repo> --json
betty cache rebuild <repo> --json
betty cache rebuild <repo> --execute --json
betty cache gc [<repo>...] --json
betty cache gc [<repo>...] --execute --json
```

`cache rebuild` refuses mirrors referenced by active worktrees. `cache gc` never prunes Git objects.
The refusal (`VALIDATION_ERROR`) names what still needs the mirror: `details.activeTasks` (active tasks whose manifest names it, compared with symlinks resolved, so either spelling of a root behind a symlink counts), `details.unreadableTasks` (active tasks whose manifest cannot be read: repair the manifest, whose error `status` and `doctor` name, then retry, and keep the task in `tasks/` until then, also to get past the refusal: its worktrees may use this mirror, the rebuild cannot see a task taken out of `tasks/`, and deleting the mirror would take their task branches and unpushed commits with it), `details.restorePoints` (restore points of worktree repos that `remove-repo` took out of an active task and that can still be restored: `restore-repo` the repo or end the task) and `details.worktrees` (existing worktrees registered in the mirror outside its pool, which no task names: remove the ones you no longer need with `git --git-dir <mirror> worktree remove <path>`; when Git cannot open the mirror, the hint says so and the paths are the worktrees named by the registrations' `gitdir` files, or a registration `<mirror>/worktrees/<name>` itself when its `gitdir` cannot be read: delete those by hand). A recorded path that cannot be resolved (a directory without permission, a symlink loop) refuses too, and so does a registered worktree it cannot tell is gone (only a missing one is), with `Cannot resolve a path that cache rebuild has to compare: <path>`, `details.path` and `details.code`: fix that directory's permission or the symlink, then retry; `cache inspect` still reports. `--execute` holds the mirror's lock from the check until the new mirror is cloned, and the pool's fill lock too (a repo without a pool directory gets it only for that time); while a fill runs it refuses (`A pool fill of <repo> is running.`): wait for `fill.running: false` in `pool status`, then retry.
`cache/metadata/last-fetch.json` only records when each mirror was fetched last; a damaged file is read as empty (every mirror is fetched on its next use and `cache inspect` shows `lastFetch: null`) and the next fetch writes it again, so it needs no repair. Its lock `last-fetch.json.lock` beside it is held for milliseconds and is reclaimed by the next command after 30 seconds.
`cache rebuild --execute` also removes the repo's [worktree pool](#worktree-pool) entries, which are worktrees of the mirror.

Mirrors are never repacked automatically: they keep `gc.auto=0`, `maintenance.auto=false` and `gc.pruneExpire=never`, and the task worktrees write their objects into the shared mirror, so loose objects and packs accumulate. `cache gc` reports them per mirror (`objects`, from `git count-objects -v`) and changes nothing; `cache gc --execute` maintains each mirror in turn under its mirror lock and the pool's fill lock with `git maintenance run --task=loose-objects --task=incremental-repack`, twice: every loose object, reachable or not, goes into a pack and its loose copy is deleted, small packs are repacked into larger ones, a multi-pack-index is written, and only packs whose every object is in a newer pack are deleted. incremental-repack is Git's incremental strategy: each run repacks only packs smaller than the second-largest one, at least two of them, so many packs of similar size go down by a few per run, while the multi-pack-index lets every lookup search one index whatever their number. It needs Git 2.30 or later. A mirror without a pack file, as one cloned from a local repository that was never packed, first gets loose-objects alone, because incremental-repack fails when there is no pack; a mirror without any object is done at once. A mirror whose lock another command holds is skipped (`mirror-locked`), so is one whose pool is being filled (`fill-running`) and one whose `objects/maintenance.lock` exists (`maintenance-running`: another git maintenance runs on it, or one that was killed left the lock; remove it once no git maintenance process runs on the mirror), and a failure of one mirror is reported in its `maintenance` and does not stop the others; `message` counts the outcomes and `hint` gives the complete command that maintains the mirrors left. Skipped mirrors leave the exit code at 0; a failed one makes the command fail with `GIT_CACHE_ERROR` (exit 4) once every mirror was attempted, and the whole result, `mirrors[].maintenance` of each included, is then in `error.details` on stderr. Maintaining a large mirror takes minutes, and meanwhile every command that clones or fetches it waits up to 60 seconds for its lock and then fails: run it when no task of that repo is being created or resumed.

Every call that opens a mirror (`start`, `add-repo`, `cache fetch`, `repo pull`, `cache rebuild --execute`) also sets the mirror's `remote.lfsdefault` to its maintenance remote `betty-source`, so that the Git LFS files of a repository are downloaded while its worktree is checked out (Git LFS 3.0 or later reads this setting; an older Git LFS still needs a single remote); the worktree then sets its own `remote.lfsdefault` to `origin`, so later `git lfs pull` and branch switches use the repository's own remote as before. A worktree created by an earlier version has no such override and uses the mirror's remote for later LFS commands; that differs from its `origin` only for a local-first entry, where `git -C <worktree> config --worktree remote.lfsdefault origin` restores the old default. A `start` that failed with `batch request: missing protocol` on an earlier version needs nothing else: re-run the same `start`, which normalizes the mirror and resumes the task. `pool fill` does not open the mirror; run `cache fetch <repo>` first for a mirror that an earlier version made, or set it by hand with `git -C <mirror> config remote.lfsdefault betty-source`.

## Worktree pool

A repo whose full checkout takes minutes can keep ready worktrees so that `start` and `add-repo` finish in seconds ([contract](cli-contract.md#worktree-pool)). It is configured per repo and off by default. Set it up on the machine that runs the tasks:

```bash
betty cache fetch <repo> --json            # the mirror must exist; a fill never clones
betty pool set <repo> --depth 1 --max-size 60g --json
betty pool status --json
```

`pool set` starts a background fill; building one entry takes about as long as a full checkout of the repo, at background priority (on macOS under `taskpolicy -b`, so its disk I/O is throttled behind the tasks'). `pool status` shows `entries.building` while it runs, `entries.ready[]` when it is done and `fill.last` with the outcome. After that, `start` and `add-repo` claim an entry, and each of them starts a fill that replaces it; `BETTY_POOL_AUTOFILL=0` stops that, and a scheduled `betty pool fill --background` can take over.

Sizing and tuning:

- `max_bytes` counts the apparent size of the files of the ready entries (`entries.ready[].bytes`, `bytes.used`); real use is a few percent higher (block size, the worktree's index), so leave headroom, and plan for `depth` times that size. A fill stops at the cap (`degraded: "disk-cap"`) and never deletes a ready entry to make room, so lowering the cap frees nothing by itself; lowering the depth does once `pool fill` trims the entries above it; `pool prune --all --execute` removes them all.
- Read `worktreePool[].ms` and `changedPaths` in the `start` and `add-repo` results for what a claim costs. If entries often fall back with `base-too-far`, the pool follows a different ref than the tasks start from (`config.baseRef`), or tasks are created too rarely for the pool to keep up: raise `--max-drift` only after checking that the switch (`ms.switch`) is still faster than a checkout.
- Heavy disk I/O on a shared machine is the real cost of a pool: a fill writes a whole tree. Keep `depth` low and fill outside busy hours with `BETTY_POOL_AUTOFILL=0` and a scheduled `pool fill`.

Troubleshooting:

| Observation | Meaning and action |
|---|---|
| `pool fill` returns `busy` | A fill of that repo runs (`pool status`: `fill.pid`). Wait for it. A lock of a process that is gone, or not renewed for 6 hours (a fill renews it after each entry), is taken over by the next fill. |
| `fill.last.status` is `failed` | `fill.last.error` says why: the origin cannot be fetched (a fetch of the followed base that takes more than 10 minutes counts as stalled, and the error ends with `timeout after 600000ms`; the next fill fetches again, and if it times out again, run `betty cache fetch <repo>`, which has no time limit, and fill again), or `a fresh checkout ... is not clean` because a Git filter or line-ending rule makes the checkout differ from its commit, which no pool can serve. Entries that are already ready stay usable. |
| `pool fill` returns `failed` with `Another fill took over the fill lock` | That fill had not renewed its lock for 6 hours (one entry took that long, or a Git step hung), so another fill took the lock over. It stopped and recorded nothing; `pool status` shows the other fill's outcome. Nothing to do. |
| `skipped`, reason `mirror-missing`, or `fill.last.error` says the mirror does not exist | Run `betty cache fetch <repo>`, then fill again. |
| `fill.interrupted` is not null | A fill died while it built that entry (killed or crashed). Nothing to do: the next fill, which the next `start` dispatches, removes the unfinished tree (`cleanup` lists it as `orphan-worktree`) and builds again; or run `pool fill`. `pool prune --execute` removes the tree too, but `fill.interrupted` stays until the next fill. |
| `fill.last.error` says the pool and the tasks directory are on different filesystems | A pool entry reaches a task by a rename, which cannot cross filesystems. Keep `cache/` and `tasks/` of the agent root on one filesystem. |
| `entry-corrupt` in a result | Someone changed or removed something under `cache/pool/<repo>/`. The entry was dropped and the next fill rebuilds it. Do not work inside pool entries. |
| `cleanup` lists items in `pool status` | Leftovers of a process that died: `pool fill` removes them before it builds, or run `pool prune --execute`. A `stale-lock` item is a worktree lock of a claim that died (see the next row). |
| `git worktree list` shows a worktree locked with a reason like `betty pool <repo>/<id> pid <pid> at <ms>` | A `start` or `add-repo` was killed while its claim moved the entry (a window of a fraction of a second). Normally nothing to do: once `pid` is not running (or the claim is older than 30 minutes) the next `pool fill` or `pool prune --execute` unlocks it, resuming the task unlocks its checkout before it is quarantined, and `end` unlocks it before it prunes, so no locked registration stays behind. The checkout of a killed `start` is detached at the base and not on the task branch; resume the task with the same `start <slug>`, which moves it into `quarantine/` (it holds nothing but the base, remove it to let `end` run) and checks out again, or end the task as it is: the checkout has no recorded base yet, so `end` lists the base commit as unpushed and needs `--archive-unpushed` (the bundle holds nothing of yours). Only if none of that can run: `git -C <mirror> worktree unlock <path>` and `git -C <mirror> worktree prune`. `pool fill` and `pool prune` never touch a lock with any other reason; only a checkout of the task itself is unlocked whatever its lock, by a resume that moves it into `quarantine/` and by `end` before it prunes. |
| `git worktree list` shows a worktree locked with a reason like `betty quarantine <repo> pid <pid> at <ms>` | A resume was killed while it moved that checkout into `quarantine/` (the move runs under this lock so that a concurrent `git worktree prune` cannot drop the checkout's record). `pool fill` and `pool prune` leave it alone. Re-run the resume (or the `add-repo` or `restore-repo` that was checking the repo out): it finishes the move, re-registering a copy under `quarantine/` that the lock still lists at the repo path (`git worktree repair`), removes the lock, renames a task branch left on the copy and lists the copy in `quarantined`. A lock whose copy is gone (deleted, for example by emptying `quarantine/` before the re-run) is removed too, so that the prune drops the record and the task branch it may hold is free again. While it is locked, `git worktree remove` refuses the copy without `-f -f`: unlock it first with `git --git-dir <mirror> worktree unlock <path>` once `pid` is not running; `end` removes the lock before it prunes. |
| `start` or a resume fails with `cannot move a locked working tree`, or `git worktree list` shows a lock with the reason `initializing` | A `start` was killed during its own `git worktree add`, and Git left that checkout locked. Re-run the same `start <slug>`: it unlocks the checkout and moves it into `quarantine/`, then checks out again. |
| Disk is needed back | `pool prune --all --execute` removes the ready entries. It does not stop a fill that is running (`fill.running` in `pool status`), and the next fill builds new entries again unless `pool set --depth 0` came first, so lower the depth, wait for `fill.running` to be false, then prune. |

To turn a pool off: `betty pool set <repo> --depth 0 --json`, then `betty pool prune <repo> --execute --json`. Removing `cache/pool/<repo>/` by hand is also safe; the next checkout or fill unregisters the vanished worktrees from the mirror. Before downgrading to a version without pool support, which ignores pools and never deletes them, prune with `--all --execute`.

## Recovery

### Stale cache lock

A mirror lock `<agent-root>/cache/locks/<repo>.lock` is held across `git clone --mirror` and `git fetch`. The next command reclaims it once the recorded process is gone, or once the lock is 6 hours old even while that PID runs (it is then taken to be a reused PID); a live holder is never reclaimed sooner, however long its clone, fetch or maintenance takes. A holder releases only its own lock: if its lock was reclaimed and another command holds it now, the release leaves the other command's lock alone. A release that cannot create the short reaper mutex `<lock>.reaper` beside the lock (no permission, a full disk) leaves its lock behind without failing the command; the next command reclaims it once that process has exited.

A command that waits 60 seconds for the mirror lock fails with `GIT_CACHE_ERROR` `Timed out waiting for lock` (exit 4) and `details.lockDir`, `details.owner`, `details.ownerAlive` and `details.retryable`. While the holder is running (`ownerAlive: true`, `retryable: true`) it is cloning, fetching, rebuilding or maintaining (`cache gc --execute`) the mirror, which can take minutes: the hint says to run the command again once that command ends and not to force the lock. When the holder is gone or unknown (`ownerAlive: false`: it died or released the lock after the wait began, or the lock has no readable owner file), `retryable` is `true` as well: the next command reclaims the lock when it starts, so the hint says to run the command again, and names `cache unlock <repo>` only for a lock that times out again. `retryable` is `false` only when this user cannot write `cache/locks/`, where no command can then take or reclaim a lock: make it writable first. The error has `details.subcode` `lock-held`, as every [lock error](cli-contract.md#subcodes) does.

Only when the command times out on the lock again, inspect `<agent-root>/cache/locks/<repo>.lock/owner`. If the recorded PID is gone:

```bash
betty cache unlock <repo> --json
```

It removes the lock only while that dead owner still holds it. If the next command reclaimed it in the meantime, the result is `removed: false` with `reason: "owner-changed"` and the new `owner`; check that owner before you do anything else. An `owner` of `null` means the lock was already gone or was being created again and has no owner file yet: run `cache unlock` again, or look at `cache/locks/<repo>.lock`, before anything else. If the command fails because it cannot create `<lock>.reaper` beside the lock (no permission, a full disk), nothing was removed: fix that, then run it again.

If the owner still appears alive but has been independently confirmed stale:

```bash
betty cache unlock <repo> --force --json
```

Never force-unlock a live mirror operation.

### Registry lock

`repo add`, `repo scan --write` and `init` change `<config dir>/repos.yaml` under the directory lock `<config dir>/repos.lock`. A command that waits more than 10 seconds for a live holder fails with `BLOCKING_STATE` and `details.owner` names the holder (pid and time); retry once that command is done. A lock whose recorded process is gone, or that is older than 30 seconds, is reclaimed by the next command on its own; no `unlock` command exists. If the owner is confirmed dead and a reclaim is not wanted, remove the `repos.lock` directory by hand.

The other root files have the same lock under the same rules: `businesses.lock` (`business add`), `config.lock` (`config set`, `init`) and `pool.lock` (`pool set`), all in `<config dir>`. The timeout is `BLOCKING_STATE` `Timed out waiting for the business registry lock`, `the config lock` or `the pool config lock`; retry, or remove the named lock directory by hand once its owner is confirmed dead.

### Leftover temporary task file

Generated surfaces and `context/current-task.md` are replaced by renaming a temporary copy `context/.<name>.tmp-<pid>-<hex>` over them (see [CLI contract](cli-contract.md#start-and-resume), task file writes). A crash between the write and the rename can leave that copy in `context/` while the file itself keeps its old content. Delete the copy, or leave it: `end` archives it with `context/`. If a generated surface is stale afterwards, `doctor --repair --execute` regenerates it.

### Interrupted Hook attempt

A `start`, `child create`, `add-repo` or `end` that got Ctrl-C, SIGTERM or SIGHUP while a synchronous Hook ran has stopped the Hook and needs no recovery: inspect what the Hook had done, then run the same command again, or retry the `failed` runs of an after event ([A signal during a Hook](lifecycle-hooks.md#a-signal-during-a-hook)). The rest of this section is for a command that was ended in another way, such as SIGKILL or a second Ctrl-C.

Inspect `hooks status <run-id>`, its log paths, and actual side effects. When the Hook still runs, `error` says so and names its process, which nothing stops for you. Unknown runs never replay automatically. Retry requires an explicit key and `--ack-unknown`. If no process still uses the workspace, `hooks resolve <run-id> --note <evidence> --execute` records manual abandonment without executing or undoing anything. A prepared attempt left by a veto/interruption can also be resolved, then retried using that child run ID, a new key and `--ack-unknown`. Prepared attempts cannot be retried directly; old abandoned records are never revived. Parent same-key retry only reads its existing child, even if prepared. Only the child named by the parent reservation may extend the chain; concurrent losers and orphans are refused and point to the reserved child or parent. Preserve old `context/deps` files as history; the removed installer does not read or modify them.

### Hook program rejected

On POSIX, a Hook whose interpreter, runner or native script cannot start directly fails planning with `CONFIG_ERROR`; `details.problem` names the file and reason. A rejected global `workspace.create.before` Hook blocks every `start` that creates a new task (resuming does not replay creation Hooks), and `end` plans its destroy and failure Hooks before teardown, so a rejected one blocks `end`. A rejected `workspace.create.after` or `workspace.repos.added` Hook leaves the completed `start` or `add-repo` in place; the same message appears as that event's `error` in the result's `hooks`. To print `hookOrder`, `start` and `add-repo` dry-runs, and a `start` that must first return a confirmation request, plan the global after and failure Hooks up front, so a rejected global one fails them with the same `CONFIG_ERROR`. Fix the named file (for example add `#!/bin/sh`, or `#!/usr/bin/env node` for an interpreter or runner script, or use a complete build for this CPU in place of a truncated or foreign one), point `interpreter` or the runner at a native executable, or set `enabled: false`; on any POSIX platform other than macOS and Linux on x64, arm64, arm, ia32, ppc64, riscv64 or s390x, every script and runner Hook is rejected, so disable them there. Then confirm with `hooks plan <task> --event <event> --json` or `end <task> --dry-run --json`. A retried run is checked only when it starts and records a `failed` run whose `error` names the problem.

### Hook record retention

`<agent-root>/hook-runs` grows with every lifecycle operation and is never cleaned automatically. Preview, then prune ended tasks whose newest Hook record is older than the retention window (default 30 days):

```bash
betty hooks prune --json
betty hooks prune --older-than 30 --execute --json
```

A task is kept while its directory exists, while any run other than a never-started `prepared` one is unfinished (for example `unknown`), while any operation is unfinished, and while its records are newer than the cutoff; `skipped[].reason` names the first of these that applies; on execute, a live `operation:<slug>` owner reports `operation-locked`. Resolve unknown runs (`hooks resolve`) or abandon interrupted operations (`hooks abandon`) first when their evidence is no longer needed. That records a new timestamp, so the task reports `retained` until the window passes again; a smaller `--older-than` (for example 0) prunes it sooner. Do not retry runs of a listed task while `hooks prune --execute` runs. Workspace locks and lock-resolution evidence are never pruned.

### Mirror source mismatch

The check compares the mirror's `betty-source` URL with the registry source after both pass through the same `url.<base>.insteadOf` rules, so a rule in your Git config that rewrites the source (for example `https://example.com/` to `git@example.com:`) does not cause it. The mirror's remote may also be the other source of the same registry entry (its `local_path` when the command resolved the `git_url`, or the reverse): that is not a mismatch. A remote on the `local_path` is pointed at the `git_url` once a command resolves that; a remote on the `git_url` stays, and a command that resolves the local clone fetches it by its path. A remaining mismatch means the mirror really points at another repository or location.

Do not delete or rebuild a mirror while active worktrees reference it. Either end every referencing task, or—after verifying repository identity—correct the private maintenance remote:

```bash
git -C <mirror> remote set-url betty-source <git_url-of-the-registry-entry>
betty cache fetch <repo> --json
```

The error's hint prints the first command with the paths and the URL filled in. The URL is the entry's `git_url` when it has one, because the remote of a mirror belongs there: a remote on a local clone's path makes the resume of every task that recorded another clone refuse the mirror. Only an entry without a `git_url` gets its local path. `details.expected` is the source the failed command resolved, which for a `local-first` entry is the local clone, so it can differ from the URL in the hint.

Use `cache inspect` to identify active references. Once none remain, `cache rebuild <repo> --execute` is allowed; it still refuses while a task manifest cannot be read, an active task still has a restorable worktree restore point of the repo, the mirror registers a worktree that no task names, a recorded mirror path cannot be resolved, or a pool fill of the repo runs (see [Cache](#cache)).

### Branches that cannot be read

`end` blocks with `<unreadable-branches>`, and `remove-repo` with `unreadable-branches`, when the commit of a branch cannot be read, or when the log of a branch names commits that nothing else has although the branch is gone or somewhere else. This holds for any local branch of a standalone clone, and for the task branch and the checked-out branch of a worktree. An interrupted write, a full disk or a synchronized directory can cause it. The commits are often intact, or those before the damaged place are, but nothing names them except the branch and its log, so they would be lost with the checkout. `--archive-unpushed` and `--force` do not get past this.

The plan lists every branch in `branches` (`detail` for `remove-repo`) with its `cause`, what Git said and the `commit` to keep. `commit` is `null` when it is not known for sure, mostly because the end of the log is damaged. `lastSeen` is then the newest commit in the log that is there, and later ones can exist, so look for them first. The hint has the commands with the paths filled in: for each of one or two branches, and for more one example of each `cause`, with and without a `commit`, which goes for every branch with the same one. Put the name and the `commit` of each branch into it, not those of the example.

When many branches are damaged at once, look for one thing that damaged them all, such as a pack that is gone or a copy that is not complete. Bring back the missing objects from a backup or another checkout of the same repository instead of mending each branch. Copy only objects, not `refs` or `packed-refs`: those of a backup can be older than the logs here, and a branch that is back at an older commit hides that later ones are lost. `<repository>` is the `.git` of a clone or the shared mirror, and `-n` keeps what is there:

```bash
cp -Rn <backup>/objects/. <repository>/objects/                  # when cause is commit
```

Then plan again. For what is left, the commands depend on the cause:

| `cause` | What is wrong | Get the commits back | Let go of the branch |
| --- | --- | --- | --- |
| `commit` | The commit is missing | `git -C <checkout> fetch origin <lost commit>` when it was pushed; or set the branch to `commit`, the last one before it | `git -C <checkout> update-ref --no-deref -d refs/heads/<branch>` |
| `commit` | The commit is damaged | The same. `fetch` stops at the damaged object, so move its file away first | The same; `git branch -D` fails here |
| `file` | The branch's file is empty or damaged, or its name is not allowed | `echo <commit> > <file>`. For a name that is not allowed, make a new branch at `commit`, and then remove the file | Remove the file and the log; Git has no command for a branch whose file is empty or damaged |
| `gone` | The branch is not there, but its log is, with commits that nothing else has or damaged | `git -C <checkout> update-ref --no-deref refs/heads/<branch> <commit>`; when a `<branch>.lock` is left and no Git is running, remove that first | Delete the log: `rm <log>` |
| `moved` | The branch is there, but its log says that it was at a commit that nothing else has, and Git did not take it away from there: its file was lost, and `packed-refs` had an older commit, or it was made anew | Make a new branch at `commit` | Delete the log: `rm <log>` |
| `moved`, without a `commit` | The log goes on after the commit that the branch is at, with something that cannot be read. After a power loss this is what is left of a later commit when `packed-refs` had this one | Look for the last commit, make a new branch at it, and only then delete the log, whose end stays damaged | Delete the log: `rm <log>` |
| `permission` | The file or the log, or a directory they are in, may not be read | `chmod -R u+rwX <file>`, or the topmost directory that may not be entered | |
| `name` | The name is not UTF-8 | `git -C <checkout> branch -m "$(printf '<octal>')" <new-name>` | `git -C <checkout> update-ref --no-deref -d "$(printf '<octal>')"` |

When `commit` is `null`, look for the last commit yourself. `git fsck` lists the commits that no branch has, only the last of each line of them. The log of the branch tells what was there before. It is a text file, which Git cannot show while the branch is damaged: in a clone `.git/logs/refs/heads/<branch>`, that of a task branch in the mirror:

```bash
git -C <checkout> fsck --no-reflogs                              # the commits that no branch has are dangling
git -C <checkout> show --no-patch <commit>                       # tells what one is
cat -v <log>                                                     # the newest commit is last, in the second column
git -C <checkout> update-ref --no-deref refs/heads/<branch> <commit>   # sets the branch to it
```

`git fsck` lists nothing when a branch is at a damaged object. Move the file of that object away then, and run it again. In a log that is damaged two lines can have run together, because Git goes on in a line that has no end, and `cat -v` shows bytes that were never written as `^@`.

Keep `--no-deref` in these commands. A branch can be a symbolic ref to another one, and without the option Git deletes or moves that other branch. Follow the order of the hint: when you stop in between, the next run still finds the commits.

Then plan again. What was kept is listed in `unpushed` like any other commit and can be pushed or archived. Move away only the file of a single loose object (`objects/<two characters>/<the others>`), never a pack: a pack holds many commits.

Not everything is seen. The check covers branches and not tags or other refs, as the check for unpushed commits does; the stash of a standalone clone has [a check of its own](#a-stash-that-cannot-be-read). Git does not mention a symbolic ref that leads to a damaged ref outside of `refs/heads/`. For a worktree the logs of other branches in the shared mirror are not looked at; they stay there. What leaves no trace in the log of a branch is not noticed either:

- A branch is gone, and so is its log, or it had none: `core.logAllRefUpdates` is `false`, the repository is a copy without `logs/`, or it stores its refs in the reftable format.
- The last lines are gone from the log as a whole. The `commit` that the plan gives is then the last one that is left in it, which can be an older one.
- A branch is there at an older commit, and its log is gone, cannot be read at all, or is damaged at its end while the last line in it that can be read led to another commit than the one that the branch is at. The end of a log is also damaged when Git had written the branch and a power loss took the line about that, so this alone is no sign.
- A branch went on from an older commit after that came back. This leaves a gap in the log like the one that `git gc` leaves when it clears old lines away.

One case can block although the branch was deleted on purpose: Git deletes the log of a branch with the branch, but not that of a symbolic ref that led to it. It is the same when the branch was renamed. When its commits are needed no more, delete that log as the hint says. These leave the same traces as a loss as well:

- The last line was taken out of a log with `git reflog delete`, after the commit before it was replaced.
- The power went right after such a commit or a `git reset`, and the line about it did not reach the disk.
- The subject of the last commit has two full names of commits next to each other, with a space in between, and neither is on the branch any more, as in `squash <commit> <commit>`. It looks like the end of a line that ran into this one. After the next commit it does not block any more.
- The last commit was amended with a date far in the past, and then `git gc` cleared the line about it away, because it goes by that date.

Nothing is lost then, and the hint has the command that deletes the log, or a branch to make first when a commit is still needed.

### A stash that cannot be read

`end` blocks with `<unreadable-stash>`, and `remove-repo` with `unreadable-stash`, when the stash of a standalone clone is not read completely. The entries of a stash are the lines of its log, `.git/logs/refs/stash`, the newest last, and `.git/refs/stash` names the newest. `git stash list` leaves out what is damaged there and mostly succeeds, so the plan says how many entries Git lists (`listed`), how many the log has or names (`logged`), and what is wrong (`entries`). `--archive-unpushed` and `--force` do not get past this. The stash of a worktree is in the shared mirror, stays there and is not looked at.

Each line of the log names the commit of its entry and, in the first column, that of the entry before it. So the log shows by itself that a line is gone from the middle, or that Git wrote two entries into one line because the first had no end. After a power loss `refs/stash` can be at an entry that is not the last one of the log, because `packed-refs` still had that. When others were stored after that, the log has what is left of a line in front of them, although they go on as if nothing was gone.

The hint has the commands with the paths and commits filled in. Which of them work depends on the `cause`:

| `cause` | What is wrong | Get the entries back | Let go of them |
| --- | --- | --- | --- |
| `file` | `refs/stash` is empty, damaged or gone, and the log has entries, or it names one that is not the last one there | `echo <newest commit> > <clone>/.git/refs/stash` names the last one again, and Git lists them. Before that, the log gets an empty line, which is taken out last (see below) | `rm -f` for both files; `git stash clear` leaves a damaged `refs/stash` |
| `log` | The log is gone, empty or damaged as a whole | One command adds an empty line to the log, sets `refs/stash` to a part of the newest entry that is known, and stores that entry and what the damaged lines still name with `git stash store`. `git fsck --no-reflogs` lists the others as dangling commits, which can be stored then. Take the damaged and empty lines out last. When nothing was found, no line is left and that command fails: let go of the stash then | `git update-ref --no-deref -d refs/stash` |
| `log` | Lines of the log are damaged or missing | When no line is damaged, or `refs/stash` names another entry than the last one of the log, add an empty line to the log first (see below). Store what is missing again. When `refs/stash` names an entry that the log lacks, let it name the newest one that the log has first, in the same command. Take the damaged and empty lines out last. When there is still a line that does not name the one before it, `git reflog expire --rewrite --expire=never --expire-unreachable=never refs/stash` closes that gap and takes no entry away | The same |
| `permission` | One of the two files may not be read | `chmod -R u+rwX <file>`, or the topmost directory that may not be entered | |
| `commit` | The commit of an entry is missing or damaged | Copy the missing objects from a backup or another copy of the clone | `git reflog delete --updateref --rewrite 'refs/stash@{<n>}'`; `git stash drop` fails here |
| `content` | A tree, a file or the index of an entry is missing; Git lists it and cannot apply it | The same | The same |

- `git stash store` does nothing, and does not say so, for the commit that `refs/stash` names already. That is why the ref is set to another commit first, and in one command with `store`: in between nothing names that entry. When both files are damaged, the hint does the same with the entry that `packed-refs` still has: Git goes back to that one, so `git fsck` does not list it.
- One damaged place can have held several entries, and of lines that are gone together only the last is named by the next one. The hint says that there can be more unless the lines that are left in the log prove that all entries are known. Look with `git fsck --no-reflogs` then, before you go on: once the log is mended, nothing shows any more that an entry is gone.
- `git fsck --no-reflogs` lists every commit that no ref names, also entries that are not missing and other old commits. Compare it with `git stash list --format='%H %gs'`: only what is not in that list can be missing. Without `--no-reflogs`, Git does not list an entry that a line of the log still names in its first column. After `git gc`, that can be all that is left of it.
- So the hint often says it although nothing is missing, and it costs one look at what `git fsck` lists. It is a proof when Git can have written every line, each begins with the entry of the one before it and `refs/stash` names the last. There is none when `refs/stash` cannot be read, when the last line of the log has no end, or when Git can read no line of the log or it has none: whatever came after that is not known. That nothing is said is no promise either: what leaves no trace is listed below. When a line is damaged, it has to be as long as Git writes it for its entry, which the lines around it name as well, or to be the first and nothing but NULs. No proof is, for example, two entries in one line, or a first line that is damaged where it begins: others can have been in front of it, or have expired.
- An entry that somebody took out with `git reflog delete`, without `--rewrite`, looks like a line that is gone. Store it again and delete it after the last step with `git stash drop`, which leaves no trace of it. When its commit is gone as well, only the gap is left, which the last command of the hint closes.
- Keep to the order of the hint. A damaged line is taken out last, because the clone is refused for as long as it is there. When no line is damaged, or something else shows that entries can be missing and will not after a command, the first command adds an empty line to the log, which Git never writes and does not read. So you can stop after any command, also when one fails halfway: the clone stays refused, and the hint says what is left to do.
- Do not run `git gc`, `git maintenance run`, `git stash drop`, `git stash pop`, `git stash branch` or `git reflog expire` before all of that is done, except where the hint says so. Each of them writes the log anew, without its empty and damaged lines. After that the clone is no longer refused, although entries are missing, and `end` deletes them with it. Git can also run `git gc` by itself, for example after `git commit` or `git fetch`, when there are many loose objects.
- So when the plan has `<stash-entries>` as well, leave the entries that Git lists alone until the stash is mended and the command was run again.
- An entry is never pushed, so `git fetch` cannot bring it back. Copy with `cp -Rn <backup>/objects/. <clone>/.git/objects/`, which keeps what is there. A damaged object has to be moved away first; move only its own file, never a pack.
- Take out the entry with the highest number first, because the numbers of the older ones change.

When only the commit of an entry is lost, what it held is often still there. `git fsck --no-reflogs` then lists a dangling tree with the changed files, a dangling commit `index on ...` and, for `git stash push --include-untracked`, one `untracked files on ...`. Make the entry again from them, after the old one was taken out:

```bash
commit=$(git -C <clone> commit-tree <tree> -p <index commit>^ -p <index commit> [-p <untracked files commit>] -m "<message>")
git -C <clone> stash store -m "<message>" "$commit"
```

The check looks whether every object of an entry is there, and not whether the content of each file is intact; `git stash pop` and the bundle of `remove-repo --force` fail for such a file and lose nothing.

Three losses are not noticed:

- Both files are gone. Nothing is left that tells of the stash.
- The newest lines are gone from the log as a whole, and `refs/stash` does not name the newest entry any more. When it is damaged or gone, the clone is refused because of that, but the plan does not tell of the entries of these lines. When it went back to exactly the entry that is now the last in the log, because `packed-refs` had that, and nothing else is wrong with the log, nothing shows it, also not when others were stored after that.
- The oldest lines are gone from the log as a whole, which then looks like one from which entries expired. When there are NULs instead of the first line that is left, exactly as many as it had bytes, its entry is known from the next one, but nothing tells of those before it.

The reftable format is not one of these three. Such a repository has neither file, so there is nothing to compare with: what Git lists is taken for complete, an entry that Git leaves out is not noticed, and only the content of those that it lists is checked.

### Leftovers in the agent root

```bash
betty doctor --json
```

Without a task, `doctor` reads the agent root and lists the `*.terminating-*` leftovers in `tasks/` and `archive/`, the directories in `tasks/` without a manifest, which `ls` and every other command leave out, and the tasks whose manifest cannot be used. It changes nothing and exits 0 whatever it finds. Each item has `nextCommand`, to be copied as it is:

- `betty gc --json` for a leftover that `gc` deletes. Look at `since` first: right after an `end`, the leftover is still being deleted in the background and needs nothing.
- A command that looks, for a leftover that `gc` leaves. Then go on as in [End](#end).
- `rmdir` for an empty directory without a manifest. For one that is not empty, a command that lists its files, and never one that deletes: a `start` that was killed usually leaves only empty directories, but anybody can have put work there. Once you know what it is, move it out of `tasks/` or delete it.
- `betty doctor <task> --json` for a manifest; [Invalid manifest or config schema](#invalid-manifest-or-config-schema) says how to repair it.

It does not add up sizes, and does not look at locks (`hooks locks`) or Hook records (`hooks prune`).

### Quarantine accumulation

Resume can leave preserved repositories under `<taskRoot>/quarantine/`, each with its branch renamed to `quarantine/<slug>/<repo>/<ms>-<id>` in the shared mirror (a worktree that was on its task branch; any other keeps its branch). The result that moved them lists them in `quarantined`: `{ repo, path, quarantineBranch }` per checkout. A worktree checkout is unlocked before it is moved there, whatever its lock (a `start` killed during its own `git worktree add` leaves Git's `initializing` lock), so a locked checkout no longer fails the resume; a move that a killed resume left half done is finished by the next one, which lists that copy in `quarantined` too. Inspect and export anything needed. Teardown remains blocked until quarantine is empty. Betty never assumes quarantined content is disposable: emptying `quarantine/` does not delete those branches, and `end` lists them in `worktreePrune[].quarantineBranches`; delete a branch with `git --git-dir <mirror> branch -D <branch>` once nothing on it is needed.

### Child with a broken manifest

`end` refuses a parent with `BLOCKING_STATE` when the manifest of a child cannot be read but still states the parent. `children` has the child as `{ name, root, error }`. Repair its manifest as the next section says, or upgrade betty for the subcode `unsupported-file-version`, end the child, then the parent.

When the manifest cannot be repaired, move the child away, but save its commits first, because Git stops working in its checkouts once the parent has ended:

```bash
git -C <child-directory>/repos/<repo> log --oneline HEAD --not --remotes
git -C <child-directory>/repos/<repo> bundle create <child-directory>/<name>.bundle HEAD --not --remotes
git -C <child-directory>/repos/<repo> rev-parse --git-common-dir     # the shared mirror of a worktree
mv <child-directory> <a-place-outside-of-the-agent-root>/
betty end <parent> --dry-run --json
```

The first command lists the commits that no remote has; for a checkout without any, there is nothing to bundle. A push does as well. `<repo>` can have several parts, such as `team/web`; `<name>` is only the last one, because the bundle goes into a directory that is there. When two repositories end in the same part, give each bundle a name of its own, or the second replaces the first. To get the commits back, run `git fetch <name>.bundle HEAD:refs/heads/<new-branch>` in a clone of the repository.

This saves what `HEAD` has. Other branches and stash entries of a worktree stay in the shared mirror, whose path the third command prints as long as the child is in its place. They are listed there together with those of other tasks:

```bash
git --git-dir <mirror> branch
git --git-dir <mirror> reflog refs/stash
```

A standalone clone, whose `.git` is a directory, has them in itself and takes them along.

### Invalid manifest or config schema

Betty reads config schema v2 and manifest schema v3 only. Do not bypass validation. Follow [Manifest Schema](manifest-schema.md), validate `status` and `doctor`, then resume normal operations.

A root file or a manifest that is not valid YAML (`repos.yaml`, `businesses.yaml`, `config.yaml`, `pool.yaml`, `context/manifest.yaml`) fails the commands that read it with `CONFIG_ERROR` (exit code 3): `details.filePath` is the file, `details.line` and `details.column` the position the parser stopped at, and `details.reason` the parser's text with the lines around it. Fix that spot and change nothing else; a manifest is the task's source of truth, so restore it from a copy when it is damaged beyond a typo. For `config.yaml`, `init --repo-backend <backend>` replaces a file that does not parse or validate, but not one that a newer version wrote (`unsupported-file-version`): upgrade for that one. A damaged `repos.yaml` (or `businesses.yaml`) can be moved away and its entries registered again with `repo add` or `repo scan --write`; `pool.yaml` can be deleted. `ls` does not fail on a task whose manifest does not parse: it lists the task as `{ name, root, error }` (the `error` of a failure envelope, `error.details.filePath` naming the manifest) next to the readable ones and exits 0, so check each entry for `error` and fix that manifest. Keep the task in `tasks/` until then; `status <name>` still resolves it by its directory name and fails with the same `CONFIG_ERROR`, and `doctor <name>` fails as before (exit code 1, `VALIDATION_ERROR`, a failing `file:context/manifest.yaml` check).

## Caller Hooks and operation recovery

Caller prompts never hold an operation open. Exit 6 (`HOOK_CONFIRMATION_REQUIRED`) from `start`, `child create` or `end` means nothing ran: perform `error.details.prompts` in order, then rerun the same command with `--confirm <token>`. Exit 6 again with `staleConfirmation` means a Hook, repository Hook switch, executor or selection changed; perform the new prompts before confirming. `callerFollowUps` in a result, or in `error.details` of a failure, are prompts to perform after the command returned; keep outputs of destroy-after and failure follow-ups outside the task, whose workspace may already be gone. Use `--dry-run` with the same `--hook-executor` to read the whole `hookOrder` first.

Interrupted mutations with Hook runs retain the logical reservation as `unknown` operations. Use `hooks operation <id>` with the returned operation ID, including after reclamation. Inspect actual effects/processes, then preview `hooks abandon <id> --note <evidence>` and execute only when the inspection supports abandonment. This does not kill, roll back or prove success. Dead operation owner locks auto-recover. End, remove-repo and restore-repo can also recover a dead-owner runId=null workspace lock when the task has no unfinished Hook runs in any cwd; other workspace/run acquisition requires hooks locks/unlock. Runner lookup/config failures name the user-global agent-runners.json; interactive launch.yaml profiles are not runner adapters. See the bundled lifecycle contract for the complete protocol.


### Interrupted zero-run lifecycle operations

A new start/add-repo/child create/end recovers a dead-PID operation:<slug> lock and writes
lock-resolutions evidence. Live PIDs still block, and so does a reused PID where the
lock does not say which process it meant (`processIdentity`). Only unknown operations
with empty runIds in all events and no associated orphan run auto-abandon with a
resolution note. Any prepared/disabled run still needs hooks abandon.
`end`, `remove-repo` and `restore-repo` can recover a dead-owner workspace lock with runId=null when no unfinished task Hook runs remain, including snapshot-cwd runs; a never-dispatched `prepared` run whose operation record is succeeded, failed or abandoned does not count as unfinished. This is distinct from zero-run operation abandonment. Other workspace/run acquisition remains manual (`hooks unlock`).


When rerunning add-repo with the same compatible selection, a requested repo
already saved in the manifest but missing or still unmaterialized is provisioned
again and included in addedRepos. Completed existing repos stay no-op; unrelated
repos are not added to the recovery set. Existing path/quarantine/doctor safety
checks still apply; no Hook run from the interrupted operation is replayed.
Whenever a full worktree checkout is recreated (on `start` resume or add-repo
recovery, or after quarantining a checkout that was not on its task branch), a
task branch that still has commits outside the resolved base is checked out
without reset and keeps its recorded baseline (or records its fork point with
the resolved base when none was saved); only a branch contained in the resolved
base is reset to it.

Recovery is performed only by executing lifecycle commands; dry-run and
status/plan/operation/locks observation do not write recovery state. Missing or
malformed event evidence remains manual. Add-repo dry-run reports the same
requested recovery set as execution (rechecked under the lock). A healthy
non-source checkout with a missing baseline saves observed HEAD without reset;
a source dirty-checkout null baseline is legitimate. See the [Hook recovery
contract](lifecycle-hooks.md) for complete boundaries.
