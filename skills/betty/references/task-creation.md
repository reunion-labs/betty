# Task creation details

Read this file when choosing a slug that is not plain ASCII, creating a zero-repo task, dealing with the task directory a failed `start` left behind, using a commit as the baseline, borrowing a local clone with `--seed-path`, turning off the local refresh, understanding repository paths and the manifest, handling an origin mismatch report, giving a task instructions of its own, or resuming a task or rerunning `add-repo`. The basic use of `start` and `add-repo`, the task branch and the resume compatibility rule are in the "Creating or resuming a task" and "Adding repositories to an existing task" sections of `../SKILL.md`.

## Repository selection

`--repo` gives a full checkout; selecting through a business (`--business-repo <business>/<repo>`, `--business-all <business>`) uses the full or plugin-provided strategy in the registry. Conflicting checkout selections for the same repo return `VALIDATION_ERROR`.

## The slug

`start` and `child create` turn the name they are given into the task slug, which names the task directory and is part of the task branch: lower-case ASCII letters, digits, `.`, `_` and `-`, at most 80 characters, every other run of characters one `-`, and nothing at either end that Git refuses in a branch name (a leading `.` or `-`, a trailing `.` or `.lock`). Two dots in a row are kept (a task without repos is still created and resumed under that name) but Git refuses them: `start` with repos, `add-repo` to a task with that slug and `child create` refuse with `CONFIG_ERROR` (exit code 3, the slug in `details['task-slug']`) before they create anything, a dry run included, so leave `..` out of a name. `add-repo` has no option for the branch name, so a zero-repo task whose slug has `..` cannot take a repo: create it again under another name with its repos. An earlier version let the name reach Git, which failed with its own error and left the task directory behind. A name with nothing left after that, such as one written only in Chinese, becomes `task-` plus the first 8 hex digits of the SHA-256 of the lower-cased name, so the same name resumes the same task in any case and different names get different tasks; a name of ASCII punctuation alone becomes `task`. Give an ASCII slug and put the readable name in `--workspace-name`. A task that an earlier version created from such a name has the slug `task`: `start` with the same name now creates a new task instead of resuming it, so reach the earlier one by its `id` or directory name from `betty ls --json`.

`start` first looks for an active task whose slug is the given name exactly (case-sensitive) and resumes it; only when there is none does it derive the slug, which is what a new task gets. So the `slug` from `betty ls --json` always resumes its own task, also one that ends in `-` (the 80-character cut can leave one) or a zero-repo slug an earlier version kept with a leading `.` or `-` or a trailing `.` or `.lock` (write `--` before a slug that starts with `-`, with every option before it: `betty start --json -- -x`).

Different names can share a slug (`feat (α)` and `feat (β)` are both `feat`), and then the second `start` resumes the first task. When a resume happens through a name that, trimmed and lower-cased, is not the task's slug, the result carries `resumedHint`: it names the task that was resumed (directory, `created_at`, workspace name) and prints `betty start <new-name> <selection> --json` with that task's repository selection for a new task. Read it after every `start` that reports `resumed: true`; if that is not the task you meant, run that command with a name whose slug differs in place of `<new-name>` (an ASCII slug, plus `--workspace-name` for a readable name). The CLI does not keep the name a task was created with, so the hint also appears when the same name is spelled differently. A name with a character outside ASCII and no ASCII letter, digit, `.`, `_` or `-` (a Chinese name) gets none: its slug is a hash of the whole name, which no other name has. A name of ASCII punctuation alone (`!!!`) still gets it: every such name has the slug `task`.

## Instructions for one task

`start --instructions <text>`, or `--instructions-file <path>` for a UTF-8 Markdown file, is for rules that the user gives for this task only ("change only the API", "do not push"). They become `## Task Instructions` in `AGENTS.md`, which every session reads and which overrides the personal prompt. Goals, facts and constraints that change as the work goes on belong in `context/current-task.md` (`--goal`, `--constraint`, `--context-file`).

- A resumed task keeps its instructions. The same text is accepted, so a failed `start` can be run again unchanged; another text, or a text for a task that has none, is a `VALIDATION_ERROR` and changes nothing. If the slug belongs to another task, use a new one.
- To change them later, edit `task.instructions` in `context/manifest.yaml` (the one edit of the manifest that is meant to be made by hand) and run `betty doctor <task> --repair --execute --json`.
- `child create` has no such option, and a child task does not get the instructions of its parent: put what the child has to follow into its `--constraint` or `--goal`.
- A CLI up to 0.3.0 refuses the manifest of a task with instructions (`unknown-key`).

