# Removing and restoring repositories

Read this file when a repository is no longer needed in a task and you want it out of the workspace while keeping a way to get it back, when you want to restore a repository removed earlier, or when an `add-repo` result carries `restorePointHints`.

```bash
betty remove-repo <task> --repo repo-b --dry-run --json
betty remove-repo <task> --repo repo-b --json
betty remove-repo <task> --repo repo-b --force --json
betty restore-repo <task> --repo repo-b --json
betty restore-repo <task> --repo repo-b --restore-point <id> --json
```

`remove-repo` takes the repository out of the workspace (manifest, `AGENTS.md`, `.code-workspace` and the checkout on disk) and leaves a restore point; never delete the directory or edit the manifest by hand. Worktree checkouts and the checkouts of a plugin that supports it (a standalone clone whose provider supplies a `restore` block) can be removed and restored. A repo whose checkout type comes from a plugin without that support is refused with `VALIDATION_ERROR` before anything changes, a repo whose type no loaded plugin provides is `CONFIG_ERROR`, and `dangerously-cursor-source` repos, child tasks and archived or terminating tasks are `VALIDATION_ERROR` too. `--repo` is required and may repeat. Neither command runs lifecycle Hooks, but both take the same operation lock as start/add-repo/end, so a concurrent run returns `BLOCKING_STATE`.

## Removing

