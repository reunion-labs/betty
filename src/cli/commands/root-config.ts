import type { Command } from 'commander';
import { validationError } from '../../errors.js';
import { initRoot } from '../../init.js';
import { parseCheckoutWorkers, parseRepoBackend, setCheckoutWorkers, setRepoBackend, showConfig } from '../../config.js';
import { clearPersonalPrompt, readPersonalPrompt, writePersonalPrompt } from '../../personal-prompt.js';
import { syncPersonalPrompt } from '../../prompt-sync.js';
import { cliName } from '../../distribution.js';
import { action } from '../action.js';
import { collect, readMarkdownFile } from '../options.js';
import { rootFrom } from '../root.js';
import type { CliRuntime } from '../runtime.js';

// `init`, `config` and `prompt`: the agent root, its config and the personal prompt of its tasks.
export function registerRootConfig(program: Command, runtime: Required<CliRuntime>): void {
  program
    .command('init')
    .description('Initialize the agent workspace root')
    .option('--repo-dir <dir>', 'scan and register immediate child Git repos during init')
    .option('--repo <name>', 'repo name to select from --repo-dir scan', collect, [])
    .option('--replace', 'with --repo-dir, overwrite a registered repo entirely with what the scan detects instead of keeping its settings')
    .option('--repo-backend <backend>', 'default repo backend: worktree, or dangerously-cursor-source (deprecated)')
    .action((opts: { repoDir?: string; repo?: string[]; repoBackend?: string; replace?: boolean }) => {
      return action(program, runtime, 'init', () =>
        initRoot(rootFrom(program), {
          repoDir: opts.repoDir,
          repoNames: opts.repo,
          replace: opts.replace,
          repoBackend: opts.repoBackend ? parseRepoBackend(opts.repoBackend) : undefined
        })
      );
    });

  const config = program.command('config').description(`Manage ${cliName()} root config`);
  config.command('show').description('Show the root config, read-only').action(() => {
    return action(program, runtime, 'config show', () => showConfig(rootFrom(program)));
  });
  config
    .command('set')
    .description('Set a root config value: repo-backend <backend>, or checkout-workers <1-64|auto>')
    .argument('<key>')
    .argument('<value>')
    .action((key: string, value: string) => {
      return action(program, runtime, 'config set', () => {
        if (key === 'repo-backend') {
          return setRepoBackend(rootFrom(program), parseRepoBackend(value));
        }
        if (key === 'checkout-workers') {
          return setCheckoutWorkers(rootFrom(program), parseCheckoutWorkers(value));
        }
        throw validationError('Unsupported config key.', 'Use repo-backend or checkout-workers.', { key });
      });
    });

  const prompt = program.command('prompt').description('Manage the workspace personal prompt added to task AGENTS.md files');
  prompt.command('show').description('Show the stored personal prompt').action(() => {
    return action(program, runtime, 'prompt show', () => readPersonalPrompt(rootFrom(program)));
  });
  prompt
    .command('set')
    .description('Set the personal prompt from --text, --file, or --stdin')
    .option('--text <text>', 'prompt text (shell-quoted; supports embedded newlines)')
    .option('--file <path>', 'read the prompt from a UTF-8 Markdown file')
    .option('--stdin', 'read the prompt from stdin')
    .action((opts: { text?: string; file?: string; stdin?: boolean }) => {
      return action(program, runtime, 'prompt set', async () => {
        const sources = [opts.text !== undefined, opts.file !== undefined, Boolean(opts.stdin)].filter(Boolean).length;
        if (sources !== 1) {
          throw validationError('prompt set requires exactly one source.', 'Pass exactly one of --text <text>, --file <path>, or --stdin.', {
            sources
          });
        }
        let content: string;
        if (opts.file !== undefined) {
          content = await readMarkdownFile(opts.file, { label: 'Personal prompt', flag: '--file', instead: '--text/--stdin' });
        } else if (opts.stdin) {
          content = await new Promise<string>((resolve, reject) => {
            let data = '';
            runtime.stdin.setEncoding('utf8');
            runtime.stdin.on('data', (chunk) => {
              data += chunk;
            });
            runtime.stdin.on('end', () => resolve(data));
            runtime.stdin.on('error', reject);
          });
        } else {
          content = opts.text as string;
        }
        if (!content.trim()) {
          throw validationError('Personal prompt content is empty.', 'Pass non-empty Markdown content, or use prompt clear to remove an existing prompt.');
        }
        return writePersonalPrompt(rootFrom(program), content);
      });
    });
  prompt
    .command('sync')
    .description('Give existing tasks the current personal prompt; without --execute it only previews')
    .argument('[tasks...]', 'tasks to update (default: a preview of every active task)')
    .option('--all', 'every active task of the agent root, child tasks included')
    .option('--execute', 'update the snapshot in the manifest and AGENTS.md of the named tasks, or of every task with --all')
    .action((tasks: string[], opts: { all?: boolean; execute?: boolean }) => {
      // implicitTaskLog: false: the result is about many tasks, and none of them gets a log in its context/runs.
      return action(program, runtime, 'prompt sync', () => syncPersonalPrompt(rootFrom(program), tasks, opts), { implicitTaskLog: false });
    });
  prompt.command('clear').description('Remove the workspace personal prompt file').action(() => {
    return action(program, runtime, 'prompt clear', () => clearPersonalPrompt(rootFrom(program)));
  });
}
