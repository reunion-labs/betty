import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Command, Option } from 'commander';
import { describe, expect, it } from 'vitest';
import { resetDistribution } from './distribution.js';
import { createProgram } from './index.js';

// The whole command surface that `createProgram()` registers: every command in registration order, its help at a fixed
// width, and the flags, description, default and mandatory state of each of its options, against the fixture next to
// this file. Help lists commands and options in the order they are registered, so moving a registration, rewording a
// description or changing a default fails here. After an intended change, regenerate the fixture and review its diff:
//   UPDATE_COMMAND_SURFACE=1 pnpm exec vitest run src/command-surface.test.ts
const FIXTURE = fileURLToPath(new URL('./command-surface.json', import.meta.url));
const HELP_WIDTH = 80;

interface OptionSurface {
  flags: string;
  description: string;
  defaultValue: unknown;
  mandatory: boolean;
}

interface CommandSurface {
  /** The command path below the program, space separated; the program itself is ''. */
  command: string;
  /** `helpInformation()` split into lines, so a change shows as a line in the fixture diff. */
  help: string[];
  options: OptionSurface[];
}

function describeOption(option: Option): OptionSurface {
  return { flags: option.flags, description: option.description, defaultValue: option.defaultValue ?? null, mandatory: option.mandatory };
}

// Commander keeps a help configuration per command and, without a width, wraps at the width of the terminal running
// the tests, so every command gets the fixed width itself.
function walk(command: Command, parents: string[] = []): CommandSurface[] {
  const names = command.parent ? [...parents, command.name()] : [];
  command.configureHelp({ helpWidth: HELP_WIDTH });
  return [
    { command: names.join(' '), help: command.helpInformation().split('\n'), options: command.options.map(describeOption) },
    ...command.commands.flatMap((subcommand) => walk(subcommand, names))
  ];
}

// The default distribution context (the core identity, no bundled plugin), whatever ran before in this worker, and a
// program of its own, because the walk changes the help configuration of every command.
resetDistribution();
const surface = walk(createProgram());
if (process.env.UPDATE_COMMAND_SURFACE) fs.writeFileSync(FIXTURE, `${JSON.stringify(surface, null, 2)}\n`);
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as CommandSurface[];

describe('the command surface', () => {
  it('registers the same commands in the same order', () => {
    expect(surface.map((entry) => entry.command)).toEqual(fixture.map((entry) => entry.command));
  });

  it.each(fixture.map((entry) => [entry.command || '(program)', entry] as const))('keeps the help and options of %s', (_label, expected) => {
    expect(surface.find((entry) => entry.command === expected.command)).toEqual(expected);
  });
});
