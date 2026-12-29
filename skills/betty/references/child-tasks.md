# Child tasks (parent/child workspaces)

Read this file when you split off an independent fix in parallel from a task's existing code, hand a child task's result back to its parent, or end a parent task that has child tasks. Use one level of child task; do not copy directories by hand or build worktrees yourself.

```bash
# first commit work in each parent repo: the selected parent checkouts must be clean (untracked files count, ignored files do not)
betty child create <parent> fix-login --repo web --repo api \
  --input context/notes/design.md --repo-local-file web=.env.local \
  --goal "Fix the login redirect" --dry-run --json
# check the parent task, each repo's baseSha and the new taskBranch, and the copy list in the dry run, then remove --dry-run and execute
betty child status <child> --json
betty child return <child> --path result.md --path evidence --dry-run --json   # look at warnings first
betty child return <child> --path result.md --path evidence --json
```

The first argument of `child create` is the parent task (like any `<task>` argument) and the second is the new child's slug; it needs at least one `--repo`, and only repositories the parent task has (other names fail with `VALIDATION_ERROR` and `details.unknownRepos`). `--input` paths are relative to the parent task root and must lie in `context/`; the `--path` of `child return` is relative to the child's `context/` (`--path result.md` means `context/result.md`).

## Creating

- The new task branch of each repo of a child task starts at the exact commit of the parent checkout's current `HEAD`: the manifest's `base_ref_resolved_sha` is that commit, `base_ref` is the parent branch (that commit when the parent checkout is on a detached HEAD), and `fetch.last_status` is `parent-head`. It does no fetch, and neither reads nor refreshes the local source repository; the repo entries come from the parent task's manifest and not from the registry (the registry's `hooks: false` switch for that repo still applies to Repo Hooks). Later new commits of the parent task do not enter the child task, and the two sides are not synchronized. Only worktree repos are supported.
- The parent task must be an active task under the current agent root: a task directory under another root, or a directory already moved away by `end`, is rejected with `VALIDATION_ERROR`.
- Writing the child task's manifest briefly holds the parent task's operation lock: when the parent task is occupied by another command (for example its own `end`) or already ended, `child create` fails with `BLOCKING_STATE` and deletes the child directory; at that point the `workspace.create.before` Hook has already run, and `workspace.operation.failed` is triggered. When the parent task is busy, wait until it is idle and rerun; an ended parent task can no longer create child tasks. The parent task's `end --execute` also rechecks the child tasks inside the lock.
- `child create` (dry run included) reads the root configuration first and returns `CONFIG_ERROR` at once when it is invalid (see [setup-and-config.md](setup-and-config.md#checkout-workers)).
- Only one level: a child task cannot create child tasks, and cannot `add-repo` either (`VALIDATION_ERROR`); when another repo is needed, create another child task from the parent task.

## Copying material outside Git

Material outside Git is copied only by an explicit list, and anything not named is not copied:

- `--input` accepts only a file or directory under the parent task's `context/`, copied to the same relative path under the child task's `context/inherited/` (`context/notes/design.md` lands at `context/inherited/notes/design.md`).
- `--repo-local-file <repo=path>` copies a single Git-ignored file (such as `.env.local`) of the parent checkout to the same path in the child checkout; a tracked file comes with the commit and is rejected.
- When a path is not under `context/`, is missing, escapes, contains a symlink or a `.git` segment, overlaps another, or selects the whole `context/`, `context/manifest.yaml`, `context/runs/`, or a `context/files.json` that would overwrite the receipt, it fails with `VALIDATION_ERROR` before creation, `details.problems` lists everything at once, and nothing is created; these problems are reported before the `BLOCKING_STATE` for a dirty parent checkout.
- During copying, the type of the selected path itself and its contents is checked once more (not the ancestor directories), and a source that becomes a symlink or special file in the meantime fails with `VALIDATION_ERROR`, and the link is not followed for copying.
- `context/inherited/files.json` records only which paths were copied and when, with no file content. These materials are a snapshot: write new conclusions and suggested changes to the parent task's design in the child task's own `context/notes/`.

## Working in a child task

The child task's `AGENTS.md` has a `## Parent Task` section and one extra `Base Commit` line per repo. Do not modify the parent task or other child tasks; to view the parent task read-only use `betty status <parent-id> --json`; `ls` adds `parentId` to child tasks, and `betty ls --parent <parent> --json` lists the children of an active parent, except one whose manifest cannot be read, which `end <parent> --dry-run` and `ls` without `--parent` show.

## Handing the result back

Deliver the result by writing the child task's `context/result.md` (for what to write, see the child task's `AGENTS.md`) and handing it back together with the files it links to: `betty child return <child> --path result.md --path evidence --json`. Keep evidence in `context/evidence/` and link it relative to `result.md`; add a `--path` for every other linked file, such as `--path notes/<topic>.md`: the command does not hand back a linked file by itself, it only warns. Leave out `--path evidence` when there is no `context/evidence/`: one missing path fails the whole command and nothing is copied. The files land in the parent task's `context/child-results/<child task directory>/`; when the target already exists `--replace` is needed, and it cannot be used when a file or symlink is in the middle of the target path.

- Run it with `--dry-run` first and read `warnings`: the links in the Markdown files that will lead nowhere in the parent. For each item with `path` (`not-returned`), add `--path <path>`; when `child return` refuses it (a symbolic link or a special file in it, or a second path that differs only in upper and lower case), hand back the files that are needed one by one, or rename one. For the others, change the link in the child: name a commit and a path instead of a file in `repos/` (`outside-context`), copy what is never handed back into `context/evidence/` (`not-returnable`), write a relative link (`absolute-path`), or correct it (`missing`). `not-checked` means that it is not known whether the links work: `detail` names a file that was skipped, a link that is too long, a symbolic link in the parent that leads nowhere, or the limit at which the check stopped. Look at those yourself. Then run it again until only links are left that you mean to leave. They do not stop the command. No warnings means that the check found no broken link among those it looks at. Check the others yourself: links in HTML and in files other than `.md`, paths that begin with `~/` or a drive letter, absolute paths outside of the child task, and a name such as `gone.go:80`, which is left out when there is no such file. Once the child has ended, its files are only in the archive.
- The child task must be an active task under the current agent root (judged the same as the parent task of `child create`).
- When not `--dry-run`, the child task's operation lock is held from the check until the copy completes, and the child task's `end` cannot run at the same time; when the lock is occupied it fails with `BLOCKING_STATE`, deletes nothing and copies nothing, so wait for that operation to finish and rerun.
- Apart from the command log in `context/runs/`, no other file of the parent task and no repository is modified; the parent task's Agent then writes the conclusions into `current-task.md` or notes, and code goes into the parent branch only by an explicit merge or cherry-pick after Review.

## Before the parent takes over the code

Run `betty child status <child> --json` first, and tell the user what it says. It compares each repo of the child with what the parent has checked out now, not with the branch the child came from, reads only, and recommends nothing.

- `ahead` is what the child has and the parent does not, `behind` the reverse. With `canFastForward: true` the parent has nothing of its own since the child began. With `behind` above 0 and `ahead` above 0, both sides have moved on. With `ahead: 0`, look at `head` of `child`: when it still is `baseSha`, the child has committed nothing, and otherwise the parent already has its commits.
- `hasUncommittedChanges` of `child`: that work is in no commit, so a merge does not bring it. Of `parent`: commit it first, because `canFastForward` looks at commits only and Git can still refuse.
- `branch: null` on either side is a detached `HEAD`: look at what is checked out before you merge the task branch, which can be another commit.
- `unpushed` is the number of commits of the child that would be lost with it: push them, or end the child with `--archive-unpushed`. `null` with `branches` in `error` means that these cannot be read. `end` refuses the repo for them, and its dry run has the commands to mend them: do that before you merge or end the child.
- When `ahead`, `behind` and `canFastForward` are `null`, `reason` says why: `not-in-parent` (the parent has removed the repo), `child-head-unknown` or `parent-head-unknown` (nothing is checked out there; run `doctor` on that task), `separate-repositories` (the parent got the repo anew as another kind of checkout: push the branch of the child and fetch it in the checkout of the parent, then ask again), `shallow-repository` (the history there is cut off: `git fetch --unshallow` in that checkout gets the rest if `origin` has it, then ask again), `git-failed` (`error` has the command). `null` never means 0.

## When creation fails

When a creation failure keeps the directory it cannot be resumed: `start` rejects the child task's slug, so first `end` this child task and then run `child create` again. The same flow applies whichever repo step failed:

- for a repo whose checkout was built and only the origin check failed, `end` treats it as an ordinary clean checkout;
- when `git worktree add` fails midway (for example a smudge or LFS filter fails), the task branch newly created this time is deleted, and the `end` dry run marks that repo `neverCreated`.

A task branch left behind by an interrupted creation makes the dry run report `<git-status-failed>` for that repo and block forever. Do not edit the manifest; first explain to the user, and after confirming the branch holds no work delete it by hand (`<mirror>` and `<task_branch>` are the `cache` and `task_branch` of that repo in the child task's `context/manifest.yaml`):

1. the output of `git --git-dir <mirror> rev-parse --verify refs/heads/<task_branch>` must equal that repo's `base_ref_resolved_sha`;
2. the output of `git --git-dir <mirror> worktree list --porcelain` must not contain `branch refs/heads/<task_branch>`;
3. when both hold, run `git --git-dir <mirror> branch -D <task_branch>`;
4. run the dry run again, confirm that repo is `neverCreated: true`, and then `end --execute`.

## Ending

End the child tasks first, then the parent task: when the parent task still has active child tasks, `children` of the `end` dry run lists them (`hasBlock: true`), and `--execute` rejects with `BLOCKING_STATE` and lists them in `details.children`. A child whose manifest cannot be read stops the end of its parent as well, when the file still names the parent.

- A child task's `unpushed` is checked the same as an ordinary task: commits merged only locally into the parent branch still count and need to be pushed or archived with `--archive-unpushed`.
- A file copied into the child checkout that matches a protected pattern (such as `.env.local`) is likewise protected at `end` and needs `--archive-untracked` or to be deleted first; the other copied ignored files are deleted with the task.

### A child whose manifest cannot be read

It is in `children` as `{ name, root, error }`, without `id` and `slug`. The parent cannot end before the child is dealt with; `childrenHint` (and the hint of the refusal) has the steps with the paths:

1. With `error.details.subcode` `unsupported-file-version`, leave the file as it is and upgrade the CLI. Otherwise repair the file: `error.details` has its path and the place, and nothing else in it is to be changed. Then end the child like any other.
2. When it cannot be repaired, tell the user. Before anything is moved, look for commits that no remote has in each checkout under `repos/` of the child: `git -C <checkout> log --oneline HEAD --not --remotes`. Push them, or save them with `git -C <checkout> bundle create <child-directory>/<name>.bundle HEAD --not --remotes`, where `<name>` is the last part of the path of the checkout, and a different one for two checkouts that end in the same. Tell the user as well about other branches and stash entries: those of a worktree stay in the shared mirror, and the hint has the commands that list them.
3. Only then, and after the user agrees, move the whole directory of the child to a place outside of the agent root, and run the `end` of the parent again. Git no longer works in the moved checkouts once the parent has ended, so the bundle is what keeps the commits; the files, uncommitted changes included, are still there. Tell the user where the directory is.

A task in `unreadableManifests` does not show its parent. Ask the user whether it is a child of this one.

The other closeout rules are in the "Closeout" section of `../SKILL.md` and in [closeout.md](closeout.md).
