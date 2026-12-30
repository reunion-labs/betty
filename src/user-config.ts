import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { currentIdentity } from './distribution.js';
import { configError } from './errors.js';
import { fileSchemaDetails, fileSchemaHint } from './file-schema.js';
import { noteUnknownKeys } from './file-warnings.js';
import { schemaIssues } from './fsutil.js';
import { guardKeys } from './guarded-keys.js';
import { readEnvVar } from './identity.js';
import { remoteAppForms, remoteAppSchema, remoteIdSchema, remoteTargetSchema } from './remote-config.js';
import { checkFileContent } from './schema-check.js';

// The launch configuration is a user-global file, deliberately separate from the
// agent root config (`.<name>/config.yaml`, schema v2) and from any task
// workspace. It follows the per-OS user configuration directory convention and is
// never overridden per root, per workspace, or per task.
export const LAUNCH_CONFIG_FILE = 'launch.yaml';

export interface UserConfigEnv {
  platform: NodeJS.Platform;
  homedir: string;
  env: NodeJS.ProcessEnv;
}

export function defaultUserConfigEnv(): UserConfigEnv {
  return { platform: process.platform, homedir: os.homedir(), env: process.env };
}

export function resolveUserConfigEnv(input?: Partial<UserConfigEnv>): UserConfigEnv {
  const base = defaultUserConfigEnv();
  return {
    platform: input?.platform ?? base.platform,
    homedir: input?.homedir ?? base.homedir,
    env: input?.env ?? base.env
  };
}

// The base directory for the product's user configuration. `<PREFIX>_CONFIG_HOME`
// is an explicit override (primarily for tests and power users). Otherwise the
// three-platform convention is used: Windows %APPDATA%, macOS Application Support,
// and the XDG config home on everything else.
export function userConfigDir(input?: Partial<UserConfigEnv>): string {
  const { platform, homedir, env } = resolveUserConfigEnv(input);
  const explicit = readEnvVar(currentIdentity(), 'CONFIG_HOME', env)?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    const base = appData ? path.resolve(appData) : path.join(homedir, 'AppData', 'Roaming');
    return productDir(base);
  }
  if (platform === 'darwin') {
    return productDir(path.join(homedir, 'Library', 'Application Support'));
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? path.resolve(xdg) : path.join(homedir, '.config');
  return productDir(base);
}

// `<config>/<name>`, else the first legacy `<config>/<legacy>` that exists.
function productDir(base: string): string {
  const { name, legacyNames } = currentIdentity();
  const slug = [name, ...legacyNames].find((candidate) => fsSync.existsSync(path.join(base, candidate))) ?? name;
  return path.join(base, slug);
}

export function launchConfigPath(input?: Partial<UserConfigEnv>): string {
  return path.join(userConfigDir(input), LAUNCH_CONFIG_FILE);
}

// Custom terminals and agents accept only managed executables plus argument
// vectors with explicit placeholders. Raw shell strings are intentionally not a
// field on any schema, so no injectable `sh -c` command can be configured.
const customTerminalSchema = z
  .object({
    executable: z.string().min(1),
    window_args: z.array(z.string()),
    tab_args: z.array(z.string()).optional(),
    // When true, the working directory is provided to the spawned terminal via
    // the child process cwd rather than a `{{cwd}}` placeholder in the argv.
    cwd_via_spawn: z.boolean().optional()
  })
  .strict();

const customAgentSchema = z
  .object({
    executable: z.string().min(1),
    args: z.array(z.string()).optional(),
    aliases: z.array(z.string().min(1)).optional()
  })
  .strict();

const launchConfigV1Schema = z
  .object({
    schema_version: z.literal(1),
    terminal: z
      .object({
        default: z.string().min(1).optional(),
        mode: z.enum(['tab', 'window']).optional()
      })
      .strict()
      .optional(),
    custom_terminals: z.record(z.string(), customTerminalSchema).optional(),
    custom_agents: z.record(z.string(), customAgentSchema).optional()
  })
  .strict();

