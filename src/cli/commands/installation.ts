import type { Command } from 'commander';
import { CliError, validationError } from '../../errors.js';
import { DEFAULT_SKILL_AGENTS, installSkill, resolveSource, skillName, updateSkill } from '../../skill.js';
import { configureUpdates, executeUpdate, updateStatus, type UpdateOptions } from '../../update.js';
import { executeRollback } from '../../update-rollback.js';
import { cliName } from '../../distribution.js';
import { getPluginRegistry, pluginsListResult } from '../../plugins.js';
import { action } from '../action.js';
import { collect } from '../options.js';
import type { CliRuntime } from '../runtime.js';

// The help of the three update modes.
const UPDATE_MODE_TEXT = {
  check: 'Check the registry for a compatible newer version and record the result, without installing',
  apply: 'Install a newer version in an isolated generation, verify it, then switch the CLI and its bundled skills',
  recover: 'Finish an interrupted update, or reclaim dead update locks, and retry'
} as const;

// `update`, `plugins` and `skill`: the installation itself, its plugins and its bundled skill.
export function registerInstallation(program: Command, runtime: Required<CliRuntime>): void {
  const update = program.command('update').description('Check, update, or recover this npm global installation');
  update.command('status').description('Show the local installation state: versions, enable state and locks; no network or writes').action(() => action(program, runtime, 'update status', async () => updateStatus()));
  const performUpdate = async (options: UpdateOptions) => {
    const result = await executeUpdate(options);
    if (result.phase === 'failed') throw new CliError('UPDATE_FAILED', 'The update did not complete.', 1, 'Inspect update status, resolve the reported cause, then run update recover.', { result });
    return result;
  };
  for (const mode of ['check', 'apply', 'recover'] as const) {
    update.command(mode)
      .description(UPDATE_MODE_TEXT[mode])
      .option('--target <version>', 'explicit exact version, including major changes or prereleases')
      .option('--dry-run', 'read-only local plan, without network, locks, or installation')
      .action((opts: { target?: string; dryRun?: boolean }) => action(program, runtime, `update ${mode}`, () => performUpdate({ version: opts.target, dryRun: opts.dryRun, check: mode === 'check', recover: mode === 'recover' })));
  }
  update.command('rollback')
    .description('Go back to the version before the last update, which is still on this disk, and turn automatic updates off')
    .option('--dry-run', 'read-only: check that version and show the change, without locks or writes')
    .action((opts: { dryRun?: boolean }) => action(program, runtime, 'update rollback', () => executeRollback({ dryRun: opts.dryRun })));
  update.command('config').description('Enable or disable automatic updates for this installation').argument('<mode>', 'enable or disable automatic updates')
    .option('--dry-run', 'print the config change without writing')
    .action((mode: string, opts: { dryRun?: boolean }) => action(program, runtime, 'update config', async () => {
      if (mode !== 'enable' && mode !== 'disable') throw validationError('Invalid update configuration.', 'Use update config enable or update config disable.');
      return configureUpdates(mode === 'enable', { dryRun: opts.dryRun });
    }));

  const plugins = program.command('plugins').description('Inspect the plugins this installation loads');
  plugins
    .command('list')
    .description('List bundled and configured plugins with their load status')
    .action(() => action(program, runtime, 'plugins list', async () => pluginsListResult(getPluginRegistry()), { implicitTaskLog: false }));

  const skill = program.command('skill').description(`Manage the ${cliName()} bundled skill`);
  skill
    .command('install')
    .description(`Install the ${cliName()} bundled skill, or one from a source, for the coding agents`)
    .argument('[source]', 'local path, GitHub shorthand, Git URL, or zip URL')
    .option('--skill <name>', 'skill name to install', skillName())
    .option('--agent <agent>', 'target agent to install into; repeat to override defaults', collect, [])
    .option('--project', 'install into the current project instead of user-global skill directories')
    .option('--dry-run', 'print the install command without executing')
    .action((source: string | undefined, opts: { skill: string; agent?: string[]; project?: boolean; dryRun?: boolean }) => {
      return action(program, runtime, 'skill install', () =>
        installSkill({
          source: resolveSource(source, undefined, opts.skill),
          skill: opts.skill,
          agents: opts.agent && opts.agent.length > 0 ? opts.agent : [...DEFAULT_SKILL_AGENTS],
          scope: opts.project ? 'project' : 'global',
          dryRun: Boolean(opts.dryRun)
        })
      );
    });
  skill
    .command('update')
    .description('Refresh an installed skill from its package-owned source')
    .argument('[skill]', `skill name to update (default: ${cliName()})`)
    .option('--project', 'update the current project skill instead of user-global skill directories')
    .option('--dry-run', 'print the update command without executing')
    .action((skillName: string | undefined, opts: { project?: boolean; dryRun?: boolean }) => {
      return action(program, runtime, 'skill update', () =>
        updateSkill({
          skill: skillName,
          scope: opts.project ? 'project' : 'global',
          dryRun: Boolean(opts.dryRun)
        })
      );
    });
}
