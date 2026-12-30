# Manifest Schema

`context/manifest.yaml` is the source of truth for an active task. Betty accepts only `schema_version: 3`; it does not infer or upgrade other layouts at runtime. A higher version fails with the [subcode](cli-contract.md#subcodes) `unsupported-file-version`. A key that this schema does not have is ignored with a [warning](cli-contract.md#warnings) and stays in the file when a command writes it again; versions up to 0.4.0 refuse the manifest for it.

Repo names may contain letters, numbers, `.`, `_`, and `-`, but cannot be `.` or `..`. A logical repo path starts with `repos/` followed by one or more safe segments using the same character set. Absolute paths, backslashes, empty segments, `.` / `..`, Windows reserved device names (`CON`, `NUL`, `COM1`, and peers, including filename extensions), trailing dots, exact/prefix overlaps, and symbolic-link ancestors are rejected. Start and add-repo create and verify parent directories one segment at a time before local refresh, source fetch, manifest persistence, mirror refresh, or checkout provisioning, then perform best-effort rechecks immediately before checkout. New path planning additionally rejects case-insensitive collisions at the same boundary. Existing manifests whose paths differ only by case remain readable as schema-v3 data for compatibility, but every lifecycle operation rejects the aliasing path set before repo access on every OS. The symlink checks reject existing and creation-time redirection; they do not provide OS-level isolation from a same-user process replacing a directory after the final check.

When a repo is first added to a task, a safe network Git remote path is preserved below `repos/`: `git@example.com:team/service.git`, `ssh://git@example.com/team/service.git`, and `https://example.com/team/service.git` all map to `repos/team/service`. The host, transport, credentials, query, and fragment are not stored as path segments, and the terminal `.git` suffix is removed. Raw URL paths containing empty or dot segments are rejected before URL normalization. A local filesystem remote (including Windows drive and UNC forms), missing origin, or unsafe/unparseable path falls back to `repos/<registered-name>` when that segment is safe. A registered name that is a valid repo identity (the branch-component rules under `task_branch` below) but unsafe only as a cross-platform directory segment, such as `CON` or `NUL.txt`, instead uses a sanitized prefix plus a deterministic eight-hex hash. This fallback does not relax the identity rules below; invalid identities are rejected before start/add mutation. If two resulting paths overlap or collide case-insensitively—including equal paths from different hosts—the whole start/add operation fails before provisioning instead of silently renaming either repo. This derivation does not make `git_url` mandatory: `repo add --local-path` and `repo scan` already discover `origin` when present, and local-only full checkouts remain valid.

`remove-repo` deletes `repos.<name>` and keeps its original entry in the restore point (`context/restore-points/<repo>/<id>/restore-point.json`, `manifestEntry`); `restore-repo` writes that entry back unchanged, so the persisted path and task branch are the same after a restore. The schema is unchanged, and removing the last repo leaves `repos: {}`, as `start` without a selection does.

The selected value is persisted in `repos.<name>.path`. Existing manifests remain valid with `repos/<repo-name>`, and every later lifecycle command uses the persisted path rather than re-deriving it.

`task_branch` is `task/<slug>/<task-id>`, the same for every repo of a task: `start`, `add-repo` and `child create` all write it, also when `add-repo` adds a repo to an older task. Each component must use `[A-Za-z0-9._-]`, cannot be `.` or `..`, cannot start with `-` or `.`, and cannot end with `.` or `.lock`; `start` and `child create` derive the slug from the name they are given so that it always meets these rules (a name with nothing ASCII left becomes `task-<8 hex digits>`; see [Start and resume](cli-contract.md#start-and-resume)). The slug may still contain two dots in a row, which a repository-free task under it keeps, but no `task_branch` is built for such a slug: `start` with repositories, `add-repo` and `child create` refuse it with `CONFIG_ERROR` before they change anything. A new repo's registered name must meet the same rules, although it is no longer part of the branch. The shared name does not collide inside the CLI: every worktree repo has its own mirror (`cache/mirrors/<repo>.git`), and a provider or `dangerously-cursor-source` checkout has its own repository, so a task's branch exists once in each. Two repos of one task with network remotes also never push it to the same remote path, because their checkout paths are derived from that path and must not overlap; a repo whose path falls back to its registered name (local filesystem remote, no origin, unsafe remote path) is not compared by remote. Tasks created by earlier versions keep the `task/<slug>/<repo>/<task-id>` they recorded; every command uses the recorded `task_branch`, nothing renames it, and resuming such a task with `start` accepts either form for each repo.

## Schema v3

```yaml
schema_version: 3
task:
  id: a1b2c3d4
  slug: investigate
  workspace_name: Investigation Workspace
  created_at: "2026-07-12T10:00:00.000Z"
  personal_prompt: null
defaults:
  freshness_window_seconds: 300
repos:
  api-service:
    source:
      canonical: git@example.com:team/service.git
      value: /tmp/source/api-service
      type: local_path
      preference: local-first
      git_url: git@example.com:team/service.git
      local_path: /tmp/source/api-service
    cache: /home/alice/betty/cache/mirrors/api-service.git
    path: repos/team/service
    base_ref: main
    base_ref_resolved_sha: abc123
    task_branch: task/investigate/a1b2c3d4
    read_only: false
    runtime:
      checkout:
        type: full
      materialization:
        type: worktree
    fetch:
      last_at: "2026-07-12T10:00:01.000Z"
      last_status: fetched
```

The stable fields are:

- `source.canonical`: repository identity. It is `git_url` when available, otherwise the normalized local path.
- `source.value`: resolved source for the realized materialization. Worktrees use it to initialize or refresh the mirror, source-backed repos use the direct local path, and a checkout provider receives it as the repository source.
- `source.git_url`: authoritative `origin` for task worktrees when present.
- `cache`: bare mirror path. A worktree repo uses this path as its Git common-dir.
- `path`: persisted task-local logical checkout path; it may contain multiple safe segments below `repos/`.
- `base_ref`: the base branch or ref that was fetched, or a full 40-digit commit SHA that pins the task to that commit. This is the requested ref, except that `main` and `master` may fall back to one another when the requested default branch is absent; a worktree repo then records the one that was actually fetched. On resume and `add-repo`, an explicit `--base-ref` of `main` or `master` for a worktree repo matches a recorded `base_ref` of either, whether or not a fallback happened, and the recorded branch is kept.
- `base_ref_resolved_sha`: the task's base commit. Normally the base resolved during provisioning (fetched from the authoritative origin, or taken from the mirror when `base_ref` is a full commit SHA already there); the observed HEAD when a healthy checkout lacked one; the fork point with the resolved base for a preserved task branch that lacked one; or `null` before a source branch can be resolved.
- `runtime.checkout.type`: `full`, or a type supplied by a checkout provider plugin ([Plugins](plugins.md#checkout-providers)).
- `runtime.materialization.type`: `worktree`, `dangerously-cursor-source`, or the provider's type for a provider checkout.
- `fetch`: last mirror/source refresh result.

`task.workspace_name` is always present. It is a string when the caller supplied a display name and `null` when display should fall back to `task.slug`. The task root is the directory containing `context/manifest.yaml`; it is not duplicated in the manifest.

`task.personal_prompt` is an optional string or `null`. At `start`, the CLI snapshots the workspace personal prompt (the `betty prompt` Markdown file in the root's `.betty/` directory) into this field; `null` means no prompt was configured, and manifests written before this feature may omit the field entirely. The snapshot is rendered into the generated workspace `AGENTS.md` as its final `## User Instructions` section. Only `prompt sync` replaces it after creation: resume, `add-repo`, and surface repair derive the section from this field, and editing or clearing the workspace prompt alone rewrites no existing task.

`task.instructions` is an optional string or `null`: what the user asks for in this one task. The generated `AGENTS.md` renders it as `## Task Instructions`, directly before `## User Instructions` (see [Context files](context.md#task-instructions-section)). `start --instructions` or `--instructions-file` sets it for a new task; a change later is an edit by hand, followed by `doctor <task> --repair --execute`. No command writes the key into a task that has no instructions, not even as `null`: versions up to 0.3.0 do not know it and refuse the whole manifest with `unknown-key`, as all versions up to 0.4.0 do with a key that they do not know. Do not give instructions to a task that such a version still has to read.

`task.parent_id` is present only on a child task created by `betty child create`; it is the `task.id` of the parent task. The parent's manifest does not list its children: they are found by scanning active tasks for this field. A child repo copies the parent repo's `source`, `cache`, `path`, `read_only` and `runtime` (always a worktree checkout) and records:

- `base_ref`: the branch checked out in the parent checkout, or the commit itself when the parent checkout was on a detached `HEAD`;
- `base_ref_resolved_sha`: the exact parent checkout commit where the child's task branch starts;
- `fetch`: `last_at: null` and `last_status: parent-head`, because nothing was fetched.

The generated `AGENTS.md` of a child task renders this as a `## Parent Task` section and a `Base Commit` line per repo.

`runtime` is the extension point for checkout-specific metadata:

- A worktree full checkout records `checkout.type: full` and `materialization.type: worktree`.
- A source-backed full checkout records `materialization.type: dangerously-cursor-source`, `cursor_only: true`, `source_path`, and optional `branch_status`.
- A provider checkout records `checkout.type` and `materialization.type` equal to the provider's type, plus the provider's own `runtime[runtimeKey]` data. A manifest naming a type that no loaded plugin provides still parses, so `status`, `ls` and `end` work; commands that need the provider fail with `CONFIG_ERROR` ([Plugins](plugins.md#a-checkout-type-without-a-loaded-provider)).
