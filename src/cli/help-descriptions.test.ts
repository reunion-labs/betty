import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { resetDistribution } from '../distribution.js';
import { HOOK_EVENTS } from '../hooks-config.js';
import { createProgram } from '../index.js';

// An agent that is unsure falls back to `--help`, so every command and option needs a description line. This walks
// the whole program and fails on one that has none, so the gap cannot reopen. Commander's own help command and help
// flag are not registered as commands or options, so there is nothing to exempt.
function undescribed(command: Command, parents: string[] = []): string[] {
  const names = command.parent ? [...parents, command.name()] : [];
  const path = names.join(' ') || '(program)';
  return [
    ...(command.parent && !command.description() ? [`command: ${path}`] : []),
    ...command.options.filter((option) => !option.description).map((option) => `option: ${path} ${option.flags}`),
    ...command.commands.flatMap((subcommand) => undescribed(subcommand, names))
  ];
}

describe('help descriptions', () => {
  it('describes every command and every option', () => {
    resetDistribution();
    expect(undescribed(createProgram())).toEqual([]);
  });

  it('names the allowed values of the enumerated options without moving validation into Commander', () => {
    resetDistribution();
    const hooks = createProgram().commands.find((command) => command.name() === 'hooks');
    const plan = hooks?.commands.find((command) => command.name() === 'plan');
    const event = plan?.options.find((option) => option.long === '--event');
    for (const name of HOOK_EVENTS) expect(event?.description).toContain(name);
    expect(event?.argChoices).toBeUndefined();
  });

  it('says that end only previews without --execute', () => {
    resetDistribution();
    const end = createProgram().commands.find((command) => command.name() === 'end');
    expect(end?.description()).toContain('without --execute it only previews');
  });
});