// The highest version, of the two that are read, and the keys that only it has.
const LAUNCH_SCHEMA_VERSION = 2;
const LAUNCH_V2_KEYS = ['remote_targets', 'remote_apps'];
const launchConfigV2Schema = launchConfigV1Schema.extend({
  schema_version: z.literal(LAUNCH_SCHEMA_VERSION),
  remote_targets: z.record(remoteIdSchema, remoteTargetSchema).optional(),
  remote_apps: z.record(remoteIdSchema, remoteAppSchema).optional()
}).strict();
const launchConfigSchema = guardKeys(z.discriminatedUnion('schema_version', [launchConfigV1Schema, launchConfigV2Schema]), [{ path: ['custom_agents', '*'], key: 'args' }]);
const launchConfigForms = () => [launchConfigV1Schema, ...remoteAppForms.map((app) => launchConfigV2Schema.extend({ remote_apps: z.record(remoteIdSchema, app).optional() }).strict())];

export type LaunchConfig = z.infer<typeof launchConfigSchema>;
export type CustomTerminalConfig = z.infer<typeof customTerminalSchema>;
export type CustomAgentConfig = z.infer<typeof customAgentSchema>;

export function defaultLaunchConfig(): LaunchConfig {
  return { schema_version: 1 };
}

function validateLaunchConfig(value: unknown, filePath: string): LaunchConfig {
  const result = checkFileContent(launchConfigSchema, value, launchConfigForms);
  if (!result.success) {
    const details = fileSchemaDetails(value, result.issues, LAUNCH_SCHEMA_VERSION);
    // Only the schema of version 1 can call these keys unknown: they are neither misspelled nor from a newer version.
    const hint = details.unknownKeys?.every((key) => LAUNCH_V2_KEYS.includes(key))
      ? `Only schema_version ${LAUNCH_SCHEMA_VERSION} has ${details.unknownKeys.join(' and ')}. Change schema_version from 1 to ${LAUNCH_SCHEMA_VERSION} in ${filePath}; the other fields keep their meaning.`
      : fileSchemaHint(details, filePath, 'Fix the launch.yaml fields or remove the file to use defaults.', result);
    throw configError('Launch config schema validation failed.', hint, { filePath, issues: schemaIssues(result.issues), ...details });
  }
  noteUnknownKeys(filePath, result.unknown);
  return result.data;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string';
}

// Extract a filesystem error code, or null for a non-errno throw. fs.readFile
// always rejects with an ErrnoException in practice, so the null branch is a
// defensive guard rather than a reachable path.
function errnoCode(error: unknown): string | null {
  /* c8 ignore next - the non-errno branch guards a throw fs.readFile does not produce. */
  return isErrnoException(error) ? (error.code ?? null) : null;
}

export async function readLaunchConfig(input?: Partial<UserConfigEnv>): Promise<{ configPath: string; config: LaunchConfig }> {
  const filePath = launchConfigPath(input);
  let contents: string;
  try {
    contents = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    // Only a genuinely absent file falls back to defaults. A file that exists but
    // is unreadable (EACCES, EISDIR, etc.) must surface loudly with its path so a
    // permission problem is not silently swallowed as "no config".
    if (errnoCode(error) === 'ENOENT') {
      return { configPath: filePath, config: defaultLaunchConfig() };
    }
    /* c8 ignore next - fs.readFile rejects with an Error; the String() fallback guards a non-Error throw no fs path produces. */
    const message = error instanceof Error ? error.message : String(error);
    throw configError('Launch config file could not be read.', 'Fix the file permissions or remove launch.yaml to use defaults.', {
      filePath,
      reason: message,
      code: errnoCode(error)
    });
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(contents);
  } catch (error) {
    /* c8 ignore next - YAML.parse throws Error instances; the String() fallback guards a non-Error throw the parser does not produce. */
    const message = error instanceof Error ? error.message : String(error);
    throw configError('Launch config YAML is invalid.', 'Fix the launch.yaml syntax or remove the file to use defaults.', {
      filePath,
      reason: message
    });
  }
  // An empty file parses to null/undefined; treat that as defaults.
  return { configPath: filePath, config: validateLaunchConfig(parsed ?? defaultLaunchConfig(), filePath) };
}
