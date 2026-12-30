# Example integration

`demo-bot.mjs` is a small tool that builds on the CLI, in the way that
[Integrating with Betty](../../docs/integrating.md) describes. It installs its
own Hook file, creates a task, waits for the Hooks of the repository, reads the
state of the task, ends it, finds it again in the archive, and removes its Hook
file. It uses only the Node.js standard library, takes everything it knows from
the `--json` output, reads no YAML and searches no directory.

```bash
node examples/integration/demo-bot.mjs <task name> <registered repo>
```

`betty` has to be on `PATH`, and the repository has to be registered
(`betty repo ls --json`). **The example ends the task that it creates.** When a
task with this name exists already, the example stops with an error and does not
end that task or change the work in it; choose another name.

To try it without touching your own tasks and Hooks, point `BETTY_ROOT` and
`BETTY_CONFIG_HOME` at empty directories first, and run
`betty init --repo-dir <directory>`. Give it a directory that contains a Git
repository, such as the parent directory of a clone, and not the repository itself.

`close-session.mjs` is the Hook: before a task is removed, it marks the session
that the example keeps in `context/demo-bot/` of the task as closed.

`src/integration-example.test.ts` runs the example from start to end, so a change
of the CLI that breaks it fails the tests.
