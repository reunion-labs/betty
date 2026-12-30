import fs from 'node:fs/promises';
import path from 'node:path';
import { asCliError, CliError, configError, isCliError } from './errors.js';

// `hooks.d/` beside the user's `hooks.json`: one Hook file per integration (a bot, an assistant, any tool that builds
// on the CLI), so that installing or removing one never touches the file of another. `readHookConfig` reads each file,
// with the directory as its base; this module only finds them and says where a Hook comes from.

/** The rule for a Hook ID, which is also the rule for the name of an integration. */
export const HOOK_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const INTEGRATIONS_DIRECTORY = 'hooks.d';

/** A `.json` file in `hooks.d/` that is not read because of its name, so that an integration that has no effect can be found. */
export interface SkippedHookFile { path: string; reason: 'invalid-name' }

export interface IntegrationHookFiles {
  directory: string;
  /** The names of the files to read, in the order in which their Hooks run. */
  files: string[];
  skipped: SkippedHookFile[];
}

export async function listIntegrationHookFiles(configDir: string): Promise<IntegrationHookFiles> {
  const directory = path.join(configDir, INTEGRATIONS_DIRECTORY);
  const names: string[] = [], skipped: SkippedHookFile[] = [];
  let stat;
  try { stat = await fs.lstat(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { directory, files: [], skipped }; throw error; }
  if (!stat.isDirectory()) throw configError('Hook base must be a real directory.', `${directory} holds one Hook file per integration. Replace it with a directory, or remove it.`, { base: directory });
  const entries = new Map((await fs.readdir(directory, { withFileTypes: true })).map((entry) => [entry.name, entry]));
  // Sorted by code unit, so that the order is the same in every locale.
  for (const file of [...entries.keys()].sort()) {
    // Everything else is the integration's own business: its directory, a backup, a file that is still being written.
    if (!/\.json$/i.test(file)) continue;
    const name = file.slice(0, -'.json'.length), configPath = path.join(directory, file);
    if (!file.endsWith('.json') || !HOOK_ID.test(name)) { skipped.push({ path: configPath, reason: 'invalid-name' }); continue; }
    // Refused like a `hooks.json` of this kind and not passed over: one of its Hooks may be there to protect something.
    if (!entries.get(file)!.isFile()) {
      throw configError(`${configPath}: The Hook file of an integration must be a regular file.`,
        `Replace it with a regular file (not a symbolic link, a directory or a named pipe), or remove it if the integration "${name}" is not used any more.`, { configPath });
    }
    names.push(name);
  }
  // By name and not by file name, in which `a-b.json` comes before `a.json`.
  names.sort();
  return { directory, files: names.map((name) => `${name}.json`), skipped };
}

/**
 * The `configPath` of a Hook from `hooks.d/`, for the short forms that name a Hook by its ID: two integrations can use the
 * same one. Nothing for the Hooks of `hooks.json` and of a repository, which `scope` and `repo` tell apart.
 */
export function integrationSource(hook: { scope: 'global' | 'repo'; configPath: string }): { configPath?: string } {
  return hook.scope === 'global' && path.basename(path.dirname(hook.configPath)) === INTEGRATIONS_DIRECTORY ? { configPath: hook.configPath } : {};
}

/** Runs one step of reading or planning the file of an integration, and names that file in whatever goes wrong. */
export async function forIntegration<T>(configPath: string, step: () => Promise<T>): Promise<T> {
  try { return await step(); }
  catch (error) {
    const { code, message, exitCode, hint, details } = isCliError(error) ? error : configError(asCliError(error).message, undefined, { configPath });
    throw new CliError(code, `${configPath}: ${message}`, exitCode,
      hint ?? `Fix the Hook file of the integration "${path.basename(configPath, '.json')}", or remove it if that integration is not used any more.`, details);
  }
}
