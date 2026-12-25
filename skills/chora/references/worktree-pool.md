# Pre-warmed worktree pool

Read this file when the user wants to configure, fill, inspect or clean the pre-warmed pool of a repository whose checkout is slow, or when a `start`/`add-repo` result carries `worktreePool` and you need to read it.

For very large repositories whose checkout takes minutes, you can prepare several already checked-out worktrees (entries) in advance, and `start`, rebuilding a missing checkout when `start` resumes, and `add-repo` can claim one directly and be ready in seconds. The pool is off by default, configured per repository, and effective only within this agent root; `child create` does not use the pool.

```bash
chora cache fetch <repo> --json                                  # the mirror must already exist; filling the pool never clones
chora pool set <repo> --depth 1 --max-size 60g --json            # write pool.yaml and start filling in the background
chora pool status [<repo>...] --json                             # read-only: configuration, entries, usage, the latest fill
chora pool fill [<repo>...] [--background] --json                # fill once in the foreground (or in the background with --background)
chora pool prune [<repo>...] [--all] [--execute] [--reclaim-sync] --json
```

Without an explicit user request, do not run `pool set`, `pool prune` (especially `--execute`) or a foreground `pool fill`: respectively they rewrite `pool.yaml` and start a background fill, delete entries on disk, and occupy disk I/O for a long time. `pool status` is read-only and can be used at any time.

## Configuration

