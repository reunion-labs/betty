# Integrating with Betty

This guide is for tools that build on the CLI: a bot, a personal assistant, an orchestrator that hands tasks to agents. Such a tool needs four things: create a task, see its state, act when it is created or ended, and find it again afterwards. The CLI has one surface for each, and each has an owner:

| Surface | For | Contract |
| --- | --- | --- |
| [Commands](#commands) | everything the tool does | [CLI contract](cli-contract.md) |
| [State](#state) | what a task looks like now | [JSON Schemas](json-schemas/) |
| [Events](#events) | what has to happen when a task is created or ended | [Lifecycle Hooks](lifecycle-hooks.md) |
| [Files](#files) | what the tool itself has to remember | [Context files](context.md#record-keeping) |

[`examples/integration/`](../examples/integration/README.md) is a complete integration in some 70 lines that uses all four. A test runs it, so it works with this version.

## Commands

Run the commands with `--json` and read nothing but their output.

- Success is `{ ok, command, data }` on stdout, failure `{ ok, command, error }` on stderr with an exit code other than 0 ([Output streams](cli-contract.md#output-streams)). Both can also have `warnings`, about keys in a file that this version does not know ([Warnings](cli-contract.md#warnings)): the command did its work without them, and the default of a misspelled key applies until it is corrected.
- Decide on `error.code`, `error.details.subcode` and `error.details.retryable` ([Errors and exit codes](cli-contract.md#errors-and-exit-codes)). `error.message` and `error.hint` are for people: show them, do not parse them.
- Name a task by its `id`. It stays the same for the whole life of the task and in the archive. The name that `start` takes (`slug`) can be used again after the task has ended.

| To | Run | Use from `data` |
| --- | --- | --- |
| create a task, or go on with it | [`start <name> --repo <repo>`](cli-contract.md#start-and-resume) | `task.id`, `taskRoot`, `resumed` |
| wait for its Hooks, such as an installation of dependencies | [`hooks wait --task <id>`](cli-contract.md#dependencies) | `runs[].status`, `runs[].hookId` |
| see its state | [`status <id>`](cli-contract.md#list-status-and-doctor) | see [State](#state) |
| see what its end would do | [`end <id> --dry-run`](cli-contract.md#end-and-reclaim) | `hasBlock`, `requiresArchiveUntracked`, `requiresArchiveUnpushed`, `plan` |
| end it | `end <id> --execute` | `archiveRoot` |
| find it after its end | [`archive show <id>`](cli-contract.md#show-an-archive) | `endedAt`, `archiveRoot`, `repos`, `file` |

`resumed: true` means that `start` did not create the task: it was there before. Do not end it for somebody else. End only a task that your tool created, as your own record of it says.

`end --execute` refuses what it would lose. Pass `--archive-untracked` and `--archive-unpushed` when the preview says so, and leave `--force` to the user.

**What can change.** By default, the commands, their options, the error codes and the fields in the [JSON Schemas](json-schemas/) stay compatible. Betty is pre-1.0, though: until 1.0, a minor version may still change them. Such a change needs a decision of the maintainers, an entry in the [changelog](../CHANGELOG.md) and a migration note. Read the changelog before you update; a global npm installation [updates itself](auto-update.md) by default, until `betty update config disable`. New fields and new values can come with every version, so ignore what you do not know. For the same reason, do not check output against a schema that came with another version.

## State

| Question | Answer |
| --- | --- |
| Which tasks are there? | [`ls`](cli-contract.md#list-status-and-doctor): `id`, `slug`, `root`, `createdAt`. With `--fields`, also `repos` and `lastActivityAt`. An item with `error` instead is a task that cannot be read. |
| What is going on in one? | `status <id>`: for each repository in `repos`, `branch`, `dirty` and `delivery` (commits, and those that are not pushed); in `hooks`, the newest Hook runs |
| Where is it on the disk? | [`locate <id>`](cli-contract.md#locate-an-active-task): `taskRoot` |
| How far is a child task? | [`child status <id>`](cli-contract.md#child-tasks) |
| Which tasks have ended? | [`archive ls`](cli-contract.md#list-archives) |

**Do not parse `context/manifest.yaml`**, and do not write it. It is the CLI's own record: its layout has a version and changes with the CLI. The same goes for the files in `.betty/`, `cache/` and `hook-runs/` of the agent root. What stays compatible by default is the output of `status`, `ls` and `archive show`, see [What can change](#commands).

`status` runs Git in every repository, so do not call it every second. To learn that a task was created or ended, use an event.

## Events

A [lifecycle Hook](lifecycle-hooks.md) runs a script of yours when a task is created or ended, or when a repository is added. An integration has a Hook file of its own, so that installing or removing it changes nothing for the others:

```text
<user configuration directory>/
  hooks.json                    the user's own Hooks: not yours
  hooks.d/
    demo-bot.json               your Hook file
    demo-bot/                   your scripts and everything else you need
      close-session.mjs
```

```json
{
  "schema_version": 1,
  "hooks": [{
    "id": "close-session",
    "enabled": true,
    "events": ["workspace.destroy.before"],
    "script": "demo-bot/close-session.mjs",
    "interpreter": "node",
    "on_failure": "warn"
  }]
}
```

The rules for the file are in [One file per integration](lifecycle-hooks.md#one-file-per-integration). In short:

- **To install:** take the directory from `integrationsDir` of `betty hooks inspect --json`; do not work it out yourself. Write your directory first. Write the Hook file last, under a name that does not end with `.json`, and rename it.
- **To check:** run `betty hooks inspect --json` again. Your file has to be in `configs`. When it is in `skipped`, `reason` says why.
- **To remove:** delete the Hook file first, then your directory. A Hook file whose script is gone stops every `start` and `end`.
- **Never touch** `hooks.json` or the file of another integration.

About the Hook itself:

- It runs for **every** task, also for those that your tool did not create. Look for your own record in the task first, and exit with 0 when there is none.
- `BETTY_HOOK_CONTEXT` names a JSON file with the event, the task and its paths ([schema](json-schemas/hook-context.schema.json)). Take everything from there.
- A synchronous Hook holds the command up, and one of a `before` event with the default `on_failure: "block"` also refuses the operation when it fails. Use that only for a check that has to stop the operation. For everything else set `on_failure: "warn"`, or `mode: "async"` when nobody has to wait for it.
- `workspace.destroy.before` is the last event in which the files of the task are still in their place. After it, they are in the archive.
- When your Hook file uses a key that a later version adds, an older one that knows `hooks.d/` ignores the key and names it in `warnings`; it does not refuse the file. So make sure that your Hook does no harm without that key. A higher `schema_version` is refused, and so is a key that looks like a misspelled `hooks`, `enabled` or `args`, when the right one is not there.
- 0.4.0 and earlier do not know `hooks.d/`. They run none of its Hooks and do not say so. There, `betty hooks inspect --json` without a directory is an error, so an installer finds out at once.

## Files

| Place | Whose |
| --- | --- |
| `context/<integration>/` in the task | Yours, for what you have to remember about this task: the id of a session, who was asked, what was sent. It is archived with the task. |
| `hooks.d/<integration>.json` and `hooks.d/<integration>/` | Yours, see [Events](#events) |
| the rest of `context/` | The task's and its agents': [Record keeping](context.md#record-keeping) says what goes where |
| everything else in the agent root | The CLI's |

Take `taskRoot` from a result and put your directory into it. Do not keep secrets there, because an archive stays until somebody deletes it.

**Do not search `archive/`**, and do not read `archive/index.jsonl`. After the end of a task, `betty archive show <id> --json` says where everything is. It also takes the path that a file had in the task: `file.archivedPath` is the place where that file is now.

What you know about many tasks at once, such as a list of all open sessions, belongs in the storage of your tool, with the `id` of the task as the key.
