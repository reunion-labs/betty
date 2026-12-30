# CLI and Skill installation, updates and recovery

Read this file when installing the CLI, installing, refreshing or troubleshooting the user's `betty` Skill, checking or troubleshooting automatic updates, or running the `update` commands.

Upgrade Node to 22+ before installing or upgrading; the CLI does not install a runtime (the Node rule is in the Principles of `../SKILL.md`).

## Installing the CLI and the bundled Skill

```bash
npm install -g --allow-scripts=@reunion-labs/betty @reunion-labs/betty@latest
betty --version
```

The package's postinstall script installs the Skill and writes the receipt that automatic updates need. npm 12 and later run it only when `--allow-scripts` names the package; npm 10 and 11 run it with or without the flag. After an install without the flag on npm 12, `betty update status` reports `supported: false` with `reason: missing-installation-receipt`: run the install command above again. `betty skill install --json` adds the Skill but not the receipt.

A global npm install installs or refreshes the `betty` Skill non-interactively from the same package: `~/.agents/skills/betty` is shared by Codex/Cursor, and Claude Code's user-level directory exposes the same content through a link or copy supported upstream. The postinstall recursively verifies every bundled file in both targets, and links and copies are both accepted; even if the delegated installer reports success, the install still fails when a file is missing or its content is stale.

- Reinstalling or upgrading with `npm install -g` over an existing global install works the same way, and the Skill links that install created earlier are recognized and re-enrolled; the same holds after a reinstall with `BETTY_SKIP_AUTO_SKILL_INSTALL=1` followed by `betty skill install --json`.
- If Skill content was edited through those enrolled links, the reinstall fails and npm keeps the previous installation; a reinstall with `BETTY_SKIP_AUTO_SKILL_INSTALL=1` does not do this check, and the edits are lost.
- After a successful reinstall, the settings of `betty update config` return to their defaults.
- To install only the CLI, set `BETTY_SKIP_AUTO_SKILL_INSTALL=1`; add the Skill later with `betty skill install --json`.
- A project-local dependency install does not modify the user-level Skill.

## Installing or refreshing the Skill explicitly

```bash
betty skill install --json
betty skill install <source> --json
betty skill install --agent codex --agent cursor --json
betty skill install --project --json
betty skill update --project --json
```

When no source is given, the CLI locates `skills/betty` inside the installed package and calls the version-pinned community `skills` CLI shipped in the package, instead of fetching a tool from the network on the fly. The default Skill is `betty`, the target clients are `codex`, `cursor` and `claude-code`, the scope is user-global, and it runs non-interactively with `--yes`. A custom source can be an explicit local path, a GitHub shorthand, a Git URL or a zip URL; pass `--agent` repeatedly to choose clients, and use `--project` to limit the scope to the project.

`betty skill update` explicitly refreshes the bundled Skill from the current installed package. Other named Skills use the exact source recorded in the lock file; when the record is missing or does not support updates, it returns `VALIDATION_ERROR`. Do not fall back to the community CLI's update-all-Skills command.

## Automatic updates

For recognizable npm global installs, every normal invocation by default asynchronously checks for a newer stable version within the same major version, and after a full install and verification it switches the CLI and the managed Skill together. The current CLI process keeps its old modules and resources; "next use" means a new CLI process or a reloaded Skill, and session caches are not forcibly replaced. A CLI-only policy is persisted; local edits, extra files and source-link conflicts are preserved and block the automatic switch. Source checkouts, npm link, npx, project dependencies and other installers only get an upgrade hint, and no separate global copy is installed.

```bash
betty update status --json
betty update check --json
betty update apply --dry-run --json
betty update apply --json
betty update recover --json
betty update rollback --dry-run --json
betty update config disable --json
```

