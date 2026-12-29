# Opening a remote task over SSH

`betty open` is deprecated in all its forms: it keeps working, gets no new features and may be removed in a future major release, and every result says so in `warning` (nothing to act on). Do not suggest it: hand the task off as [open-workspace.md](open-workspace.md#handing-off-a-remote-task-without-a-client-channel) says.

Read this file when the user asks for this form of `betty open` itself, the Agent really runs on the user's local graphical client, the user wants to open a task on a remote dev machine, and a target/App has been explicitly configured; also read it to handle the errors of `open --target --app` (including `REMOTE_NEEDS_USER_ACTION` and `REMOTE_UNSUPPORTED`).

Do not use this branch otherwise: an Agent on a dev machine cannot start a GUI for the user from a plain SSH session; a technical diagnosis may be an explicit dry-run, but it must not claim it opened anything, and the task is handed off manually as [open-workspace.md](open-workspace.md) says. The only exception is `--ide cursor` when the Agent is already inside a Cursor Remote-SSH integrated terminal: it calls back the connected window through the session's own IPC channel, does not belong to this branch and needs no target/App (also in open-workspace.md). Unconfigured or unsupported clients keep using the manual handoff format of open-workspace.md.

```bash
betty open <exact-task> --target <target-id> --app <app-id> --dry-run --json
betty open <exact-task> --target <target-id> --app <app-id> --json
```

## Arguments and configuration

Both arguments must be given explicitly together; `--agent`/`--terminal`/`--mode` are rejected, and no coding Agent or business task is started. `schema_version: 2` of the user-global `launch.yaml` (location in [open-terminal.md](open-terminal.md#launchyaml)) keeps all local fields of v1 and adds `remote_targets` and `remote_apps`, with no default target/App and no automatic file changes.

- A target's fields are the SSH alias `ssh_host`, the Linux absolute path `task_root`, the optional `executable` (defaults to the CLI name) and `connect_timeout_seconds`; user@host, URLs, arbitrary directory selectors or shell helpers must not be used. Before first use, the user prepares the SSH identity and a trusted host key.
- All target/App configuration keys and explicitly selected values use the same ID validation: non-empty, not pure whitespace, valid Unicode, no ASCII control characters/DEL, at most 4096 UTF-16 units, with no automatic trim or normalization. These fields must pass before SSH; after locate returns, the complete request is validated again before any App call.
- An App is `argv-v1` (executable, platforms, open_args) or `exec-json-v1` (executable, platforms, optional literal args/driver_options). The argv placeholders are limited to `sshHost`/`targetId`/`taskId`/`taskSlug`/`displayName`/`remoteTaskRoot`/`sshHostUriComponent`/`remoteTaskRootUriPath`; the URI scheme is in configuration, not in core. driver_options is an interpolation-free JSON object (depth 8, 4096 nodes, 16 KiB), not an execution DSL.
- An external driver is code the user trusts to execute and is not a sandbox; a dry-run may only read/probe, and must not launch/focus/create/write, and the CLI must not automatically rewrite the global profile, hotkeys or SSH configuration.

## What runs on the remote side

The remote side always runs the read-only `BETTY_AUTO_UPDATE=0 betty --root <root> --no-auto-update --json locate -- <selector>`: the remote shell command always carries the `BETTY_AUTO_UPDATE=0` prefix (a switch that old CLIs also recognize), and locate additionally carries `--no-auto-update` explicitly, so a read-only probe never schedules a background update check or install on the remote side.

locate resolves the active task by exact directory/id/slug, finally checks the real directory and containment, and returns the canonical agentRoot/tasksRoot/taskRoot, taskName, selector, platform and task identity of schemaVersion 1; the logical taskRoot/cwd and the JSON shape of a local open are unchanged. locate writes no implicit log and can run on its own from an SSH session. When an old remote CLI lacks locate, it is used only as a fixed `BETTY_AUTO_UPDATE=0 <exe> --version` diagnosis (only the environment prefix, no new flag, so old versions can run), and it does not fall back to ls, upgrade, create a task or run a user shell script.

The combined stdout+stderr of locate/version/driver is limited to 1 MiB; the runner keeps the real ENOBUFS, an overrun takes precedence over ordinary non-zero exit handling, and a locate overrun immediately reports size-limit and does not wrongly run the version probe.

## Guiding the user through errors

When the remote branch reports an error, follow `error.hint`/`error.details` to guide the user directly; do not guess the cause and do not parse localized stderr (the raw SSH/driver stderr deliberately does not enter the envelope):

- An invalid `ssh_host` configuration (the issues of CONFIG_ERROR) means you must use a Host alias from `~/.ssh/config`, and the issue text carries Host/HostName/User examples; have the user first add the alias, set up key login and trust the host key, then fill the alias back into ssh_host, and never fill in user@host or `-o` arguments on their behalf.
- Unknown remote target/App (CONFIG_ERROR): details give configPath and configuredTargets/configuredApps; an empty list means the v2 section is not configured, a non-empty list means the id was misspelled or left out, and the missing configuration follows the field list in the hint.
- A missing local ssh/App executable: `details.sshFound`/`appFound` say which one is missing.
- Template, platform, spawn and protocol errors name what to change: `details.app` plus `argIndex` point at `remote_apps.<app>.open_args[<index>]`; a platform mismatch gives `appPlatforms`/`clientPlatform`; a spawn failure gives `errno` only; `details.issues` lists the failing field paths, issue codes and a fixed message per code (never values); a locate mismatch gives `details.failedChecks`; driver response errors name the mismatched binding fields, the failing step index/id or evidence index. Pass these and `error.hint` to the user or the driver author; do not ask for raw driver output.
- Remote task resolution failed: `details.diagnosis=remote-cli-error`, and remoteCode + remoteCommand are the remote betty's own business error; have the user rerun remoteCommand on the dev machine to resolve it. When remoteCode is `NODE_UNSUPPORTED`, the node that runs the CLI in the remote non-interactive SSH environment is below 22 (an npm-installed `betty` takes the node on that environment's PATH through `#!/usr/bin/env node`): have the user rerun remoteCommand with the same non-interactive SSH to confirm (an interactive shell may load another Node and cannot be used as evidence), switch that environment's node to 22+ and retry with the original command, and do not change the selector or add arguments.
- Remote locate failed while the remote version is readable: `diagnosis=locate-failed-version-readable`. This is an **uncertain** state: the locate exit code (255 connection interrupted, 137 killed, etc.) + a readable `--version` may mean the remote CLI does not support locate, or may be just a transport/process glitch, and you must never directly tell the user "the version is too old, go upgrade". Have the user manually rerun remoteCommand with the same non-interactive SSH options as in the hint: upgrade only if the rerun explicitly reports that locate is unsupported (required capability: locate protocol 1); if it fails the same way, troubleshoot by `details.checks`.
- Remote locate is unavailable: `diagnosis=ssh-or-remote-executable-unavailable` and remoteVersion is null; troubleshoot in the order of the five `details.checks`:
  1. `ssh -G` alias resolution;
  2. a non-interactive login self-check with the same options as the real call, including `RemoteCommand=none`, whose command you can copy directly: the outer argv of the whole command is POSIX-quoted, including the last argument that itself carries remote quoting; paste it in a POSIX shell (bash/zsh on macOS/Linux, Git Bash/WSL on Windows). The production SSH transport passes argv directly and does not go through a local shell; the quoting only protects manual copying, so spaces, single quotes, Unicode, semicolons/command substitution and similar characters are not split by the local shell. On failure first run an interactive `ssh <alias>` to see the real reason, and install a key only after confirming it is an authentication failure;
  3. host key trust;
  4. network/timeout/jump host;
  5. run `'<exe> --version'` with the same non-interactive SSH to check PATH, or switch to an absolute-path `executable`; the PATH of an interactive shell cannot be used as evidence. An executable that starts with `~` is quoted as a whole and never expanded; the hint and this check then ask for an absolute path.

  `details.interactiveConnect` can be sent to the user for an interactive connection; after fixing it, retry with the original command, and do not change the selector or add `--agent`.

## Reading the result

The result `kind: remote` is distinguished from a local result. `planned` is only a plan; `accepted-unverified` only means the launch was accepted; only an exact match of host/taskId/canonical root, a unique workspace handle and App readback evidence can be `verified`. argv can never be verified.

accepted-unverified must have at least one step with kind=launch, ran=true, status=0; empty steps/all read/all not executed cannot pass as a launch; read-only discovery of an existing workspace is carried by verified with exact readback evidence. A native new Terminal additionally needs native-terminal-probe, and SSH reconnect additionally needs a readback; creating a terminal through a driver does not replace acceptance of the native entry. `needs-user-action` → exit 2 / `REMOTE_NEEDS_USER_ACTION`, `unsupported` → exit 1 / `REMOTE_UNSUPPORTED`; the full result is in `error.details.result`. Do not tell the user "opened and verified" merely because of exit 0.

## First-version scope

Cursor experimental argv; native CMUX is only a driver/protocol demo, and a real GUI tab/split/reopen remains to be verified, so do not mix it up with the existing local cmux TUI launcher; iTerm2 is only a conditional entry for Current Profile/Duplicate, and the default Cmd-T is unsupported. The repository's `examples/remote-open` is a checkout-only example and is not installed with npm; the other Apps' demos do not control the GUI.
