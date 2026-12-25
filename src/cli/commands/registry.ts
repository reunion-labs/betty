import type { Command } from 'commander';
import { describeThrown } from '../../errors.js';
import { addRepo, listRepos, scanRepos, showRepo } from '../../registry.js';
import { pullRegisteredRepos } from '../../repo-pull.js';
import { addBusinessRepo, checkoutFromCli, checkoutTypes, listBusinesses, showBusiness } from '../../business.js';
import { pluginCheckoutProviders } from '../../checkout-providers.js';
import { CORE_FLAGS } from '../../reserved-names.js';
import { failLoadedPlugin } from '../../plugins.js';
import { action } from '../action.js';
import { collect } from '../options.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// `repo` and `business`: the repo and business registries. `business add` also takes the CLI options of the plugin
// checkout providers; when a plugin's options cannot be registered, the plugin is marked failed and the result is
// 'rebuild': createProgram then builds the whole program again, without that plugin.
export function registerRegistry(program: Command, runtime: Required<CliRuntime>): 'rebuild' | undefined {
  const repo = program.command('repo').description('Manage repo registry');
  repo
    .command('scan')
    .description('Scan a directory for Git repos; with --write, register them')
    .argument('<dir>')
    .option('--write', 'write scanned repos into registry (a registered repo keeps its settings; see --replace)')
    .option('--replace', 'with --write, overwrite a registered repo entirely with what the scan detects')
    .action((dir: string, opts: { write?: boolean; replace?: boolean }) => {
      return action(program, runtime, 'repo scan', () => scanRepos(rootFrom(program), dir, Boolean(opts.write), { replace: opts.replace }));
    });
  // Read-only: no task is involved, so neither writes a run record.
  repo.command('ls').description('List the registered repos with their source, flags, mirror and pool').action(() => {
    return action(program, runtime, 'repo ls', () => listRepos(rootFrom(program)), { implicitTaskLog: false });
  });
  repo.command('show').description('Show one registered repo, its mirror path and its pool configuration').argument('<name>').action((name: string) => {
    return action(program, runtime, 'repo show', () => showRepo(rootFrom(program), name), { implicitTaskLog: false });
  });
  repo
    .command('pull')
    .description('Batch pull every registered local worktree and refresh each mirror cache')
    .argument('[names...]', 'repo names to refresh (default: all registered repos)')
    .action((names: string[]) => {
      return action(program, runtime, 'repo pull', () => pullRegisteredRepos(rootFrom(program), names));
    });
  repo
    .command('add')
    .description('Register a repo by name from a Git URL or a local worktree, replacing an entry of that name')
    .argument('<name>')
    .option('--local-path <path>', 'local Git worktree path')
    .option('--git-url <url>', 'authoritative Git remote URL')
    .option('--base-ref <ref>', 'default base ref for this repo')
    .option('--source-preference <preference>', 'local-first or git-url-first')
    .option('--read-only', 'mark repo read-only: the AGENTS.md of a task with it tells agents not to edit, commit or push in it')
    .option('--no-hooks', "never run this repo's lifecycle Hooks (writes hooks: false)")
    .option('--if-absent', 'register the name only when it is not registered yet: the same registration again changes nothing, another git_url is an error')
    .action(
      (
        name: string,
        opts: {
          localPath?: string;
          gitUrl?: string;
          baseRef?: string;
          sourcePreference?: 'local-first' | 'git-url-first';
          readOnly?: boolean;
          hooks: boolean;
          ifAbsent?: boolean;
        }
      ) => {
        return action(program, runtime, 'repo add', () =>
          addRepo(rootFrom(program), name, {
            localPath: opts.localPath,
            gitUrl: opts.gitUrl,
            baseRef: opts.baseRef,
            sourcePreference: opts.sourcePreference,
            readOnly: Boolean(opts.readOnly),
            hooks: opts.hooks,
            ifAbsent: Boolean(opts.ifAbsent)
          })
        );
      }
    );

  const business = program.command('business').description('Manage business registry');
  const businessAdd = business
    .command('add')
    .description('Register a repo under a business with a checkout type (an upsert for that pair)')
    .argument('<business>')
    .requiredOption(CORE_FLAGS.repo, 'repo name from repo registry')
    .requiredOption(CORE_FLAGS.checkout, checkoutTypes().join(' or '));
  const unregistered: string[] = [];
  for (const { plugin, provider } of pluginCheckoutProviders()) {
    try {
      for (const option of provider.cli.options) businessAdd.option(option.flags, option.description, collect, []);
    } catch (error) {
      failLoadedPlugin(plugin, `could not register its CLI options: ${describeThrown(error)}`);
      unregistered.push(plugin);
    }
  }
  // Commander keeps what registered before the throw: build the program again without the plugin.
  if (unregistered.length > 0) return 'rebuild';
  businessAdd.action((businessName: string, opts: Record<string, unknown> & { repo: string; checkout: string }) => {
    return action(program, runtime, 'business add', () =>
      addBusinessRepo(rootFrom(program), businessName, opts.repo, checkoutFromCli(opts))
    );
  });
  business.command('ls').description('List the registered businesses').action(() => {
    return action(program, runtime, 'business ls', () => listBusinesses(rootFrom(program)));
  });
  business.command('show').description('Show the repos and checkout types of one business').argument('<business>').action((businessName: string) => {
    return action(program, runtime, 'business show', () => showBusiness(rootFrom(program), businessName));
  });
}