- Dry run first: it changes nothing. Read `bundleCommits` for each target: a standalone clone may be a partial clone, so building its bundle can download objects of the bundled commits over the network, taking time and space that grow with `bundleCommits`; if the download fails or the network is down the command fails and nothing is deleted. Read `hasBlock`, `requiresForce` and `plan[repo].blockers` (`{ reason, forceable, hint? }`).
- Without `--force`, tracked changes, untracked files that `end` would archive, protected ignored files, unpushed commits and, for a standalone clone, stash entries (`stash-entries`) make the real run return `BLOCKING_STATE` with the whole plan in `details.plan`, and the whole batch stays untouched. Untracked files under a build-output name such as `dist/` that Git does not ignore count as untracked files. Ignored build and cache artifacts and untracked dependency directories such as `node_modules/` never block; they are discarded. A stash of a standalone clone that Git does not read completely (`unreadable-stash`) blocks also with `--force`, because the restore point could not hold it: see "Plugin-provided clones" in [closeout.md](closeout.md#plugin-provided-clones). A branch whose commit cannot be read (`unreadable-branches`) blocks also with `--force`: see "Branches that cannot be read" in [closeout.md](closeout.md#branches-that-cannot-be-read).
- Confirm with the user before `--force`: it keeps uncommitted changes, unpushed commits and protected files in the restore point (`snapshot/`, `repo.bundle`) but removes them from the workspace, and ignored build/cache artifacts and untracked dependency directories are discarded (listed in `discarded`). `--force` only passes blockers with `forceable: true`. A Git operation in progress (merge, rebase, cherry-pick, revert, bisect), unmerged index entries (`unmerged-entries`), a directory that is not a Git checkout, and a failing `git status`, `git log` or `git ls-files` (`git-ls-files-failed`) are never forceable: finish or abort them in the checkout first. A repository with an initialized submodule cannot be removed (`submodules-initialized`, not forceable): push the submodule's work, then run `git submodule deinit --all` in the checkout. `detail` also lists by path a repository added with `git add` that `.gitmodules` does not register, which `deinit` leaves and the hint names: once its work is pushed, move it out of the checkout and leave its directory empty.
- A worktree repo's task branch is never deleted: it stays in the shared mirror, and `end` does not delete it for a repo that was already removed. A standalone clone's local branches go with the clone and are recorded in the restore point, which is self-contained: its bundle holds every commit the base lacks, pushed or not, with stashes under `--force`, and the sparse-checkout scope is recorded, so it can be restored after the remote branch is deleted. A worktree bundle holds only the unpushed commits, so while the task is active and such a point can still be restored (`removed`, `removing` or `restoring`), `cache rebuild` refuses to delete that mirror (`details.restorePoints`): restore the repo or end the task first. If the mirror was deleted by hand, `restore-repo` takes missing commits from the bundle and then from one fetch of every branch of the task's `origin`; a commit that is still missing fails it with `GIT_CACHE_ERROR` and `details.missing`, and the point stays `removed`; `details.fetch` shows whether that fetch reached the origin, and if it did not, retry once it can. Snapshot patches do not depend on the user's Git configuration, are test-applied while the point is made, and a snapshot that cannot be applied fails the command with nothing deleted. The checkout is renamed to `archive/.removing-*` and reclaimed in the background.
- Removing the last repo leaves the same zero-repo workspace as a `start` without selection (`repos: {}`, no `repos/`). The default Constraints line of `context/current-task.md` (exactly as the generator writes it) switches between its repo and zero-repo wording with the manifest; a line the user edited is left alone.

## Restore points

A restore point is `context/restore-points/<repo>/<id>/` (`restore-point.json`, maybe `repo.bundle` and `snapshot/`). It is archived with the task by `end`, never expires, and is never edited by hand. The newest point is the one with the greatest id; entries in that directory that are not ids are ignored, and a new point always gets an id after the newest one, even when the clock stepped back. `restorePoints[repo]` in the result is `{ id, path, state, recovered }`.

## Restoring

`betty restore-repo <task> --repo <name>` (dry run first to read `plan[repo].steps`). The target must be out of the manifest with a newest restore point in state `removed`. The checkout is rebuilt (a worktree goes back on its recorded task branch, and unpushed commits come back from the bundle), the original manifest entry is written back, and the snapshot that a `--force` removal kept is applied to the working tree again: staged changes first, then unstaged changes, then the untracked and ignored files, so uncommitted changes return to where they were. HEAD, branch and `git status` are then verified against the restore point, and a difference fails the restore (`verification` in the result has what was observed). A point recorded with `checkout.present: false` is checked out again the way `add-repo` does, with no verification.

- A second run is a no-op (`alreadyRestoredRepos`); no restore point is `VALIDATION_ERROR`.
- `--restore-point` needs exactly one `--repo` (otherwise `CONFIG_ERROR`); a malformed or unknown id is `VALIDATION_ERROR`.
- An occupied checkout path or a moved task branch is `BLOCKING_STATE`, and nothing the command did not create is ever deleted.
- For a standalone clone, the plugin that owns the checkout type must be loaded; a real run first calls that plugin's preflight (for example a required executable) as `start` does, a dry run does not.

## A repository that was removed and then added again

When a repo that `add-repo` adds had earlier been taken out with `remove-repo` (its newest restore point is `removed`), the result, a dry run included, carries `restorePointHints`. `add-repo` creates a new checkout and does not restore the old one. To get the old state back, either:

- run `betty remove-repo <task> --repo <name>` for the new checkout and then `betty restore-repo <task> --repo <name> --restore-point <old id>` (the `restorePointId` of the hint);
- or skip `add-repo` and run `betty restore-repo <task> --repo <name>` alone.

The hint prints both as complete commands for this task, which can be run as they are.

Running `restore-repo` without `--restore-point` for such a repo is `BLOCKING_STATE`, because a plain `restore-repo` would restore the newest point, which is the new checkout.

## After an interruption or a failed batch

Fix the cause and **re-run the same command**:

- A `prepared` or `removing` point whose checkout is still in place deleted nothing: the checkout is inspected again and a new point is made (blockers and `--force` apply as for a first run); the old point is marked `discarded` if it was `prepared` and `removed` if it was `removing` (it may hold the only copy of the snapshot and bundle, so it stays restorable with `--restore-point <old id>`); a `removing` point whose checkout is already gone is finished.
- While the newest point is `restoring`, `remove-repo` is `BLOCKING_STATE` for that repo: re-run `restore-repo` first. Finished repos are no-ops.
- A per-task lock left behind by a killed command is recovered like `end` does when its owner is dead and no Hook run is unfinished (a never-dispatched `prepared` run of an operation that already succeeded, failed or was abandoned does not count), so just re-run; `hooks unlock` is not needed.
- A batch error carries `removedRepos` / `restoredRepos`, `failedRepo`, `pendingRepos` and `restorePoints`.
- `VALIDATION_ERROR` `Task doctor failed after remove-repo.` means the repos you named **are removed** (`details.removedRepos`, `details.restorePoints`) and the doctor fails because of other repos: `details.failingChecks` lists the checks (`{ repo?, check, state }`), and the hint gives one `remove-repo` command for every repo whose checkout directory is gone, or `doctor --repair --execute` for repairable checks. Do not run `remove-repo` once per repo whose checkout directory is gone; one call with all of them clears their `repo-path` checks. Any other failing check in `details.failingChecks` (a repairable one: `doctor --repair --execute`) still has to be fixed before the gate passes.
- A failed `restore-repo` removes only what it created. When something is left at the checkout path (a kept checkout, or one that could not be removed) the point stays `restoring`, so re-running the same command resumes instead of refusing with `already exists`: a leftover that matches the point is kept and the restore finished, one that differs is `BLOCKING_STATE` with the command that removes it in the hint (it is never deleted automatically), and for a repo that had no checkout when it was removed the leftover is kept when it is a healthy checkout and otherwise moved to `quarantine/` before the repo is provisioned again (the result lists it in `quarantined`, as [task-creation.md](task-creation.md#resume-and-rebuild) describes); a cleanup step that fails is listed in `details.cleanupErrors` (`{ step, error }`) next to the original error.
- A leftover checkout from a killed `restore-repo` that differs from the point is `BLOCKING_STATE` with the exact delete command in the hint; run it only after checking.