- `status` and `--dry-run` neither touch the network nor install; an explicit check may use the network and write state but does not install.
- `--no-auto-update` / `BETTY_AUTO_UPDATE=0` disables this invocation's background update, and `BETTY_READ_ONLY=1` also turns explicit update/config into a dry run.
- A version that is deprecated on npm is passed over for the next lower newer one; with none left, `phase` is `current`. `skippedVersions` (also in `state`) lists them with the text of each: tell the user when it explains why no update comes. An explicit `--target` still installs such a version and returns its text in `targetDeprecated`. `update recover` runs from the npm package: where `bootstrapVersion` is 0.4.0 or earlier, it can install a deprecated version, so retry a failed update with `update apply` there.
- Crossing a major version, a prerelease or a downgrade is only possible through an explicit `update apply --target <exact version>`; it can run only after Node/source compatibility is checked. With a prerelease installed, `update check` and `update apply` fail without `--target`, and the background check does nothing. The steps to an older version are in [Rolling back to an older version](#rolling-back-to-an-older-version) below.
- `betty --version` reports the version this process runs; `activeVersion`/`executionRoot` of `update status` are what new processes will use from now on, while `bootstrapVersion` and the npm global manifest may still show the retained bootstrap package version and do not say which version is in use.
- On failure, look at `statePath`/`logPath`, fix the cause, then run `update recover --json`; do not escalate privileges, change the registry/PATH/shell on your own, or try to solve an install problem by editing the workspace/manifest. `recover` only finishes or retries an interrupted or failed operation and goes to an older version only when it finishes an interrupted or failed `update rollback`; an update that failed before the switch leaves the old version selected anyway. After such a rollback, tell the user that betty went back and that automatic updates are off. Where `bootstrapVersion` is 0.5.0 or later, the result has `rollback` with both versions and a `notice` to pass on. An earlier npm package says nothing of it: compare `activeVersion` with the version before the command, and look whether `configuredEnabled` is `false`.
- After a one-off `npm install -g --prefix`, update by the prefix in the verified receipt; there is no need to keep setting the npm prefix.
- When the selected version's package.json is missing or damaged, status/config/recover/rollback still go through the bootstrap package and `activeVersion` may be omitted; rebuild it with `update recover --target <exact version>`.
- The installed CLI and its background workers turn on Node's compile cache, which saves about 13 to 22 ms per invocation, in the current user's cache directory: `$XDG_CACHE_HOME/betty/node-compile-cache` (default `~/.cache/betty/node-compile-cache`) on Linux, `~/Library/Caches/betty/node-compile-cache` on macOS. It stays off instead of writing under the working directory when the directory would come from an empty or relative home directory: on Linux when no absolute `XDG_CACHE_HOME` is set, on macOS always (`XDG_CACHE_HOME` is not read there). It changes no output, exit code or workspace file and can be deleted at any time; `NODE_DISABLE_COMPILE_CACHE=1` turns it off and `NODE_COMPILE_CACHE` moves it.
- Global bundled-Skill operations share the install/update lock; when it is busy, query the state first and then retry. `phase: busy` (for a Skill command, `VALIDATION_ERROR` "Another CLI or Skill update owns this installation.") means another process holds the lock, or its owner cannot be confirmed gone, and is not success; if it persists while no update or Skill command runs on this machine, run `update recover`. A lock that this release recorded on this host and whose holder is gone, for example after Ctrl-C or a command timeout killed `update apply` or `skill install|update`, or after a restart, is taken over by the next background check, `update check|apply` or bundled Skill command; do not delete it by hand. Only `update recover` takes over a lock without an owner file, after five minutes; a lock written by an earlier release (its owner file records no host); and one held on another host that shares this installation (a network home, a container that mounts the prefix, a container with the host's network), including this container or pod before it restarted, because a restart gives it a new PID namespace. Run it once no update can still be running where the lock was taken: on another host, or anywhere that shares this installation for an earlier release's lock, confirm that none runs; a container that restarted has nothing left of its earlier run. `recover` judges that owner by its PID here, which is usually not running, and then takes the lock over at once. If `update recover` still returns `phase: busy`, that PID belongs to another process here: wait for it to end, or delete only `owner.json` in the `lock` directory next to `statePath` (and an owner file left in `lock.recovery`), then run `update recover` again after five minutes. The terminal state `locked` is read after the lock is released. `recover` also checks the holder process of the secondary recovery lock: it can take over when the process has exited, and keeps it when the process is alive or cannot be probed; an empty lock without a holder waits five minutes, and abnormal content is not forcibly deleted. A cleanup failure releases the primary lock acquired in this run and reports an error; fix the filesystem problem first and retry.

## Rolling back to an older version

When an update causes trouble, go back to the version in use before it. This needs no network:

1. Run `betty update rollback --dry-run --json` and tell the user `rollback.fromVersion`, `rollback.toVersion` and that automatic updates will be off afterwards.
2. Run `betty update rollback --json`; only `phase: rolled-back` means it is done. It waits up to 15 seconds for another update that runs. When `rollback.fromVersion` or `rollback.toVersion` is not that of the dry run, an update finished in between: tell the user. `rollback.notice` has the command that turns updates on again and, when `locked` is `true`, what to do about a lock that could not be released: pass it on, and do not run it on your own, because the next command would install the newer version again. For the same reason do not run `update apply` or `update recover` after it.
3. On an error nothing has changed, unless the message says that a rollback was interrupted after its switch: then run `update recover --json` once.
   - `BLOCKING_STATE` with `details.subcode` `lock-held`: another update still runs after that wait. Retry when `details.retryable` is `true`, else follow the hint.
   - `BLOCKING_STATE` with `details.activeVersionBefore`: another update has just selected `details.activeVersion`, which may be the version with the fix. Do not run the command again on your own. Tell the user both versions and let them see whether the new one works; the hint says what a second `rollback` goes back to.
   - `VALIDATION_ERROR`: there is no version to go back to, or the rollback was already made; `details.activeVersion` is the current one. It never goes back twice.
   - `UPDATE_FAILED`: a check failed, with the reason in the message, such as a Skill that the user edited. Keep such an edit and ask; do not discard it.
   - `unknown-command`: this version does not have the command. Use the steps below.

For any other version, or when `rollback` cannot be used:

1. The target is an exact version that the user names; when needed, `npm view @reunion-labs/betty versions --json` lists the published versions for the user to choose from.
2. After a downgrade within the same major version, the background update brings the CLI back to the newest stable release of that major on a later invocation. To stay on the older version, automatic updates must be off: tell the user so, then run `betty update config disable --json`.
3. Run `betty update apply --target <exact version> --dry-run --json`, then the same without `--dry-run`; only `phase: updated` means it is done. When the selected version does not start at all, `apply` does not run either: use `betty update recover --target <exact version> --json` instead, which, like `update config disable`, runs from the npm package.
4. Confirm with `betty update status --json` that `activeVersion` is the target. Turn automatic updates back on later with `update config enable`.

## Custom Skills and backups

Before handling an interrupted update, read `update status --json`.

- An explicit custom Skill replacement keeps a backup of the old content and revokes automatic-update enrollment only after it succeeds, and only for the affected targets. Later local edits and links pointing at an external source are still refused an overwrite and never silently replaced.
- An enrolled, unchanged custom target can be restored by installing or updating the bundled Skill; on a conflict, inspect first and then decide how to keep the edited content.
- After a bundled Skill install or update (postinstall included) finishes enrolling, it deletes only the side backups it produced in that run that contain just replaced links or copies identical to the enrolled content; all other backups (the custom directory replaced during a restore, and the `betty.betty-backup-*` left by custom replacements, failed rollbacks and earlier releases) are kept. An Agent may still load them as a second `betty` Skill, so compare them with the installed Skill and then delete them by hand.
- Equivalent bundled local paths are normalized. A missing default bundled directory does not block resolving and installing an explicit valid local source, and the existing protection of managed content still applies.

Do not blindly delete locks or backups, modify the registry/PATH, or reinstall with elevated privileges to get around a problem.
