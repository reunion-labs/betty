# Context Files

Task context is intentionally lightweight.

`AGENTS.md` is the stable generated protocol. It tells agents to read `context/current-task.md` and `context/manifest.yaml`, discover repository facts before asking the user, read each repository's own `AGENTS.md` or contributor guide before changing it, and read files an integration keeps under `context/<integration>/`. Every session of every task reads it, so its Working Rules state each rule once and give the reason for each prohibition: business code is edited, and repo commands run with an explicit cwd, only in each repository's `Path` under Active Repositories; nothing runs from the task root, which is not a repository; a worktree's mirror is not pruned or rebuilt while the task is active, because the checkout needs it; and `cache`, `archive` and `quarantine` are not edited, because other tasks share the mirrors and what the CLI set aside can be the only copy of work. The origin rule appears only when the task has a task-local repo, and the materialization rule only when it has a `dangerously-cursor-source` repo. Its Record Keeping section fixes where records go and what shape they take (see [Record keeping](#record-keeping)); it does not prescribe how agents work.

For each repo it includes:

- physical and logical paths;
- source identity and origin URL;
- base ref and task branch (and, in a child task, the base commit);
- checkout and materialization;
- business membership;
- checkout-provider details when a plugin supplies the checkout type.

`Path` is where the repository's work happens. For a worktree or provider-checkout repo it is relative to the task root, and the Working Rules say so and add that `Source` and `Local Path` name the registered source the checkout was created from, which lies outside the task, so nothing is edited, built or committed there; a `dangerously-cursor-source` repo's `Path` is that source checkout itself, so a task with only such repos gets neither sentence, and a mixed task gets them for its task-local repos. A repo registered with `repo add --read-only` renders `Read Only: true`, and a task with such a repo gets one more Working Rule: read it, but do not edit, commit or push in it. Nothing else enforces it.

Worktree and provider-checkout repos use the task-local path recorded in the manifest. New entries preserve cross-platform-safe Git remote path segments, for example `git@example.com:team/service.git` becomes `repos/team/service`; local, raw empty/dot URL, Windows-reserved, trailing-dot, and other unsafe forms use the safe registered name. A valid repo identity that is unsafe only as a directory segment receives a deterministic sanitized-and-hashed fallback; identity-invalid names remain rejected. Colliding paths or existing/creation-time symbolic-link redirection fail before provisioning; persisted case-only aliases fail before repo access. `dangerously-cursor-source` lists its absolute source path and adds a note to the generated guidance that the workspace supports Cursor only.

A repository-free task (`start` without a repository selection, or `--no-repos`) gets the same surface set with no-repository wording instead: Active Repositories renders `None.` plus guidance to keep Prompt/configuration drafts and research under the task root or `context/` and to add the first repository with `add-repo`; the startup protocol omits repository discovery and repository-contributor-guide steps; the working rules forbid running repository commands against imagined repositories; and the Cursor rule states that no business repositories exist. The `.code-workspace` still contains the `task-context` folder mapped to `.` so task files remain openable, and it has no repository folders. After `add-repo` or `restore-repo` gives the task a repository, the surfaces regenerate with the normal repository wording; removing the last repository with `remove-repo` regenerates the no-repository wording.

`context/current-task.md` is the current-state snapshot of the task. New tasks get these sections, in this order: Goal, Current State, Next Step, Open Questions, Decisions, Constraints, Success Criteria, Expected Output, Known Facts, Background, an optional Additional Context, and Task Info (creation time and task type). `start` can seed it with:

- `--goal`
- `--background`
- `--success-criteria`
- `--known-fact`
- `--constraint`
- `--expected-output`
- `--open-question`
- `--context-file`
- `--context-stdin` (both render as Additional Context)
- `--task-type`

Omitted values render as a short HTML comment that says what belongs in the section, not as `TBD`; an omitted `--constraint` renders the default "work only inside this task workspace" line, which for a `--no-repos` task states that no business repositories exist and forbids repository commands against imagined repositories. The repository list is not repeated here because `add-repo` could not keep it current; it lives in `AGENTS.md` and the manifest. After creation the file is user-owned: `add-repo`, `remove-repo`, `restore-repo`, resume, and doctor repair preserve it, and existing tasks keep their original layout. The one exception is that default constraint line itself: whenever task files are rendered, a line that is exactly the generator's repository wording is switched to the no-repository wording when the manifest has no repos, and the reverse, so the line follows `remove-repo` of the last repo and `restore-repo` or `add-repo` giving the workspace a repo again; a line a user edited, or a file where it does not occur exactly once, is untouched. The only CLI edits come from a failed new `start` or a failed `child create` that kept its directory. A failed `start` inserts a note between `<!-- betty:start-failure -->` and `<!-- /betty:start-failure -->` under `## Current State`, and the next successful `start` removes exactly that block. A failed `child create` inserts the same block, telling the reader to end the child and create it again, because a child task is never resumed.