## After a failed start

A new task first writes the manifest, the entry files and a seeded `context/current-task.md`, and only then creates the repositories. When a worktree/plugin-checkout new task fails after the entry files are written (for example creating a repo or the final doctor check fails), the task directory is kept:

- the error's `details.taskRoot` points at it, and the failure is written into that task's `context/runs/`;
- a failure note carrying the `<!-- betty:start-failure -->` marker is inserted under `## Current State` of `current-task.md`.

After fixing the cause, rerun `start` with the same slug and repositories to resume, and on success only the content inside that marker is removed. When you no longer resume, you can also `end` directly, and a repo whose checkout was never created is handled as [closeout.md](closeout.md#repositories-whose-checkout-was-never-created) says. A new task with the source-repo backend that fails is still deleted as a whole. Seed fields that were not passed are rendered as an HTML comment describing that section, no longer `TBD`.

betty replaces `current-task.md` and the entry files by renaming a temporary copy from `context/` over them, so a failed write leaves the old content. A process killed in between can leave `context/.<name>.tmp-<pid>-<hex>`; delete it or leave it, since `end` archives it with `context/`.

## Zero-repo tasks

For non-code tasks that only change a prompt, configuration and the like, create a formal workspace by giving no repository selection (`--repo`, `--business-repo`, `--business-all`); `--no-repos` is a compatibility alias with the same effect:

```bash
betty start tune-prompt \
  --goal "Adjust the online prompt copy" \
  --success-criteria "The prompt draft is reviewed within the task context" --json
```

- `--base-ref`, `--seed-path`, `--repo-backend`, `--deps` and `--no-refresh-local` need repositories, so passing one of them alone returns `VALIDATION_ERROR` and lists them in `details.conflicts` (only `--deps off` gets that far; `--deps auto|force` first reports `DEPS_REMOVED`); an explicit `--no-repos` together with a repository selection is rejected the same way. A selection that was written but expands to no repository (for example `--business-all` for a business with no repos) is still `CONFIG_ERROR` and never silently becomes zero-repo; an unregistered `--repo` name still goes through the registry error.
- A zero-repo task writes manifest v3 (`repos: {}`), creates no `repos/`, builds no mirror and refreshes no registered repo; the generated AGENTS/CLAUDE/Cursor/workspace files use no-repo wording, and the `.code-workspace` still contains a `task-context` entry pointing at `.`; since there are no repos, only global Hooks run; the `deps` commands report `DEPS_REMOVED` just as for a task with repos.
- Resume with the same `start <slug>` (with or without `--no-repos`); resuming a task that has repos without a selection is treated as a zero-repo request and returns `VALIDATION_ERROR`, and the workspace is not changed.
- Put prompt/configuration drafts and research files in the task root or `context/`; do not run any repo command against an imaginary repository. When you need to change code, use `add-repo` to add the first repo (not for a task whose slug has two dots in a row, see the slug section above), and the task identity, `context/` and task-root artifacts are kept. A task whose last repo is taken out with `remove-repo` ends up as the same zero-repo workspace.

## Baselines, seeds and the local refresh

A full 40-character commit hash can be used in `--base-ref <repo>=<sha>`: baseline resolution checks the mirror first, and when it exists no fetch by commit hash is done; when it does not exist it tries a fetch, and after a failure it refreshes the remote branches and checks once more. When it is still not found, it returns the original Git error and a hint that the server may restrict fetching non-branch-head commits. The routine mirror maintenance before this may still touch the network; branch names and the `main`/`master` fallback are unchanged. After that fallback the manifest's `base_ref` is the branch that was actually fetched; re-running the same command with the same explicit `--base-ref <repo>=main` (on resume, or `add-repo` of that repo) is still the same selection. For a worktree repo an explicit `main` and `master` always match each other there and the recorded branch is kept, so `--base-ref` cannot switch an existing repo between them.

`--seed-path <repo=directory>` (on `start` and `add-repo`; repeatable, at most once per repo; the repo must be in the selection, otherwise `VALIDATION_ERROR`) lets the first creation of a repo's mirror borrow the objects of an existing local clone (ordinary or bare): `git clone --mirror --reference <directory> --dissociate <source> <mirror>`.

- It only saves transfer: the finished mirror does not depend on the directory (no alternates), still fetches from the registered source, and the number of reads of the remote does not change.
- The directory is not written to the registry, the manifest, the mirror configuration or the fetch metadata, so other versions reading the same agent root see no new field.
- It is ignored when the mirror already exists; a directory that is missing, not a Git repository, a shallow clone or a partial clone is not used (a linked worktree seeds through the repository it belongs to), and a failed seeded clone is removed and redone as a plain clone: none of these fails the command.
- With `--seed-path`, `data.seed` reports `{ path, used }` per repo and `reason` when `used` is false (`mirror-exists`, `path-missing`, `not-a-git-repo`, `shallow`, `partial`, `clone-failed`, `not-mirror-backed`); without it there is no `seed` field.

`start` by default refreshes the `local_path` of eligible full checkouts before creating repositories; `add-repo` refreshes only the newly added full-checkout repositories. Plugin-provided checkouts and the source-repo backend are skipped. When offline or when you need to pin the local state:

```bash
betty start investigate --repo repo-a --no-refresh-local --json
```

The result's `localRefresh` gives each repository its `status`, `reason`, `before`, `after` and error message.

## Repository paths and the manifest

The `path` of a new task repository preferably keeps the multi-level logical path of a safe network Git remote: for example `git@example.com:team/service.git` is saved to `repos/team/service`; the host/transport does not enter the directory, and the trailing `.git` is removed. An ordinary full checkout does not require `git_url`: when only `local_path` is configured, the local `origin` is read. When there is no safe network remote — no `origin`, a local path/Windows drive/UNC remote, an empty or dot segment in the raw URL, a Windows reserved name, a trailing dot and other unsafe forms — it falls back to `repos/<registered name>` first. Only a registered name that satisfies the existing repo/task-branch identity rules but is unsuitable as a cross-platform directory segment (such as `CON` or `NUL.txt`) uses the deterministic "sanitized name + short hash"; any other illegal identity is still rejected outright, and the repository/task-branch identity rules are not relaxed.

A new identity and path conflicts fail before parent creation, local refresh, source/mirror changes or manifest persistence. Parent directories are created and checked segment by segment before those mutations; provisioning rechecks before the mirror, and again after quarantine and before checkout. This rejects symlinks that already exist or appear during creation, but it is not an OS sandbox against the same user's process replacing a directory after the final check. Once a path is written into the manifest, resume/status/doctor/hooks/end all reuse it directly; old tasks are not migrated, but case aliases are rejected before repo operations. Do not assemble repository paths yourself; use the actual paths recorded in Active Repositories or status.

Manifest schema v3 records explicitly for every repository:

```yaml
base_ref_resolved_sha: <sha-or-null>
runtime:
  checkout:
    type: full
  materialization:
    type: worktree
```

## Origin checks

All origin checks (checkout, mirror source, resume health check, `doctor`) first rewrite the recorded URL with the same repository's `url.<base>.insteadOf` rules and then compare it with the result of `git remote get-url`: when the user's Git configuration rewrites `https://example.com/` to `git@example.com:`, an HTTPS source is not reported as inconsistent, and a genuinely different host or repository path is still rejected. The `expected` and `actual` fields of the error or doctor check keep the recorded URL and the one Git reports.

- Do not edit the manifest or the remote, or delete the insteadOf rule, to get around a mismatch report; check whether the two URLs really name the same repository and tell the user what you found.
- The `origin` of `status` is the Git-rewritten value and may differ in form from the manifest's `git_url`; this is not an error.
- `GIT_CACHE_ERROR` `Mirror source does not match registry entry.` means the source the command resolved from the registry (`details.expected`; the local clone for a `local-first` entry that has one) is not the URL the mirror fetches from (`details.actual`), and that URL is not the entry's other source either, usually because the repository was registered again with another URL. Check the registry entry with the user first. If it is right, either rebuild the mirror (`betty cache inspect --json` lists the tasks that use it under `activeTasks`; end them, then `betty cache rebuild <repo> --execute`) or point the mirror at the registered source with the `git remote set-url` command the hint prints (it names the entry's `git_url` when it has one, where a mirror's remote belongs, and otherwise its local path); then rerun the command. Ending a task is the user's decision: close each one by the Closeout steps (dry run first, user confirmation), or use the `git remote set-url` remedy, which ends nothing.

## Resume and rebuild

- When a full-checkout (worktree) repo directory is rebuilt (start resuming, add-repo recovery, or after isolating a checkout that was not on the task branch), if the task branch still has newly fetched commits that are not in the base, that branch is checked out directly without a reset, the originally recorded baseline is kept (when none is recorded, the fork point of that branch and the new base is recorded); only when the branch is entirely contained in the new base is it reset to the new base.
- A healthy non-source checkout that merely lacks a baseline records the current HEAD, without resetting the branch or modifying files; a legal null baseline of a dirty source-backend repo is not added to the recovery set because of this.
- When rerunning add-repo with the same compatible selection, a requested repo already saved in the manifest but missing or still unmaterialized is provisioned again and included in `addedRepos`. Completed existing repos stay no-op; unrelated repos are not added to the recovery set. Existing path/quarantine/doctor safety checks still apply; no Hook run from the interrupted operation is replayed.
- The add-repo dry run likewise shows the explicitly requested set pending recovery in `addedRepos`, and recomputes it inside the lock at execution.
- `add-repo` writes the manifest entries before it creates the checkouts, so a failed `add-repo` leaves repos without a finished checkout. Until they are finished or removed, every later `add-repo` adds its own repos and still fails its final doctor with `VALIDATION_ERROR` `Task doctor failed after add-repo.`; `details.incompleteRepos` names the unfinished repos and the hint gives one command for all of them each way: `betty add-repo <task> --repo <a> --business-repo <business>/<b> --json` to finish them, `betty remove-repo <task> --repo <a> --repo <b> --json` to take them out (plus `betty doctor <task> --repair --execute --json` when the doctor found repairable checks). Copy a command from the hint and run it once instead of retrying repo by repo: the `add-repo` command selects a repo that joined through a business with `--business-repo`, once per business, because `--repo` for it is refused as a different selection, and the `remove-repo` command is there only when `remove-repo` can take every listed repo (not for a repo of a checkout provider that cannot recreate its clones). The `add-repo` command uses the base ref each entry records; when that ref does not exist, take the repo out with `remove-repo` and add it again with the right `--base-ref`. The repos that failing call added stay in the task, but their `workspace.repos.added` Repo Hooks did not run.
- An unhealthy worktree found on resume is moved into the task quarantine before the rebuild, and the quarantine blocks `end`. It is unlocked first, whatever its lock: a `start` killed during its own `git worktree add` leaves Git's `initializing` lock, and a checkout left by a killed pool claim is handled as [worktree-pool.md](worktree-pool.md#claim-killed) says.
- Read `quarantined` in the result of `start`, `add-repo` and `restore-repo` (in `details.quarantined` when the command failed afterwards): one `{ repo, path, quarantineBranch }` per checkout moved into `quarantine/`. `path` is where it went; `quarantineBranch` is the branch its commits are on in the shared mirror (its task branch renamed to `quarantine/<slug>/<repo>/<ms>-<id>`, which `end` later lists in `worktreePrune[].quarantineBranches`), or `null` when it kept its own branch (it was not on the task branch; look in the directory) or is not a worktree. Carry over what you need from `path`, then empty `quarantine/` so that `end` can run. The field is absent when nothing was moved.
- The move into quarantine runs under a `git worktree lock` with the reason `betty quarantine <repo> pid <pid> at <ms>`, so that a prune of the shared mirror by another command cannot drop the checkout's record meanwhile; the lock goes once the checkout has moved and has its quarantine branch. A resume killed during the move leaves it half done: re-run it (or the `add-repo` or `restore-repo` that was checking the repo out) and it finishes the move (it re-registers the copy under `quarantine/` with `git worktree repair` when Git had not yet recorded the new path, renames a task branch left on the copy and removes the lock) and lists the copy in `quarantined`. While a copy is still locked, `git worktree remove` refuses it without `-f -f`; `end` removes such a lock before it prunes.
- A worktree that holds submodule repositories cannot be moved into quarantine (Git refuses, also after `git submodule deinit` while its `modules/` directory exists, and for an embedded repository that `.gitmodules` does not register): the command fails with `BLOCKING_STATE` and `details.reason: "submodules-initialized"` and changes nothing; `details.gitlinks` lists the paths of the repositories Git counts. Make the checkout healthy so that it is kept (the hint's `doctor <task> --json` names what fails, for example another branch or a merge in progress; its `doctor <task> --repair --execute --json` fixes origin and hooks path), or, once the work in those repositories is pushed, run `git submodule deinit --all --force` in it, delete `details.modules` and move any other repository in `details.gitlinks` out of it; then re-run the same command.
- When the repo of a checkout provider fails while it is being created (for example a selector that the provider can check only once its clone exists), the core removes the clone the failed attempt left and reports the provider's error unchanged (if the clone cannot be removed, the error is still the provider's and the next resume quarantines the clone): fix the cause and re-run the same command to resume. A retry does not add another clone to `quarantine/`, and `end` plans that repo as never created (`neverCreated`).
