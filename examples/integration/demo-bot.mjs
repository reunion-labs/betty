// A small integration, from the installation of its Hook to the search for the task after its end. Everything it knows
// comes from the JSON output of the CLI. Usage: node demo-bot.mjs <task name> <registered repo>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const NAME = 'demo-bot';
const [taskName, repo] = process.argv.slice(2);

// Runs a command. Success is `data` on stdout, failure is `error` on stderr with an exit code other than 0.
function betty(...args) {
  const { error, status, stdout, stderr } = spawnSync('betty', [...args, '--json'], { encoding: 'utf8' });
  if (error) throw error;
  if (status === 0) return JSON.parse(stdout).data;
  const { code, message, hint } = JSON.parse(stderr).error;
  throw new Error(`betty ${args[0]}: ${code}: ${message} ${hint ?? ''}`);
}

// The integration owns hooks.d/demo-bot.json and hooks.d/demo-bot/, and touches nothing else there.
const { integrationsDir } = betty('hooks', 'inspect');
const hookFile = path.join(integrationsDir, `${NAME}.json`), hookDir = path.join(integrationsDir, NAME);

function install() {
  fs.mkdirSync(hookDir, { recursive: true });
  fs.copyFileSync(new URL('./close-session.mjs', import.meta.url), path.join(hookDir, 'close-session.mjs'));
  const hook = { id: 'close-session', enabled: true, events: ['workspace.destroy.before'], script: `${NAME}/close-session.mjs`, interpreter: 'node', on_failure: 'warn' };
  // The file comes last and in one step: from then on every task runs the Hook.
  fs.writeFileSync(`${hookFile}.tmp`, JSON.stringify({ schema_version: 1, hooks: [hook] }));
  fs.renameSync(`${hookFile}.tmp`, hookFile);
}
function uninstall() {
  fs.rmSync(hookFile, { force: true });
  fs.rmSync(hookDir, { recursive: true, force: true });
}

// A real integration installs its Hook once, and removes it when it is uninstalled itself.
install();
try {
  // Create a task. When there is one with this name, `start` goes on with it and repairs its checkouts. It may be the work
  // of somebody else, which the end below would move to the archive. So ask with a dry run, which changes nothing, and
  // look again at the result, because the task can have been created in between.
  const start = (...options) => {
    const result = betty('start', taskName, '--repo', repo, ...options);
    if (result.resumed) throw new Error(`The task "${taskName}" exists already, in ${result.taskRoot}, so this example does not end it. Choose another name.`);
    return result;
  };
  start('--dry-run');
  const { taskRoot, task } = start();

  // The integration keeps what it has to remember about the task in context/demo-bot/ of the task.
  const ledger = path.join(taskRoot, 'context', NAME, 'session.json');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(ledger, JSON.stringify({ taskId: task.id, state: 'open' }));

  // Wait for the Hooks of the repository, such as an installation of its dependencies.
  const { runs } = betty('hooks', 'wait', '--task', task.id);
  const hooks = runs.map((run) => `${run.hookId}: ${run.status}`);

  // Read the state of the task.
  const { repos } = betty('status', task.id);
  const { branch, dirty, delivery } = repos[repo];

  // End it. The preview says what stands in the way, and what is the only copy of work and has to go to the archive.
  const preview = betty('end', task.id, '--dry-run');
  if (preview.hasBlock !== false) throw new Error(`The task cannot end yet: ${JSON.stringify(preview.plan)}`);
  const keep = [preview.requiresArchiveUntracked && '--archive-untracked', preview.requiresArchiveUnpushed && '--archive-unpushed'];
  betty('end', task.id, '--execute', ...keep.filter(Boolean));

  // Find it again. The old path of a file leads to the place where the file is now.
  const { endedAt, file } = betty('archive', 'show', ledger);
  const session = JSON.parse(fs.readFileSync(file.archivedPath, 'utf8'));
  console.log(JSON.stringify({ taskId: task.id, branch, changedFiles: dirty.length, unpushed: delivery.unpushed, hooks, endedAt, session }));
} finally {
  uninstall();
}