`context/manifest.yaml` is the machine-readable task source of truth. It requires schema v3 with explicit checkout and materialization for every repo. See [Manifest Schema](manifest-schema.md).

`workspace_name` is recorded verbatim. The `.code-workspace` filename remains ASCII: if a display name contains non-ASCII characters, it falls back to the ASCII task slug. Use the returned `workspacePath` only for Cursor.

The generated `## Tooling` section names the task's `status`, `doctor`, `hooks status` and `end --dry-run` commands. Its doctor line also says that `doctor` exits 1 whenever `ok` is false, uncommitted changes included, with the result in `error.details`, that `operational: true` there means the workspace is usable, and that the error's hint says whether a repair applies (see [CLI contract](cli-contract.md#list-status-and-doctor)), so an agent does not take normal drift for a broken workspace.

On a local graphical client with Cursor on PATH, the workspace opens with `cursor --new-window "<workspacePath>"`. The section does not name `betty open`, which is deprecated (see [CLI contract](cli-contract.md#open-in-a-local-terminal)).

Codex App receives the URL-encoded task root:

```bash
open "codex://threads/new?path=<url-encoded-task-root>"
```

Do not pass a `.code-workspace` path to Codex App.

`add-repo` regenerates `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/task-context.mdc`, and the canonical `.code-workspace` from the updated manifest. Task-local Cursor folders use each repo's recorded logical path, including nested paths; source-backed folders point at their absolute source paths. No generated task file depends on a workspace-local CLI shim.

Those four surfaces are deterministic derivatives of the manifest. Each rewrite replaces the file by renaming a temporary copy staged in `context/` over it, so no reader sees a truncated file (the mode, a symlink and a hard link are handled as the [CLI contract](cli-contract.md#start-and-resume) describes under task file writes). `doctor` reports missing or content-drifted copies as `repairable`; `doctor --repair --execute` may regenerate them. It never regenerates `context/current-task.md`, because that file is user-owned after creation. When a release changes the generated text, existing tasks report their surfaces as `repairable`, and a plain `doctor` exits with `VALIDATION_ERROR`, until `doctor --repair --execute`, `add-repo`, or a resumed `start` regenerates them.

## Record keeping

The generated Record Keeping section gives every task the same places for records:

| Path | Owner | Shape |
| --- | --- | --- |
| `context/current-task.md` | Agents and users | Current state, rewritten in place; readable in one pass (roughly 200 lines). When betty changes it (the default Constraints line, the start-failure note), it replaces the file through a temporary `context/.current-task.md.tmp-<pid>-<hex>`, as it does the generated surfaces (see [CLI contract](cli-contract.md#start-and-resume), task file writes); a leftover from a crash is safe to delete. |
| `context/notes/log.md` | Agents | History, one dated line per event. Created on first use. |
| `context/notes/<topic>.md` | Agents | Conclusions such as designs, investigation reports, and review results. |
| `context/notes/validation.md` | Agents | One table row per check: date, check, how, result, evidence path. `start` creates it with the table header. |
| `context/evidence/<YYYYMMDD>-<topic>/` | Agents | Raw outputs such as JSON, logs, stderr, and screenshots, linked from a conclusion. |
| `context/runs/` | betty | Command logs of commands that change the task, plus `index.jsonl` with one line per logged command. Agents do not write here. |
| `context/restore-points/<repo>/<id>/` | betty | One restore point per `remove-repo` of a repo: `restore-point.json` ([schema](json-schemas/restore-point.schema.json)) with the manifest entry, HEAD, branches and state (`prepared`, `removing`, `removed`, `restoring`, `restored`, `discarded`); `repo.bundle` with the unpushed commits (for a standalone clone, every commit the base lacks), when there were any; `snapshot/` with `index.patch`, `worktree.patch` and `files/` when `--force` kept uncommitted work. `restore-repo` reads them; the newest id of a repo is the one used. They are built in `.staging-<id>` and renamed, never expire, are archived with `context/` by `end`, and are not edited by hand or by Agents. |
| `context/<integration>/` | That integration | Files an external orchestrator keeps for the task, such as a dispatch handoff. |
| `context/child-results/<child>/` | betty (`child return`) | What a child task handed back, one directory per child task. Read it; betty never merges it elsewhere. See [Child tasks](#child-tasks). |
| `context/inherited/` | betty (`child create`) | In a child task: materials copied from the parent's `context/` and the `files.json` receipt. Snapshots; never synced. |
| `context/result.md` | Agents of a child task | The child's delivery summary, which its `AGENTS.md` describes, handed back with `child return` together with the files it links to. |

## Child tasks

A child task created by `betty child create` gets the normal surfaces, rendered from its manifest, with two additions to `AGENTS.md`:

- a `## Parent Task` section after Task Identity: the parent task id; that each repo's task branch starts at the parent checkout commit listed as `Base Commit` and that later parent changes never arrive; that `context/inherited/` holds snapshots described by `context/inherited/files.json` and that new conclusions go to the child's own `context/notes/`; not to edit the parent or sibling tasks and to inspect the parent read-only with `betty status <parent-id> --json`; what the delivery summary `context/result.md` covers (the problem and fix, each repo's base and fix commit or MR with the integration order, the validation and its evidence, and remaining risks), that the evidence goes to `context/evidence/`, and how to hand the summary back together with the files it links to, with `betty child return <child> --path result.md --path evidence --json` and a `--path` for every other linked file, landing in the parent's `context/child-results/<child>/`, while code reaches the parent only through review and an explicit merge or cherry-pick; and that the child must end before its parent;
- a `Base Commit` line under each repo in Active Repositories, from `base_ref_resolved_sha`.

`context/current-task.md` is seeded from the context options exactly as for `start`; betty does not create `context/result.md`. Links inside handed-back files should be relative and stay within `context/`, so they still resolve under the parent's `context/child-results/<child>/`. `child return` lists in `warnings` the links that will lead nowhere there, but copies only what a `--path` names.

`context/inherited/files.json` records what `child create` copied, and when, without any file contents:

```json
{
  "version": 1,
  "copied_at": "2026-10-15T09:49:34.652Z",
  "inputs": [{ "from": "context/notes/design.md", "to": "context/inherited/notes/design.md" }],
  "repo_local_files": [{ "repo": "web-app", "path": ".env.local" }]
}
```

The parent task itself is unchanged: its manifest records no children, its surfaces do not mention them, and `child return` writes only below its `context/child-results/`, plus its command log under `context/runs/`. Nothing syncs between the two tasks after creation.

## Lifecycle Hook context

Generated task guides use `hooks status --task-id <manifest-task-id>` and keep dependency readiness unverified; `status <task>` lists the newest runs as well. Hook state and JSON context are stored outside the workspace under `<agent-root>/hook-runs`. Script context v1 carries event/run identity, operation, phase, task/workspace/repo, execution snapshot/cwd and the main result including actual archiveRoot; see [Hook contract](lifecycle-hooks.md). No Hook declarations or repository Hook switches are stored in task context.

## Task instructions section

`task.instructions` in the manifest is what the user asks for in this one task. When it has text, the generated `AGENTS.md` has a `## Task Instructions` section after the standard sections and directly before `## User Instructions`. Its first sentence says that the text is for this task only and which one counts in a conflict: the instructions of the task override User Instructions, and give way to an explicit requirement in the sections above or in a repository's own instructions. Multi-line Markdown and non-ASCII text are preserved; CRLF line endings and surrounding whitespace are normalized, as for the personal prompt. Without text there is no section.

`betty start <slug> --instructions <text>` or `--instructions-file <path>` sets the field when the task is created. To change it later, edit it under `task` in `context/manifest.yaml` and run `betty doctor <task> --repair --execute --json`, which renders the section; a `start` that resumes the task refuses another text. It is not the place for goals, constraints or facts, which change as the work goes on: those belong in `context/current-task.md`. Resume, `add-repo`, `remove-repo`, `restore-repo`, `prompt sync` and `doctor --repair` keep the field and render the section again from it. `child create` does not copy it to the child. See [Manifest Schema](manifest-schema.md) for what earlier versions do with the field.

## Personal prompt section

When a task is created, the workspace personal prompt (`betty prompt`, stored as `personal-prompt.md` in the agent root's `.betty/` config directory) is snapshotted into the manifest field `task.personal_prompt`. The generated `AGENTS.md` renders it verbatim as its final `## User Instructions` section, after the standard sections and the instructions of the task, headed by an imperative instruction so agents treat the content as standing rules; multi-line Markdown and non-ASCII content are preserved. With no configured prompt the field is `null` and no section is rendered.

Because the section is a manifest derivative like the other surfaces, resume, `add-repo`, and `doctor --repair` regenerate it from the snapshot without duplication or loss. Changing or clearing the workspace prompt does not refresh the snapshot by itself: later `start` calls take the new content, and `betty prompt sync` gives it to existing tasks (see [CLI contract](cli-contract.md#personal-prompt)). The last line of the section says so. Business repositories' own `AGENTS.md` files are never modified.

## Prompt Hook request context

Prompt Hook requests snapshot prompt text, the Hook JSON context and selected runner binding; `requestDigest` binds the run/event/task IDs and the frozen request. Declared resources remain in the external run snapshot. This is distinct from `task.personal_prompt` standing instructions, and independent runners do not implicitly receive the invoking Agent's conversation. Caller mode receives the prompt text and context in the command's JSON (a confirmation error before the operation, or `callerFollowUps` after it) and performs it in the existing Agent context; the frozen request stays in the `handed-off` run. Durable operation records preserve the planned task identity and actual post-operation archive path.