The configuration is in `<agent-root>/.chora/pool.yaml` (a separate strict file): per repo `depth` (0–8, 0 means off), `base_ref` (the baseline the pool follows, defaulting to the repo registry's `base_ref`, then `main`; `--base-ref default` restores it), `max_bytes` (required when `depth` is greater than 0, `--max-size 80g`, counts the apparent size of the entry files), `max_drift_percent` (`--max-drift`, 1–100, default 10). When `pool.yaml` is invalid, `pool` commands return `CONFIG_ERROR`, and `start`/`add-repo` do not fail but check out as usual and report `pool-config-invalid`; at that point there is no way to know which repos have a pool, so the result has one item for every worktree repo.

## Claiming

For a repo with a pool, after obtaining the task baseline `start`/`add-repo` pick the entry with the fewest paths differing from the baseline (ties take the newest) and not exceeding `max_drift_percent`, take ownership of it with one atomic rename (when several processes claim at the same time each entry has exactly one owner, and nobody waits for anybody), confirm it is intact and clean, rewrite only the differing paths inside the pool with `git checkout --detach` to switch to the baseline, then `git worktree move` it into the task directory (the commit point; while it is being moved that worktree is locked with `git worktree lock`, to prevent a concurrent `git worktree prune` from deleting its administrative directory, and the lock reason `chora pool <repo>/<id> pid <pid> at <milliseconds>` states whose claim it is), create the task branch, and write origin and hooksPath. The result is indistinguishable from an ordinary `git worktree add -B` checkout: doctor, manifest, branch and upstream are all the same. Pool entries run no Hook; Repo Hooks are planned on the checkout after the claim (which is the task baseline), the digest does not change; dependency readiness is still not asserted.

## Fallbacks and the result

When any step before the claim is not satisfied, an ordinary checkout is used instead. The result of `start`/`add-repo` (non-dry-run) carries a `worktreePool` array with one item per repo that has a pool (one per worktree repo when `pool.yaml` is invalid), each item being `{ repo, outcome: "claimed", entry, poolCommit, baseSha, changedPaths, ms }` or `{ repo, outcome: "fallback", reason, detail? }`, where `reason` is `no-ready-entry`, `base-too-far`, `entry-corrupt` (`detail.problem`: `worktree-missing`, `not-registered`, `head-mismatch`, `dirty`, `status-failed`; that entry is discarded), `claim-failed`, `lost-race`, `task-branch-preserved` (the task branch has commits beyond the baseline, and an ordinary checkout keeps them), `pool-different-volume`, `pool-config-invalid` (`detail.error` has the reason). When no repo has a pool, the result has no such field.

What to do on seeing a fallback: every kind of fallback has already been completed as an ordinary checkout, the task itself has no problem, and no rerun is needed.

- `base-too-far`: the pool is behind the task baseline by more than `max_drift_percent`; look at `followed` and `entries.ready[].behindPaths` of `pool status`, and when the `base_ref` the pool follows is inconsistent with the task the user decides whether to `pool set --base-ref`, and if it is merely behind, wait for the next fill (it is dispatched automatically after a `start`/`add-repo` involving that repo), and do not raise `--max-drift` yourself.
- `entry-corrupt`: someone changed or deleted content in `cache/pool/<repo>/`, that entry has been discarded and the next fill rebuilds it, so no manual cleanup is needed, and do not work inside a pool entry.
- `pool-config-invalid`: `pool.yaml` is invalid; ask the user to fix or delete it (`pool` commands also return `CONFIG_ERROR` at that point), and until it is fixed every worktree repo's result carries this item.
- The other reasons (`no-ready-entry`, `lost-race`, `claim-failed` and so on) are only reports and need no handling.

## Filling

`pool fill` deletes the leftovers of crashed processes, fetches the followed baseline from origin, first removes entries beyond `depth` (older ones first), then advances lagging entries in place to the new baseline (only the differing paths are rewritten; if advancing fails or the difference exceeds the limit, the entry is discarded and rebuilt), and finally adds entries until `depth` or until the next one does not fit in `max_bytes` (then `degraded: "disk-cap"`, and an already-ready entry is never deleted to free space). Only one fill runs for a repo at a time, and another returns `busy`; a missing mirror returns `skipped`/`mirror-missing`; a fill failure is a result with `status: "failed"` and `error`, not a command error, and the command's exit code is still 0, so read `data.repos[].status` and `error` and do not look only at the exit code. After a new entry is checked out, `git status` must be clean; otherwise (for example a Git filter or newline rules make the new checkout differ from the commit) the fill fails and states the reason. The checkout concurrency of fills and claims is in [setup-and-config.md](setup-and-config.md#checkout-workers).

Background: after every `start`/`add-repo` that involves a repo with a pool (whether claimed or fallen back) and after every `pool set` with `depth` greater than 0, a detached background worker is dispatched automatically for that repo (not dispatched again if a worker is already running, and it never blocks the command that dispatches it); `CHORA_POOL_AUTOFILL=0` turns off the automatic dispatch, and an explicit `pool fill` is not affected. On macOS the worker runs under `/usr/sbin/taskpolicy -b` (the background class: low CPU priority, throttled disk I/O, inherited by the child git processes), and on all platforms it lowers its own CPU priority; without `taskpolicy` it just runs. On a shared machine the real cost is disk I/O: keep `depth` low. The worker has no output: read its outcome in `fill.last` of `pool status` (a missing mirror is recorded there too, as `failed` with an error naming `cache fetch`; a fetch of the followed base that takes over 10 minutes fails the fill with an error ending in `timeout after 600000ms`, and the next fill tries again; if it times out again, run `chora cache fetch <repo>`, which has no time limit, and fill again), and `fill.interrupted` names a build whose worker died; the next fill removes it, so nothing needs to be done.

## Cleanup and closing a pool

`pool prune` only previews by default; only `--execute` deletes, deletion runs in the background by default, and `--reclaim-sync` waits until the disk space is released before returning. It clears the worktree locks and claims left by crashed processes, worktrees without an entry, entries without a worktree, unparseable entries and trash, and clears all ready entries of repos whose "pool is closed or not configured"; `--all` clears the ready entries of configured pools too.

- To close a pool: `pool set <repo> --depth 0`, then `pool prune <repo> --execute`.
- `pool prune` does not stop a running fill (`fill.running` of `pool status`): to free disk, first set `depth` to 0 and wait for `fill.running` to become false before pruning, otherwise the fill immediately builds new entries.
- `cache rebuild --execute` first clears that repo's pool entries; while a fill of the repo is running it refuses (`VALIDATION_ERROR` `A pool fill of <repo> is running.`): wait for `fill.running` to become false and retry.
- `cache rebuild`, dry run included, refuses with `VALIDATION_ERROR` while the mirror is still needed, and every list is in `details`: `activeTasks` (end those tasks), `unreadableTasks` (a task manifest cannot be read: repair it, `status` and `doctor` name the error, and keep the task in `tasks/` until then, also to get past this: its worktrees may use this mirror, the rebuild cannot see a task taken out of `tasks/`, and deleting the mirror would take their task branches and unpushed commits with it), `restorePoints` (`restore-repo` the repo or end the task) and `worktrees` (worktrees of the mirror outside its pool that no task names: remove the ones you no longer need, by hand when the hint says Git cannot open the mirror). A recorded mirror path it cannot resolve refuses too (`details.path`, `details.code`): fix that directory's permission or symlink, then retry.

## Claim killed

When the claiming process is hit with SIGKILL exactly between locking and unlocking (less than a second), the worktree keeps the lock (before the move it is in the pool, after the move it is in the task directory, where the checkout is detached and not on the task branch). Once the `pid` in the lock is no longer running (or the claim is over 30 minutes old) it is unlocked automatically and needs no manual handling:

- `pool fill` and `pool prune --execute` unlock (a `stale-lock` item appears in `cleanup` of `pool status`, `cleaned` of `pool fill` and `removed` of `pool prune`; a task's checkout is only unlocked and not deleted);
- when `start <slug>` is run again (or `add-repo` for that repo) to resume the task, it first unlocks, then isolates this unfinished checkout into `quarantine/` (it contains only the baseline; move it away if you want to end the task) and checks out again;
- `end` unlocks before cleaning the mirror, so no locked registration remains in the mirror.

`pool fill` and `pool prune` never touch locks whose reason is not in the `chora pool <repo>/<entry> pid … at …` format, or locks whose holder process is still running. Only a checkout of the task itself is unlocked whatever its lock, by a resume that moves it into `quarantine/` and by `end` before it cleans the mirror.
