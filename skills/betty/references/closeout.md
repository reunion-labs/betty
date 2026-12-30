# Closeout details

Read this file when the `end` dry run shows blocks, when you need to read the `block`/`archive`/`delete`/`unpushed` classification, when protected files or unpushed commits must be archived, when `end --execute` failed or was interrupted, when you must confirm the disk was freed, when you look for an ended task or are asked to delete archives, or when the user asks what is left on the disk. The basic flow (dry-run first, what `archive` means, which actions need the user's confirmation) is in the "Closeout" section of `../SKILL.md`.

```bash
betty end <task> --dry-run --json
betty end <task> --execute --json
betty end <task> --execute --archive-untracked --json   # only after the user confirms
betty end <task> --execute --archive-unpushed --json    # only when the user confirms the commits merely need to be kept
betty end <task> --execute --reclaim-sync --json
betty gc --dry-run --json                               # removes nothing: what gc would delete or skip
betty gc --json                                         # skips staging directories that hold protected files
betty gc --delete-protected --json                      # read "Staging directories an interruption leaves" below first
```

## How the dry run classifies

What blocks and what `unpushed` lists are in the "Closeout" section of `../SKILL.md`. In addition:

- `unpushed` is judged by the result of the most recent fetch; tags do not count, because a tag may exist only locally.
- Untracked files that Git does not ignore are unsaved work even under the generic build-output and cache names `dist`, `build`, `target`, `coverage`, `.cache` and `.rush-temp`, so `build/webpack.cdn.conf.js` or an unignored `dist/` is in `archive` and needs `--archive-untracked`. Untracked dependency installs and caches (`node_modules`, `.next`, `.turbo`, `.venv`, `site-packages`, `dist-packages`, `.gradle`, `.pnpm-store`, `.parcel-cache`, `common/temp`, `.rush/temp`) and every ignored path under one of these names are in `delete`. To keep build output out of the archive, add it to `.gitignore` and dry-run again.
- Ignored directories: Git reports an ignored directory as a single item without listing its contents, so the dry run enters such directories to look for protected files and directories and lists each one into `archive` (a protected directory is listed as a whole), for example `secrets/.env.local` when `.gitignore` says `secrets/`; the directory itself is still in `delete`. The search skips only `.git` and fixed build and cache directory names (such as `node_modules`, `dist`, a virtual environment's `site-packages`), while other ignored directories such as `vendor/` are still checked, and a bundled `cacert.pem` and the like inside them are also listed into `archive`.
- When an ignored directory cannot be fully read, it is listed in `block`, and the `reason` in `errors` is `ignored-directory-unreadable`: tell the user that directory, the user decides whether to fix permissions or delete it, and then dry-run again.

## Notices that do not block

- `contextSize` is the size of `context/`, which goes into the archive as a whole: `bytes`, `files` and the five `largest` direct children. When it is large, tell the user which child it is (often `context/evidence` or `context/runs`), and let the user decide whether something is to be deleted first. `truncated: true` means that the count stopped early, so the numbers are lower bounds, and `unreadable` names directories that could not be read: `--execute` cannot copy those, so have their permissions fixed first.
- `unreadableManifests` names the tasks of the agent root whose manifest cannot be read (`code`, `subcode`) and does not show this task as the parent. One of them may be a child all the same, for example when the damage is in that very line, and `end` does not stop for it. Before you run `--execute`, look at each one: `betty ls --json` gives the error and the file. With `subcode` `unsupported-file-version`, upgrade the CLI and dry-run again; otherwise ask the user whether it is a child task of this one.

## Plugin-provided clones

A plugin-provided checkout is a standalone clone when its plugin says so (`usesMirror: false`; for a checkout type that no loaded plugin provides, when it is not a linked worktree), and `end` deletes it whole, with everything only the clone holds. The dry run protects that as `remove-repo` does. A worktree's other branches and stash live in the shared mirror and are not affected; that includes a plugin-provided checkout that is a worktree of the shared mirror.

- Other local branches: `unpushed` also lists the commits of every local branch of the clone that no remote-tracking branch or the base commit contains, and `unpushedBranches` names the branches other than the task branch that hold them. Tell the user the branch names. Push the ones that are needed, delete the ones nobody needs, or keep them in the bundle with `--archive-unpushed` once the user confirms; `unpushedBranchesHint` (and the refusal of `--execute`) prints the `git -C <clone> push origin <branch>...` and `git -C <clone> branch -D <branch>...` commands.
- Stash entries: `<stash-entries>` in `block`, with `count` in the `errors` entry. Ask the user whether to apply each entry and commit or push the result (`git -C <clone> stash pop`, newest first) or drop it (`git -C <clone> stash drop`), then dry-run again. Never drop an entry without the user's confirmation. When `<unreadable-stash>` is in `block` as well, leave these entries alone until that is mended and you have dry-run again (next item). `<git-stash-failed>` means Git could not list the stash (the failed command is in `errors`): `<unreadable-stash>` beside it says why; without it, tell the user, who repairs the repository, then dry-run again.
- A stash that is not read completely: `<unreadable-stash>` in `block`. `git stash list` leaves out a damaged entry without a word, so do not trust its list: `listed` and `logged` in the `errors` entry say how many entries Git lists and how many the log has or names, and `entries` what is wrong. Tell the user, and do this first, before you apply or drop the entries that are listed. `git stash pop`, `git stash drop`, `git gc`, `git maintenance run` and `git reflog expire` write the log of the stash anew without its damaged and empty lines; then `end` no longer refuses the clone and deletes what is missing with it. So run none of them before the hint is done, except where it says so. The hint has the commands, which differ by `cause`; for more than two entries it has one example of each. Do all that it says, in its order, before you dry-run again: once the log of the stash is mended, nothing shows any more that an entry is missing. When it says that there can be more entries, look through what `git fsck --no-reflogs` lists with the user before you take the damaged and empty lines out of the log, which is the last step. An entry that the user took out on purpose with `git reflog delete` is reported too: store it again and drop it after the last step, as the hint says. Never delete `refs/stash`, its log or an entry without the user's confirmation.
- The `hint` of each `errors` entry prints these commands with the clone's path, ready to run; `--execute` repeats the hints in its error.

## Initialized submodules

`end` deletes the repositories of initialized submodules with every checkout it removes: a standalone clone keeps them in its own git dir, and a worktree (also a plugin-provided checkout that is a worktree of the shared mirror) keeps them in the mirror's record of that worktree, which goes when the worktree is pruned. The repository's `git status` does not show a commit made inside a submodule once the repository records it, so the dry run blocks on every initialized submodule, pushed or not, as `remove-repo` does. A source-backed repo is not removed and not checked.

- `<submodules-initialized>` in `block`, with `paths` in the `errors` entry: each submodule whose path holds a repository, also a repository added with `git add` that `.gitmodules` does not register. A conflicted submodule that was never checked out holds no repository and is not listed; its unmerged path blocks on its own.
- Ask the user to push the work in each submodule, then run `git -C <checkout> submodule deinit --all`, then dry-run again. Push before deinitializing: `deinit` keeps a submodule's repository (inside the clone, or in the worktree's record in the mirror), and `end` does not check it once the submodule is deinitialized.
- `deinit` leaves a repository that `.gitmodules` does not register, and the hint names it: once its work is pushed, move it out of the checkout and leave its directory empty.
- `<git-ls-files-failed>` means Git could not list the checkout's index (the failed command is in `errors`), so the dry run could not look for every submodule: tell the user, who repairs the repository, then dry-run again.
- The `hint` prints the commands with the checkout's path, ready to run; `--execute` repeats it in its error.

## Branches that cannot be read

`<unreadable-branches>` in `block` means that the commit of a branch cannot be read, or that the log of a branch names commits that nothing else has although the branch is gone (`cause` `gone`) or at another commit (`moved`), or that something damaged comes after the commit in its log that the branch is at (`moved` as well): any local branch of a standalone clone, the task branch or the checked-out branch of a worktree. The commits that only it holds are not in `unpushed`, and neither `--archive-unpushed` nor the `--force` of `remove-repo` can save them, so nothing gets past this but mending or deleting what is left of the branch. `branches` in the `errors` entry has every such branch with its `cause`, what Git said and the `commit` to keep. When that is `null` it is not known for sure, and `lastSeen` is only the newest commit that the log still shows.

- Tell the user which branches they are and that commits may be lost with them. Work through the hint in its order: get the commit back, else keep the commits before it, and only then delete. Never delete a branch, or the file or log of one, without the user's confirmation.
- The hint covers each of one or two branches. For more it has one example of each `cause`, so take the names from `branches` and do for each what the example with the same `cause` says. The commit in an example is that of its branch only: use the `commit` of each branch, because a branch that is made again at another commit hides that its own are lost. A branch without a `commit` needs the example that says "commit not known". When many commits are missing at once, first ask the user for a backup or another checkout of the repository: bringing back the missing objects mends all of them. Copy no `refs` and no `packed-refs` from it, because they can be older than the logs.
- The hint has the commands for this checkout, with `<commit>` and `<new-name>` for you to fill in. `git branch -D` is not among them, because it fails for a damaged commit and does not find a branch whose file is damaged. Keep `--no-deref`: without it Git changes or deletes the branch that a symbolic ref leads to.
- When the hint says that there can be later commits, never set the branch to `lastSeen` before you looked. `git -C <checkout> fsck --no-reflogs` lists the commits that no branch has, only the last of each line of them, and `git -C <checkout> show --no-patch <commit>` tells what one is. Show the user which ones could belong to the branch and let the user choose. When the hint says to delete the log after that, do it only once the commit is in a branch; when there was none to keep, the user has to agree that the log goes.
- When Git stops at a corrupt loose object, move only the file of that object away, and keep it. Never move or delete a pack (`objects/pack/`): it holds many other commits.
- Then dry-run again. The commits that were kept are now in `unpushed` like any others: push them, or archive them with `--archive-unpushed`.

## Repositories whose checkout was never created

A start, add-repo or child create that failed midway may leave in the list a worktree repo whose checkout was never created. Such a repo is marked `neverCreated: true` in the plan with all lists empty and does not block (when the repository's registered name is exactly the reserved key described below, `<reserved-plan-key>` is still listed and blocks) when all of these hold:

- the directory does not exist;
- there is no directory in the task directory's `repos/`, `archive/` or `.cursor/` that betty did not create (it creates in these places only registered checkouts, the parent directories leading to them and `.cursor/rules`; files and symlinks do not count);
- (for a worktree repo) the shared mirror does not exist, or the mirror is readable and contains neither the task branch nor a worktree registered at that path.

When the directory is missing but there is still such a directory in those places (perhaps a renamed or moved checkout), or the mirror cannot be read, the mirror still has the task branch or a worktree registered at that path, or the path of a worktree registered in the mirror cannot be resolved, it still blocks with `<git-status-failed>`. Handle it in this order:

1. First move a renamed checkout back to the registered path, and move other such directories to the task root (closeout will list them in the plan) or out of the task: closeout does not inspect such directories left in these places, and even if a rerun rebuilds the checkout they would be deleted along with the task directory.
2. If the dry run still blocks afterwards, rerun `start` or `add-repo` with the same arguments to rebuild the checkout (a child task cannot rerun, handle it as [child-tasks.md](child-tasks.md#when-creation-fails) says), and then dry-run again.

## Unmanaged task-root files: `__task-files__`

Besides each repo's plan, the dry run may also give a `__task-files__` section: the managed top-level entries are only `context/`, `repos/`, `archive/`, `quarantine/`, `AGENTS.md`, `CLAUDE.md`, `.cursor/` and the dynamic `<workspace>.code-workspace`, and any other top-level entry (a zero-repo task's prompt/configuration drafts, research files) is treated as a task artifact.

- Git ignores nothing at the task root, so a path segment hitting a fixed dependency or cache name (such as `node_modules`) goes to `delete` and is reclaimed with the sentinel, and the rest, build output such as `dist/` included, go to `archive`, copied at execution to `archive/<task-id>/task-files/`, reusing the same `--archive-untracked` switch, the final rescan and the interrupted put-back semantics (identified in `details.restoredAside` with the `__task-files__/` prefix).
- A task-root `.claude/` is planned entry by entry: Claude Code, when run at the task root, leaves `.claude/scheduled_tasks.lock`, which is only a runtime lock and, like an empty `.claude/`, goes to `delete` and is removed with the task, needs no `--archive-untracked` and no separate request to the user to archive it; the other entries under `.claude/` (such as `settings.local.json` or `skills/`) are listed as `.claude/<name>` and classified as usual.
- The judgment looks only at the managed allowlist: a file whose name contains the `.terminating-` infix (such as `prompt.terminating-notes.md`) is still archived as usual, and a real sentinel never appears inside an active task root.
- A task with no unmanaged top-level entries has no such key, and the plan has no such entry; a repository task in which Claude Code was run at the task root usually has the key with only `delete` entries, where `requiresArchiveUntracked` is false and, with no other block, `--execute` can run directly.

## Reserved keys

`__task-files__` and `__quarantine__` are reserved keys: if a registered repository itself has such a name, its plan is listed under the unambiguous escaped key `__repo:<repo name>`, `block` contains `<reserved-plan-key>` and a `reserved-plan-key` error is reported, and `end --execute` refuses to run, so the registered repository must be renamed first.

## Child tasks

When the task still has active child tasks, `--execute` refuses with `BLOCKING_STATE` and lists them in `details.children`. A child whose manifest cannot be read is among them, with `error` instead of `id` and `slug`, when its file still names the parent ([child-tasks.md](child-tasks.md#a-child-whose-manifest-cannot-be-read)); for the others see `unreadableManifests` in [Notices that do not block](#notices-that-do-not-block). The closeout rules of a child task itself are in [child-tasks.md](child-tasks.md#ending).

## Unpushed commits

The refusal and the push-first and `git fetch origin` rules are in the "Closeout" section of `../SKILL.md`. When the user confirms the commits merely need to be kept and you used `--archive-unpushed`:

- The commits are written as a Git bundle to `archive/<task-id>/unpushed/<repo>.bundle`, and the result's `unpushedBundles` lists the path, the refs actually stored in the bundle (`HEAD` and/or the task branch, and for a plugin-provided clone its other local branches) and the commits.
- To restore, in a clone of the same repository first run `git bundle verify <bundle>` (it lists the prerequisite commits that the clone lacks), then `git fetch <bundle> <ref>:refs/heads/<new branch>`.
- After the remote squash-merges and deletes the branch, if the corresponding local remote-tracking branch has also been cleaned (for example after `git fetch --prune`), the original commits are listed as `unpushed` again, and after confirmation are likewise kept with a bundle.

## What happens when execution fails

- When the final check finds that a repository's state changed, `end` aborts with `BLOCKING_STATE`, puts the already-moved protected files back into the original repo, and discards the staged archive. If a path was recreated in the meantime, the new content is kept and the moved copy is placed beside it as `<path>.betty-restored-<timestamp>` and listed in the error's `details.restoredAside`; tell the user these paths, and the user decides how to merge.
- When `context/` or a generated file of the task cannot be copied, `end` fails with `UNEXPECTED_ERROR` and the path in `details.path`: usually the one in the task that could not be copied, or that of the staging directory when `archive/` is not writable. Nothing was moved yet, and the staging directory is removed again: fix that path (for example its permissions, or a pipe or socket in `context/`), then retry. When the error has `details.staging`, an array with one path, that directory stayed, because a file that was copied is no longer in the task or because it could not be removed. Tell the user, and copy back what is missing from the task before you retry or run `gc`: a plain `gc` deletes this directory, and `gc --dry-run` shows it with `holdsProtectedFiles: false`.
- When moving protected files fails midway (for example a file is unreadable), the moved files are likewise put back and the staged archive discarded, and it fails with `BLOCKING_STATE` with the underlying error in `details.error`; retry after fixing.
- The same applies when moving the staged archive to `archive/<task-id>/` or renaming the task root fails (for example `tasks/` has no write permission): the files are put back, the new archive deleted, the task stays usable, and you retry after fixing per `details.error`.
- When `archive/<task-id>/` already exists (only a previously interrupted or failed closeout leaves it), `end --execute` refuses directly and does not overwrite, with the directory in `details.archiveRoot`; first ask the user to confirm the files in it have been retrieved, then move it out of `archive/`.
- The dry run already reports both leftovers of an earlier run (this one and the staging directories below): `hasBlock` is `true` and `executeBlockers` holds `{ reason: "archive-exists", archiveRoot }` and/or `{ reason: "stranded-staging", staging }`, so deal with them before `--execute`.

### Staging directories an interruption leaves

If `end --execute` is interrupted before completing or fails with an unexpected error, the task root still exists, and the protected files already moved away may exist only in `archive/<task-id>.terminating-*/protected-untracked/<repo>/` (moved out of a repository) or `archive/<task-id>.terminating-*/task-files/` (unmanaged drafts moved out of the task root; the task-root scan runs for every task, not just zero-repo tasks).

- As long as such a directory contains either of the two (a directory that cannot be looked into, for example one without search permission, counts as containing them), `end --execute` refuses with `BLOCKING_STATE` and lists it in `details.staging`; its hint names `betty gc --dry-run --json`, which removes nothing and lists every leftover staging directory with `holdsProtectedFiles`, then `betty gc --delete-protected --json`.
- To handle it, first ask the user to confirm, copy the files missing from the repo back to their original repo path and put the files missing from the task root back into the task root, then delete that directory and retry `end --execute`.
- A plain `betty gc --json` does not delete it: it leaves every staging directory that holds protected files (`skipped[].reason: "holds-protected-files"`) or whose task's workspace lock a live process holds (`"task-locked"`: that task's `end --execute` may still be running and writing the directory), and its `hint` says what to do. `betty gc --delete-protected --json` deletes the ones that hold protected files, of all tasks at once (never a `task-locked` one): ask the user before running it, and run `betty gc --dry-run --json` first, which deletes nothing. Each of its `sentinels` with `kind: "archive-staging"` carries `taskId`, `holdsProtectedFiles` (the same test as `end`: for one task, the entries with it true are the paths of that task's `stranded-staging` blocker), `taskLocked` and `skipReason` (why the run with the same `--delete-protected` would leave it). Run `--delete-protected` only once the files of every entry with `holdsProtectedFiles: true` have been copied back or are not needed, whichever task it belongs to. Other staging directories, which hold neither, do not block `end`, and a plain `gc` removes them.

### Locks an interruption leaves

A killed `end` can leave an operation lock, a workspace lock and an unfinished operation record. Rerunning `end --execute` recovers a dead-PID `operation:<slug>` lock, and takes over a workspace lock whose owner has exited when no Hook run of the task is unfinished (a never-dispatched `prepared` run of an operation that already succeeded, failed or was abandoned does not count); a dry run only observes and recovers nothing. When the rerun still reports a lock, or `A lifecycle operation still owns this workspace.`, identify the lock as [hooks.md](hooks.md#which-lock-is-it) says and handle it there.

## What is left on the disk

`betty doctor --json` without a task lists it for the whole agent root, read-only. Show the user the items before you run anything that deletes.

- `leftovers`: the entries of `gc --dry-run`, with `since`, the time in the name. Those with `skipReason: null` go with one `betty gc --json`. A recent one with `kind: "task"` is still being deleted in the background after an `end`: look again later instead of running `gc`. One with `kind: "pruned-archive"` is what an interrupted `archive prune` left of an archive that the user wanted deleted. For `holds-protected-files` and `task-locked`, go on as in [Staging directories an interruption leaves](#staging-directories-an-interruption-leaves).
- `withoutManifest`: directories in `tasks/` that `ls` does not show. An empty one goes with the `rmdir` in `nextCommand`. For any other, `nextCommand` lists up to 50 of its files, and prints nothing when it has only directories, as a killed `start` usually leaves it. Tell the user what is in it; the user decides whether to move it out of `tasks/` or delete it. betty has no command for that.
- `brokenManifests`: tasks with a manifest that cannot be used. They are no leftovers: their checkouts can hold work. `betty ls --json` has the file, the place in it and the repair in the `error` of each. With the subcode `unsupported-file-version`, upgrade the CLI and do not edit the file.
- `unknownKeys`, only when there are any: keys in the files of the root that this version ignores, misspelled or of a newer version. A misspelled one can be meant to turn something off or to limit it, and until it is corrected the default applies: tell the user which keys they are before you go on.
- `notChecked` names what it does not look at: locks (`hooks locks`) and old Hook records (`hooks prune`). It gives no sizes either.

## After the commit point

Renaming the task root to `*.terminating-*` is the commit point of closeout. After that the task is logically gone:

- A line is appended to `archive/index.jsonl` (id, slug, workspace name, creation and end times, archive directory, former task directory, repos). To find an ended task, use `archive show` or `archive ls` instead of reading this file ([Ended tasks](#ended-tasks)). A command that is given the id, slug, directory name or former path of an ended task also names the archive, in `error.details.archived` (`details.subcode` `task-archived`). The result's `archiveIndex` is the path of that file, and it is `null` when the append failed, which does not affect the end.
- `archive/<task-id>/end-record.json` is written (the result's `endRecord`, `null` when that failed, which does not affect the end either). To say later what a task ended with, read it instead of the manifest: `ended_at` and for each repo `task_branch`, `branch`, `head`, `base_ref_resolved_sha` and `has_unpushed_commits` (as of the last fetch before the end; `null` for a source-backed repo). The result's `logDir` is the directory of the record of the run itself.
- The worktree metadata and the task branch are cleaned from the mirror (a lock on a checkout of the task, such as one a killed `git worktree add` left, is removed first). `worktreePrune[].taskBranches[].result` says what became of each task branch: `deleted`, `absent`, or `failed` with Git's `stderr` (the branch stays; the end still succeeds). `worktreePrune[].quarantineBranches` lists the `quarantine/<slug>/<repo>/...` branches of quarantined checkouts, which are never deleted automatically; delete one with `git --git-dir <mirror> branch -D <branch>` once nothing on it is needed. The recursive disk deletion runs by default in the background, read-only directories included; when something still cannot be deleted, a `*.terminating-*` marker is left and `gc` cleans it later.
- When you need the disk to be freed by the time the command returns, use `--reclaim-sync` and judge the disk freed by the returned `reclaim.reclaimed === true`.
- When the later Hook lock release fails, the result may also carry `maintenanceError`; keep the real reclaim result and check that lock-maintenance warning separately.

## Ended tasks

```bash
betty archive show <id, slug, old directory name or old path> --json
betty archive ls --match <text> --limit 10 --json
betty archive prune <id>... --json                                  # preview, changes nothing
betty archive prune <id>... --execute --json                        # only after the user has seen the preview
betty archive prune <id>... --execute --delete-protected --json     # only after asking the user a second time
```

- To open an old link such as `.../tasks/task-fix-login-a1b2c3d4/context/notes/plan.md`, pass it to `archive show` as it is: `file.archivedPath` is where the file is now, `null` when it was not archived (a file that Git tracked is in the repository). This also works when the agent root was moved since.
- `archive show` gives what the task ended with: `repos` with branch, `head` and `hasUnpushedCommits`, `paths` to the usual files, and `bundles`. How to get commits back from a bundle is in [Unpushed commits](#unpushed-commits).
- When a slug is `task-ambiguous`, show the user `details.archived` (newest first) and pass the id.
- `archive ls` has `protected` for each archive, the kinds of content that may be the only copy of work. Sizes are only measured with `--size` or `--sort size`, which can take a minute; `truncated: true` means that the numbers are lower bounds.
- `archive prune` deletes for good. Run it only when the user names the tasks to delete; never pick archives by age or size on your own. Pass ids: a slug is refused, and so is a path or a name that leads to something else (`path-elsewhere`), such as a path in another agent root that this one was copied from. Show the user the preview first: `size` and, above all, `protected`. When `requires` has `--delete-protected`, say what would be lost (`kind`, `files`, `items`) and ask again for that alone.
- One problem fails the whole command and nothing is deleted: `details.problems` lists the reasons. For `lock-held` or `hook-running` with `retryable: true`, run it again later. For `task-active`, an `end` was interrupted: finish that first (see [What happens when execution fails](#what-happens-when-execution-fails)). Do not delete a directory by hand to get around a refusal without asking the user.
- When the command fails halfway, `details.removed` has what is gone and `details.failed` the rest; a `leftover` is removed by `betty gc --json`.
