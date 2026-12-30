# Initialization, repository registry, root configuration, mirror maintenance, business configuration, personal prompt and plugins

Read this file when initializing an agent root, registering or refreshing repositories, viewing or changing the root configuration (backend, `checkout-workers`), maintaining the mirror cache (`cache gc`), configuring a business, setting the personal prompt, or handling a plugin that fails to load. The root configuration, the registry and the business configuration all live under `<agent-root>/.betty/`.

## Initialization and the repository registry

```bash
betty init --repo-dir ~/code --json
betty init --repo-dir ~/code --repo repo-a --repo repo-b --json
betty repo add repo-a --local-path ~/code/repo-a --json
betty repo add api --git-url git@example.com:team/api.git --base-ref master --json
betty repo pull repo-a api --json
betty repo ls --json
betty repo show api --json
```

- `--repo-dir` scans only direct child directories.
- Re-running `init --repo-dir` or `repo scan <dir> --write` on repositories that are already registered keeps their `read_only`, `source_preference`, `base_ref`, `git_url` and `hooks` and refreshes only `local_path` (and takes the clone's `origin` as `git_url` only when none is registered). The result lists what happened to each repo: `data.actions` of `repo scan`, `data.repoActions` of `init` (`added`, `updated`, `unchanged`); when every repo is `unchanged` the file is not rewritten. To make the scan's own detection win (a renamed default branch, a moved remote), run `repo add <name> ...` for that repo, or scan with `--replace` (needs `--write`, or `--repo-dir` for `init`), which overwrites the whole entry except `hooks: false`.
- `repo ls` lists the registered repositories (read-only, sorted by name): per entry `repo`, `git_url`, `local_path`, `source_preference`, `base_ref`, `read_only`, `hooks`, `mirror` (a mirror exists) and `pool` (a pool is configured). Run it before `start --repo` or `add-repo --repo` to get the exact names. `repo show <name>` adds `mirror_path` and `pool_config`; an unregistered name is `CONFIG_ERROR` with `details.registered`.
- `repos.yaml` can store both `git_url` and `local_path`; `source_preference` decides which source the mirror uses, but the `origin` of a task repository still points at `git_url` first. With both registered they are one repository: when `local-first` falls back to `git_url` because the local clone was moved (or back again), the existing mirror and the tasks made earlier keep working. An ordinary full checkout does not force a `git_url`: `repo add --local-path` and scanning automatically read the local repository's `origin`; a purely local repository without an `origin` can also be used. Checkout types supplied by plugins may require a `git_url`; see their documentation.
- `betty repo add <name> ... --if-absent` registers the name only when it is not registered yet: `data.action` is `added`, or `unchanged` when the registered entry has the same `git_url` (compared as written), `read_only` and `hooks` setting and the same `--base-ref`, `--source-preference` and `--local-path` where given; a different `git_url` (or setting) is `VALIDATION_ERROR` with both values in `details` and the registry untouched. Use it from automation that may run several times or in several processes. Without the flag `repo add` replaces a registered entry, as before.
- Every change of `repos.yaml` is serialized by the lock `<config dir>/repos.lock`: it waits up to 10 seconds, then returns `BLOCKING_STATE` with the holder in `details.owner`; a lock whose holder process has exited, or that is older than 30 seconds (the lock is held for milliseconds), is reclaimed by the next command, so `details.retryable` is `true`; it is `false` only when you cannot write the config directory.
- `businesses.yaml` (`business add`), `config.yaml` (`config set`, `init`) and `pool.yaml` (`pool set`) have the same kind of lock (`businesses.lock`, `config.lock`, `pool.lock`) with the same rules, so concurrent calls keep each other's changes; a wait past 10 seconds is `BLOCKING_STATE`. `init` without `--repo-backend` writes `config.yaml` only when it is missing, so a re-run does not undo a concurrent `config set`.
- `hooks: false` on a repository entry (or `repo add ... --no-hooks`) turns off the Hooks that repository commits; the rules are in [hooks.md](hooks.md#turning-off-a-repositorys-hooks).
- `repo pull` performs a safe local fast-forward and a mirror refresh for each repository. When the working tree is not clean, HEAD is detached, there is no upstream, there is no local path, or it is not a worktree, it reports a skip in structured form and does not modify the repository. A single repository's failure is recorded in the result and does not block the other repositories; check `summary.localFailed` and `summary.mirrorFailed`.
- A repository name that is not registered fails with `CONFIG_ERROR` in the commands that look one name up (`start`, `add-repo`, `cache fetch`, `cache rebuild`, `pool`, `business add`, `repo show`), and `details.registered` lists the registered names. `repo pull <name>` reports `VALIDATION_ERROR` instead, with `details.missingRepos` and `details.availableRepos`. Check the spelling against that list first, and register the repository with `repo add` or `repo scan --write` only when it is really missing.
- A root file that is not valid YAML (`repos.yaml`, `businesses.yaml`, `config.yaml`, `pool.yaml`) or a task's `context/manifest.yaml` fails the commands that read it with `CONFIG_ERROR` (exit 3), `details.filePath` naming the file and `details.line` and `details.column` the position of the syntax error (a duplicate key counts); the schema errors keep `details.issues`. Fix that spot and change nothing else. When `details.subcode` is `unsupported-file-version`, a newer version wrote the file: leave it and upgrade the CLI. When it is `unknown-key`, check each path in `details.unknownKeys` for a spelling mistake: that can be what else is wrong. It can also be the only thing that is wrong: a key that looks like a misspelled `hooks` of a repo (`hook: false`) is refused, because the Hooks that the user turned off would run. Any other key that is only unknown is no error, but is named in `warnings` of the envelope ([SKILL.md](../SKILL.md#json-envelope-and-exit-codes)), and the CLI keeps it when it writes the file. For `config.yaml`, `init --repo-backend <backend>` replaces a file that does not parse or validate, but not one of a newer version; a damaged `repos.yaml` can be moved away and its repositories registered again with `repo scan --write` or `repo add`. `ls` does not fail on such a manifest: the task stays in the list as `{ name, root, error }` (no `id`, `slug` or other manifest field; `error` has `code`, `message`, `hint` and `details` as a failure envelope does) and `ls` still exits 0, so check each entry for `error` and fix the manifest `error.details.filePath` names; `status <name>` and `doctor <name>` on it still fail as before.

## Root configuration and backends

2.x configuration (`<agent-root>/.betty/config.yaml`):

```yaml
schema_version: 2
workspace:
  repo_backend: worktree
  checkout_workers: 8   # optional; when unset there is no such line in the file
```

```bash
betty config show --json
betty config set repo-backend worktree --json
betty config set checkout-workers <1-64|auto> --json
```

There are only two backends: `worktree` (the default) and the deprecated `dangerously-cursor-source`. The deprecated backend can still be used, tasks that already use it keep working, but a future major version may remove it. While it is the configured default, the results of `init`, `config show` and `config set` carry a `warning`; when the task has (in a dry run, would have) a repo materialized with it, the results of `start` and `add-repo` (dry runs included) also carry a `warning`. Do not choose it for new tasks on your own; when you see this `warning`, tell the user, and whether to switch back with `betty config set repo-backend worktree` is the user's decision. The source-repo backend requires the registry to have a `local_path`, and supports Cursor only. A clean source repo is switched to the task branch; when it has uncommitted changes it still enters the workspace but keeps the current branch, and reports `status: skipped`, `reason: dirty-source-repo` in `sourceBranchStatus`. Do not automatically stash, discard or commit the user's state.

### checkout-workers

All worktree checkouts use Git parallel checkout by default: `start`, `add-repo` (including rebuilding a missing checkout when `start` resumes) and `child create` create every worktree with `-c checkout.workers=<n>`, where `<n>` defaults to `min(8, CPU cores)`, and a full checkout of a large repo is noticeably faster. For a repo with a pre-warmed pool, when there is a suitable entry, `start`/`add-repo` claim the entry instead and do not run `git worktree add` (see [worktree-pool.md](worktree-pool.md)): the fill that builds an entry and the `git checkout --detach` that moves the entry to the task baseline also carry this concurrency.

- `betty config set checkout-workers <n>` changes it to an integer from 1 to 64 (it may exceed the core count), `1` turns parallelism off and keeps it serial, and `auto` deletes the setting and restores the default; any other value (including `0`, decimals, above 64) returns `VALIDATION_ERROR` and does not change the configuration.
- The value is passed to Git on the command line and takes precedence over `checkout.workers` in the user's Git configuration; it takes effect from the next `start`, `add-repo` or `child create`, and existing checkouts and the shape of all JSON results are unchanged (the result does not report the concurrency).
- Git before 2.32 does not support parallel checkout and ignores the setting; when the number of files is below `checkout.thresholdForParallelism` (default 100), Git itself does not parallelize either; `dangerously-cursor-source` is not a Git worktree and is not affected.
- Suggest the user change it only when checkout is really slow, or when the disk/antivirus software has trouble under parallel writes; do not modify the user's root configuration on your own to speed things up.

When `checkout_workers` has been hand-edited to something that is not an integer from 1 to 64, every command that reads the root configuration returns `CONFIG_ERROR`: `config show`, `config set` (the same for both keys, even `config set checkout-workers auto`, because it reads the file first), `init` without `--repo-backend`, `start`, `add-repo` and `child create`. Fix: edit it correctly or delete the `checkout_workers` line in `<agent-root>/.betty/config.yaml` directly, or run `betty init --repo-backend <backend>` (it replaces the invalid configuration and keeps only that backend; one with a higher `schema_version` it refuses to touch). `child create` (dry run included) reads the root configuration first, and any invalid root configuration makes it return `CONFIG_ERROR` immediately, running no Hook and creating nothing.

## Mirror maintenance

Mirrors are never repacked automatically, and the task worktrees write their objects into the shared mirror, so loose objects and packs accumulate. `cache gc` maintains them without ever pruning a Git object:

```bash
betty cache gc [<repo>...] --json             # read-only: each mirror's objects (git count-objects -v)
betty cache gc [<repo>...] --execute --json   # only after the user agrees
```

- The dry run changes nothing; read `mirrors[].objects` (`looseObjects`, `packs`, `looseBytes`, `packBytes`, `multiPackIndex`). Its `hint` gives the complete `--execute` command. A named repo without a mirror is `VALIDATION_ERROR` with `details.mirrors`.
- `--execute` runs `git maintenance run --task=loose-objects --task=incremental-repack` twice on each mirror under its mirror lock: every loose object, unreachable ones included, goes into a pack, small packs are repacked and a multi-pack-index is written (a mirror without a pack file, as one cloned from a local repository that was never packed, gets loose-objects alone first). It needs Git 2.30 or later (`GIT_CACHE_ERROR` otherwise; `maintenance.supported` of the dry run says so first).
- Read every `mirrors[].maintenance.status`, not only the exit code, which is 0 for each of these: `done` (with the counts `after`), `skipped` with `reason: "mirror-locked"` (another command holds the mirror lock: run it again later) or `"fill-running"` (a pool fill runs: wait for `fill.running` to be false in `pool status`), or `skipped` with `reason: "maintenance-running"` (the mirror's `objects/maintenance.lock`, path in `lock`, exists, so Git would do nothing: another git maintenance runs on it, or one that was killed left the lock; remove the file only once no `git maintenance` process runs on that mirror, after asking the user). The `message` counts the outcomes, and `hint` (null when every mirror was maintained) gives the complete command for the mirrors left.
- When the maintenance of a mirror fails, the command still maintains the others, then fails with `GIT_CACHE_ERROR` (exit 4): `error.details` holds the whole result, where that mirror's `maintenance` is `failed` with Git's `error`, and `error.hint` gives the command for the mirrors left.
- A large mirror takes minutes, and meanwhile every command that clones or fetches it (`start`, `add-repo`, `restore-repo`, `repo pull`, `cache fetch`) waits up to 60 seconds for its lock and then fails with `Timed out waiting for lock`: run it when no task of that repo is being created, and name the repos to keep it short.

## Business configuration

```bash
betty business add webapp --repo api --checkout full --json
betty business ls --json
betty business show webapp --json
```

`business add` adds or updates a business/repository configuration. Checkout types other than `full` come from plugins (see `betty plugins list --json`); the extra `business add` flags they contribute and their requirements (for example a `git_url`, or a binary on PATH that is checked before `start`/`add-repo` do anything) are part of that plugin's own documentation. When a plugin-provided checkout type is requested and its plugin is not loaded, `start`/`add-repo`/resume fail with `CONFIG_ERROR`, while `status`/`end` keep working.

## Personal prompt

Configure once per agent root: personal habits are stored as `.betty/personal-prompt.md` under that workspace's configuration directory (the same directory as `config.yaml`, resolved with `--root`/`BETTY_ROOT`, **not** in the user-global directory of `launch.yaml`); on every new task creation it is snapshotted into the manifest's `task.personal_prompt`, and written imperatively at the end of the workspace-root `AGENTS.md` in the `## User Instructions` section.

```bash
betty prompt show --json
betty prompt set --text "Always reply in English." --json
betty prompt set --file ~/my-prompt.md --json
cat my-prompt.md | betty prompt set --stdin --json
betty prompt clear --json
betty prompt sync --json                    # preview: which existing tasks would get the current prompt
betty prompt sync --all --execute --json    # or name the tasks instead of --all
```

Which one to use:

- "Do this in all tasks from now on": `prompt set`. It overwrites the whole text, so read it with `prompt show` first and merge.
- "Do this in this task": `start --instructions` for a new task; for an existing one see [task-creation.md](task-creation.md#instructions-for-one-task).
- The prompt has changed and existing tasks should follow it too: run `prompt sync` as a preview, show the user what would change, and add `--execute` only after they agree.

- The content is plain Markdown, multi-line supported; `set` takes exactly one of three (`--text`/`--file`/`--stdin`), empty content or an empty `--file` path reports `VALIDATION_ERROR`, and use `clear` to empty it.
- Snapshot semantics: resume, `add-repo` and `doctor --repair` all regenerate that section only from the manifest's `task.personal_prompt`, with no duplicate injection and no loss; later changing or clearing the prompt under that root does **not** reach old workspaces by itself; only `prompt sync` brings it into them.
- `prompt sync` changes `task.personal_prompt` and `AGENTS.md` of the tasks whose snapshot is not the current prompt, and nothing else. Without `--execute` it writes nothing. In `changed`, `change` is `add`, `replace` or `remove` (after `prompt clear`), and `agentsDrifted: true` means that `AGENTS.md` was edited by hand or comes from an earlier version, so that more than the prompt changes: tell the user. The command succeeds although tasks failed, so always read `failed`; for `lock-held` with `retryable: true`, run it again later. Pass `notice` on: sessions that are already running may keep to the old rules until they are resumed.
- Do not hand-edit the business repository's own `AGENTS.md`; the personal section belongs only to the task workspace's root file. For the result shape see `docs/json-schemas/prompt-result.schema.json`.

## Plugins

```bash
betty plugins list --json
```

Read-only: lists the plugins loaded by the current install (those bundled by the distribution first, then those configured in `<root>/<root config dir>/plugins.yaml`), each item containing `name`, `version`, `apiVersion`, `source` (`bundled` or `config`), `module`, `status` (`loaded` or `failed`), `provides` and `error`. It writes nothing to the root or tasks. When there is no plugin at all, `plugins` is an empty array and the behavior is exactly the same as before.

When a plugin fails to load: `plugins list` and `doctor` report it as data (`plugins list` still exits 0, and `doctor` adds an error check of category `plugins`), and every other command except `update` (which stays available so you can recover or install a fixed release) refuses to run with `CONFIG_ERROR` and exit code 3. First read `error.details.reason` (`not-found`, `invalid-export`, `duplicate`, `incompatible-api`, `incompatible-core`, `profile-not-bundled`, `invalid-config`), fix it or disable that plugin in `plugins.yaml` and retry, and do not work around it. The plugin root directory comes from `--root`, then the root environment variable, and finally the default root. Do not write or install plugins on your own; the authoring rules are in `docs/plugins.md`.
