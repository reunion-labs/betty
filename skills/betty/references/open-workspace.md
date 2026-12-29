# Opening a task workspace and handing it off

Read this file when the user asks to open a task in Codex, Claude, Cursor or another graphical client, when you must decide whether the task workspace is local or remote for that client, or when the user asks for `betty open --ide cursor`.

`betty open` is deprecated in all its forms: it keeps working, gets no new features and may be removed in a future major release, and every result says so in `warning` (nothing to act on). Do not suggest it. Use it only when the user asks for it: `--ide cursor` is in the [last section](#opening-from-a-connected-cursor-remote-ssh-session), a terminal in [open-terminal.md](open-terminal.md), and a remote task over SSH from an Agent on the user's local graphical client in [remote-open.md](remote-open.md).

| Situation | Go to |
| --- | --- |
| You know the current terminal is the integrated terminal that the user's Cursor opened after connecting to this Linux dev machine over Remote-SSH, and the user wants the task opened in that Cursor | [Hand it off](#handing-off-a-remote-task-without-a-client-channel), or, when the user asks for `betty open --ide cursor`, [Opening from a connected Cursor Remote-SSH session](#opening-from-a-connected-cursor-remote-ssh-session); the local/remote decision below is not needed first |
| You have confirmed that the task root is on the machine where the graphical client runs | [Opening a local workspace](#opening-a-local-workspace) |
| Anything else, or you cannot tell | Decide as [Decide whether the workspace is local or remote](#decide-whether-the-workspace-is-local-or-remote) says; for a remote task without a client channel, [hand it off](#handing-off-a-remote-task-without-a-client-channel) |

First get the task's absolute paths from `betty ls --json` or `betty locate <task> --json`; do not assemble them from the task name:

- Codex App uses `root` (the `taskRoot` of `locate`).
- Cursor uses `workspacePath` (the full multi-repo `.code-workspace`).
- In a connected Cursor Remote-SSH integrated terminal, do not hand-build a `cursor` command from `workspacePath`: the dev machine's PATH usually has no `cursor`, and `workspacePath` may be a `/home` alias. Give the user the path to open instead.

## Decide whether the workspace is local or remote

Before any open action, first decide whether the task workspace is local or remote, taking as the baseline the machine where the graphical client the user is operating runs. Check in this order:

1. When the current session is already marked as SSH, a remote project or a dev-machine connection, treat it as remote.
2. When the session information is unclear, use the read-only check below to decide whether the Agent's execution environment comes from SSH; only check whether the variables exist, and do not print their values:

   ```bash
   if [ -n "${SSH_CONNECTION:-}" ] || [ -n "${SSH_CLIENT:-}" ] || [ -n "${CODEX_REMOTE_PAYLOAD:-}" ]; then
     printf 'remote\n'
   else
     printf 'unknown\n'
   fi
   ```

3. When the check result is `remote`, or the task is known to have been created on a dev machine, treat it as remote. `CODEX_REMOTE_PAYLOAD` is only an auxiliary signal of Codex; across clients, prefer the standard SSH variables and session metadata.
4. Only when the session has no remote signal and you have confirmed the task root is on the local filesystem of the graphical client, treat it as local; when you cannot confirm, hand off as remote.

Do not guess from the hostname, username or a path form such as `/home/...`. That the Agent's shell or backend runs on a dev machine does not mean the task workspace is a local directory for a local graphical client such as Codex, Claude or Cursor.

After deciding it is remote, also distinguish two situations:

1. The current terminal is itself the integrated terminal that the user's Cursor opened after connecting to this dev machine through Remote-SSH: the environment has the `VSCODE_IPC_HOOK_CLI` injected by Cursor, and the host has a running cursor-server of the same user. The user is already connected, so [the handoff](#handing-off-a-remote-task-without-a-client-channel) only needs the path. A channel also exists that calls back, through the session socket, the local Cursor window: only when the user asks for `betty open --ide cursor`, use [Opening from a connected Cursor Remote-SSH session](#opening-from-a-connected-cursor-remote-ssh-session).
2. Plain SSH or another Agent backend with no client channel at all: you can only [hand off manually](#handing-off-a-remote-task-without-a-client-channel). A user who has configured `--target/--app` can run that deprecated form on the local graphical client (see [remote-open.md](remote-open.md)).

Do not equate "the Agent is on a dev machine" with "there is no open capability at all", and do not, without a valid session channel, try any `cursor` launch command, pgrep script or a `cursor` on PATH.

## Opening a local workspace

Codex App can be opened directly only when you have confirmed the task root is on the local filesystem of the graphical client:

```bash
open "codex://threads/new?path=<url-encoded-taskRoot>"
```

Do not pass the `.code-workspace` path to Codex App.

Cursor can be opened directly only when you have confirmed the workspace file is on the local filesystem of the graphical client:

```bash
cursor --new-window "<workspacePath>"
```

## Handing off a remote task without a client channel

This is the way for every remote task, also when you are in a connected Cursor Remote-SSH integrated terminal: it only returns handoff information. The exception is a user who asks for a form of `betty open` (the next section, or the explicitly configured local call in [remote-open.md](remote-open.md)):

1. When the Agent is on the dev machine, use the read-only `betty locate <exact-task> --json` to read the canonical `taskRoot`; if an old CLI does not support it, you may manually pick the exact entry from `ls --json` for the handoff. When the Agent is on the local machine, do not pass off the root from the local ls as the remote path; use the confirmed remote path, or have the user obtain it after connecting. This manual handoff does not change the protocol that automatic remote open forbids an ls fallback.
2. Do not try GUI launch commands or a non-dry-run open on the local machine or the dev machine and then treat a manual operation after the failure as a replacement flow. The exceptions are limited to: (1) a read-only technical diagnosis the user explicitly asked for — locate, or a remote open `--dry-run` with a configured target/App; (2) the real `--ide cursor` open described in the next section, which the user asked for by name and whose dry-run confirmed `available` (it goes only through the current session IPC and does not touch other App state). Neither exception may start, focus, create or rewrite any other App state.
3. Do not modify client-private configuration; when the channel is unavailable or there is no channel, do not claim it has been opened, and do not mention that you tried to open it.
4. For a Cursor window that is already connected to that dev machine, give the absolute path of the `.code-workspace` file (`workspaceFile` of `ls`, in `taskRoot`), which the user opens from that window with File > Open Workspace from File. Otherwise tell the user to connect to that dev machine in the target client and then manually add the whole task root as a project or workspace; do not add only a single repository under `repos/`, and do not treat the `.code-workspace` file as a Codex/Claude project.
5. For an ordinary open request, end after outputting the handoff text below; when the user explicitly asks for a read-only diagnosis you may additionally report the diagnostic result, but make no further GUI open attempt.

For a Cursor window that is already connected to that dev machine, use this format, replacing the placeholder with the real path:

```text
This task is on the dev machine that this Cursor window is connected to. Absolute path of the workspace file:
<taskRoot>/<workspaceFile>

In this window, choose File > Open Workspace from File and open that path.
```

Otherwise use the delivery format below, replacing the placeholders with real values:

```text
This task is on the dev machine. Absolute path of the remote workspace:
<taskRoot>

First connect to <dev machine name> in <Codex/Claude/target client>, then manually add the directory above as a project or workspace.
```

## Opening from a connected Cursor Remote-SSH session

This form of `betty open` is deprecated like the others: use it only when the user asks for it.

The applicable situation must satisfy all of: the user asks for `betty open --ide cursor`, to open the task workspace in their own Cursor; the Agent runs on a remote Linux dev machine; the current terminal is the integrated terminal that the Cursor on the user's client (such as a Mac) opened after connecting to this dev machine through Remote-SSH. The difference from plain SSH is exactly whether there is a "client channel that comes with the session": the environment of a Remote-SSH integrated terminal carries the `VSCODE_IPC_HOOK_CLI` that Cursor injects (a unix socket calling back the local window), a plain SSH session does not, and the latter can only hand off manually.

```bash
betty open <exact-task> --ide cursor --dry-run --json   # first check the channel and the plan
betty open <exact-task> --ide cursor --json             # the real request once the channel is available
```

Usage rules:

- `--ide` is mutually exclusive with `--target`/`--app`/`--agent`/`--terminal`/`--mode`; currently only `cursor` is supported, any other value is `VALIDATION_ERROR` directly; available only on a Linux remote. A local graphical client still uses the local `cursor --new-window "<workspacePath>"`; a client-initiated cross-machine open still uses `--target/--app`.
- The open target can only be the **full multi-repo `.code-workspace`** resolved from the exact task; the CLI internally does lstat before realpath, so a logical `/home` alias path is resolved to the canonical real path. Do not switch to opening a single-repo directory under `repos/`, do not use substitutes such as open_resource/move_agent_to_root, and do not assemble paths or hand-fill the socket/version yourself. When the workspace file is missing, run `betty doctor <task> --repair --execute --json` as the error hint says and retry.
- The channel and instance checks are all done by the CLI: it scans the running cursor-server processes of the **same uid** in `/proc` (cmdline contains `out/server-main.js --start-server`, path in `~/.cursor-server/bin/<platform>/<commit>/`), and validates commit/version with each instance's own `product.json` (it must be a valid JSON object; `null`/an array/a broken file all count as a bad instance, go into `invalidInstalls`, and do not block other healthy instances); it requires the socket that `VSCODE_IPC_HOOK_CLI` points at to exist, to belong to the current user and, once at least one instance is running, to accept a connection (the CLI connects and closes without sending a byte; a socket file whose window is gone is `ipc-hook-unreachable`, visible already in a dry run — a hook inherited inside a tmux/screen session started from an earlier window is often like this; with no running instance the reason stays `no-running-server` and the socket is not connected to); when `TERM_PROGRAM` is empty or `vscode` (what the integrated terminal sets) it uses the terminal's `TERM_PROGRAM_VERSION` (the client App version, not the commit) to pin exactly one instance; a terminal multiplexer such as tmux replaces both variables with its own name and version, and then the version pins nothing (`channel.termProgramVersion` still reports it as is); without a pin only a single instance is usable and multiple instances report ambiguity; then it validates the instance's own `bin/remote-cli/cursor`, the bundled `node`/`out/server-cli.js`, the shim's `editor` route, and runs a read-only `--version` probe. The probe does not look only at the exit code: the identity is parsed from the probe's **raw stdout**, the first two lines must be the version and a 40-character commit and match the selected instance strictly (a third arch line may be present or not and is ignored), and the guard phrases are checked on the raw merged output — a long stderr cannot push the correct identity out of the judgment and cannot mask a wrong identity; `versionProbe.outputTail` is only a bounded diagnostic truncated to 2000 characters and takes no part in the judgment — partial upgrades/mixed components are detected. It never picks the newest version on disk, the first process, another user's process, or another window's socket.
- Always dry-run first: run the real command only when `channel.state` is `available`. In a dry run an unavailable channel is not an error, and diagnostics are read back only through `channel.reason`/`servers`/`invalidInstalls`/`versionProbe` (`invalidInstalls` lists the instance directories that are running but failed the `product.json` check and are never selected; `versionProbe` is `{ran,status,outputTail}`, and when the probe did not run it is `ran:false`/`status:null`/`outputTail:""`, while a failed probe or an identity mismatch keeps the real exit code and output tail; when a real execution fails, these fields are also in the error details). A real execution fails directly when the channel is unavailable or ambiguous; follow `error.hint` (reconnect the Remote-SSH window, rerun from the target window's own integrated terminal, and so on). The reasons include `no-ipc-hook`, `ipc-hook-not-a-socket`, `ipc-hook-wrong-owner`, `ipc-hook-unreachable` (nobody listens on the socket: run directly in the integrated terminal of the connected window, not inside a multiplexer), `no-running-server`, `multiple-running-servers`, `session-version-not-running`, `remote-cli-missing`, `remote-cli-not-executable`, `node-missing`, `server-cli-missing`, `editor-verb-unsupported`, `version-probe-failed` (the probe itself failed to execute), `cli-identity-mismatch` (the probe exited 0 but the output version/commit cannot be recognized or does not match the selected instance, which indicates mixed components); do not switch versions and do not guess another session or socket.
- The result is only `kind: ide`, `status: accepted-unverified`, `opened: false`: remote-cli accepting the request does not mean the GUI opened a window. The Cursor CLI also prints `Message {...}` and exits 0 when there is no hook, so exit 0 cannot be taken as success; the CLI has classified failures by stdout/stderr markers as `ipc-binding-lost`/`ipc-connect-failed`/`ide-rejected-open`/`ide-open-unconfirmed` (`details.diagnosis: ide-open-failed`). To the user you can only say "a new window to open the full multi-repo workspace was requested in the currently connected Cursor session; please check whether a window appeared in your local Cursor", and you **must not claim the GUI open is confirmed**; a real GUI window on a real Mac (or other client) is a manual item to verify, and the user must confirm it locally.
- This branch starts no SSH, installs/upgrades no software, modifies no client-private configuration, writes no task log, and modifies no manifest, branch or workspace content.
