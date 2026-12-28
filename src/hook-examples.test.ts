import fs from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readHookConfig } from './hooks-config.js';
import { run, runBounded } from './shell.js';
import { externalTimeout } from './testing/external-timeout.js';
import { makeTempDir } from './testing/index.js';

const examples = path.join(process.cwd(), 'skills/betty/references/hook-examples');
let base: string;
beforeEach(async () => { base = await makeTempDir('betty-hook-examples-'); });
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

async function place(files: Record<string, string>) {
  for (const [target, source] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(base, target)), { recursive: true });
    await fs.copyFile(path.join(examples, source), path.join(base, target));
  }
}

it.each([
  ['repo', 'repo-hooks.json', { '.betty/hooks.json': 'repo-hooks.json', '.betty/install-deps.sh': 'scripts/install-pnpm.sh' }],
  ['global', 'workspace-events.json', { 'hooks.json': 'workspace-events.json', 'scripts/record-event.mjs': 'scripts/record-event.mjs' }],
  ['global', 'session-recycle.json', { 'hooks.json': 'session-recycle.json', 'scripts/session-recycle-adapter.mjs': 'scripts/session-recycle-adapter.mjs' }],
  ['repo', 'agent/hooks.example.json', { '.betty/hooks.json': 'agent/hooks.example.json', 'prompts/closeout.md': 'agent/closeout.md' }]
] as const)('ships the inert %s example %s in the documented layout', async (scope, config, files) => {
  await place(files);
  const loaded = await readHookConfig(base, scope);
  expect(loaded!.hooks.length).toBeGreaterThan(0);
  expect(loaded!.hooks.every((hook) => !hook.enabled)).toBe(true);
  const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), 'docs/json-schemas/hook-config.schema.json'), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  expect(validate(JSON.parse(await fs.readFile(path.join(examples, config), 'utf8'))), JSON.stringify(validate.errors)).toBe(true);
});

it('ships install scripts and the Node selection block as valid POSIX sh', async () => {
  const scripts = (await fs.readdir(path.join(examples, 'scripts'))).filter((name) => name.endsWith('.sh'));
  expect(scripts).toEqual(expect.arrayContaining(['select-node-major.sh', 'check-registry.sh']));
  for (const name of scripts) {
    const checked = run('/bin/sh', ['-n', path.join(examples, 'scripts', name)], { allowFailure: true });
    expect(checked.status, `${name}: ${checked.stderr}`).toBe(0);
  }
});

// Pastes a block below `set -eu` of an install script, as its first line says.
async function pasted(block: string, script: string): Promise<string> {
  const read = (name: string) => fs.readFile(path.join(examples, 'scripts', name), 'utf8');
  const file = path.join(base, 'install-deps.sh');
  await fs.writeFile(file, (await read(script)).replace('set -eu\n', `set -eu\n${await read(block)}`));
  return file;
}

it('dates every install script the same, and skips browser downloads in those that run npm packages', async () => {
  const revisions = new Set<string>();
  for (const name of ['install-pnpm.sh', 'install-npm.sh', 'install-rush.sh', 'install-bootstrap.sh', 'install-go.sh']) {
    const script = await fs.readFile(path.join(examples, 'scripts', name), 'utf8');
    revisions.add(/^# Recipe revision (\d{4}-\d{2}-\d{2}) of the betty Skill/m.exec(script)![1]!);
    const switches = run('/bin/sh', ['-c', `${script.replace(/^(pnpm|npm|node|go) .*$/gm, '')}\nenv`], { env: { PATH: '/usr/bin:/bin' } }).stdout;
    for (const variable of ['PUPPETEER_SKIP_DOWNLOAD', 'PUPPETEER_SKIP_CHROMIUM_DOWNLOAD', 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD']) {
      expect(switches.includes(`${variable}=1\n`), `${name} ${variable}`).toBe(name !== 'install-go.sh');
    }
  }
  expect(revisions.size).toBe(1);
});

it('checks the registry with npm before the install, and stops when it does not answer', async () => {
  const file = await pasted('check-registry.sh', 'install-npm.sh');
  // Accepts connections and never answers, like a proxy that drops requests.
  const silent = createServer();
  await new Promise<void>((resolve) => { silent.listen(0, '127.0.0.1', resolve); });
  const install = (registry: string, bin = '') => runBounded('/bin/sh', [file], {
    cwd: base, allowFailure: true, timeoutMs: externalTimeout(25_000),
    env: { PATH: `${bin}${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: base, npm_config_registry: registry, npm_config_update_notifier: 'false' }
  });
  try {
    for (const registry of [`http://127.0.0.1:${(silent.address() as AddressInfo).port}/`, 'http://127.0.0.1:9/']) {
      const stopped = await install(registry);
      expect(stopped).toMatchObject({ status: 1, stdout: '' });
      expect(stopped.stderr).toContain('The npm registry did not answer; check the network, the proxy and .npmrc, then retry this Hook.');
    }
  } finally {
    silent.close();
  }
  // One that answers: the install goes on. A stub shows what npm is asked, also with a registry set in the block.
  await writeExecutable(path.join(base, 'bin', 'npm'), 'echo "npm $*" >> "$HOME/calls"');
  expect((await install('http://127.0.0.1:9/', `${path.join(base, 'bin')}:`)).status).toBe(0);
  await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/^PROBE_REGISTRY=$/m, 'PROBE_REGISTRY=https://registry.example.test/'));
  expect((await install('http://127.0.0.1:9/', `${path.join(base, 'bin')}:`)).status).toBe(0);
  const question = 'npm view npm version --fetch-retries=0 --fetch-timeout=5000';
  expect((await fs.readFile(path.join(base, 'calls'), 'utf8')).trimEnd().split('\n')).toEqual([question, 'npm ci', `${question} --registry https://registry.example.test/`, 'npm ci']);
}, externalTimeout(60_000));

// What npm does while a firewall drops its packets is left to the system, for minutes. A stub that does not end stands for it.
it('stops an npm that does not end after its own limit, and goes on at once after one that does', async () => {
  const file = await pasted('check-registry.sh', 'install-npm.sh');
  const shipped = await fs.readFile(file, 'utf8');
  expect(shipped).toMatch(/^PROBE_SECONDS=10$/m);
  const bin = path.join(base, 'bin');
  const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: base };
  const install = async (limit: number, script = shipped) => {
    await fs.writeFile(file, script.replace(/^PROBE_SECONDS=10$/m, `PROBE_SECONDS=${limit}`));
    const start = Date.now();
    return { ...await runBounded('/bin/sh', [file], { cwd: base, allowFailure: true, timeoutMs: externalTimeout(50_000), env }), ms: Date.now() - start };
  };

  await writeExecutable(path.join(bin, 'npm'), 'echo "$$" > "$HOME/pid"\necho "output of npm" >&2\nexec sleep 40');
  const stopped = await install(1);
  expect(stopped).toMatchObject({
    status: 1, stdout: '',
    stderr: 'output of npm\nnpm did not finish within 1 seconds.\nThe npm registry did not answer; check the network, the proxy and .npmrc, then retry this Hook.\n'
  });
  expect(stopped.ms).toBeGreaterThanOrEqual(1000);
  expect(stopped.ms).toBeLessThan(externalTimeout(20_000));
  const pid = Number(await fs.readFile(path.join(base, 'pid'), 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

  // The limit is no delay, and the install keeps its output and its exit code.
  await writeExecutable(path.join(bin, 'npm'), '[ "$1" = view ] && exit 0\necho installing\nexit 7');
  const installed = await install(40);
  expect(installed).toMatchObject({ status: 7, stdout: 'installing\n', stderr: '' });
  expect(installed.ms).toBeLessThan(externalTimeout(20_000));
  // Without npm there is nothing to ask.
  await fs.rm(path.join(bin, 'npm'));
  env.PATH = bin;
  await fs.symlink(process.execPath, path.join(bin, 'node'));
  expect(await install(40)).toMatchObject({ status: 1, stderr: expect.stringMatching(/^spawnSync npm ENOENT\nThe npm registry did not answer/) });
}, externalTimeout(60_000));

async function writeExecutable(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

it('selects an installed Node major through an nvm that breaks under set -eu, and fails clearly without it', async () => {
  const system = path.join(base, 'system');
  const nvmDir = path.join(base, 'nvm');
  await writeExecutable(path.join(system, 'node'), 'echo v22.0.0');
  await fs.mkdir(nvmDir);
  // Like the real nvm: loading it reads an unset variable and can return nonzero.
  await fs.writeFile(path.join(nvmDir, 'nvm.sh'), [
    ': "$NVM_EXAMPLE_TEST_UNSET"',
    'nvm() {',
    '  [ "$1" = use ] && [ -x "$NVM_DIR/versions/node/v$2/bin/node" ] || return 3',
    '  PATH="$NVM_DIR/versions/node/v$2/bin:$PATH"',
    '}',
    'false',
    ''
  ].join('\n'));
  const select = (dir: string) => run('/bin/sh', ['-c', 'set -eu; . "$1"', 'sh', path.join(examples, 'scripts', 'select-node-major.sh')],
    { allowFailure: true, env: { PATH: `${system}:/usr/bin:/bin`, NVM_DIR: dir } });
  const failure = 'This repository needs Node 18; install it first, for example: nvm install 18';

  expect(select(nvmDir)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining(failure) });
  expect(select(path.join(base, 'no-nvm'))).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining(failure) });
  await writeExecutable(path.join(nvmDir, 'versions/node/v18/bin/node'), 'echo v18.20.8');
  expect(select(nvmDir)).toMatchObject({ status: 0, stdout: 'v18.20.8\n' });
});

it('ships an Agent runner example that matches the runner config schema', async () => {
  const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), 'docs/json-schemas/agent-runner-config.schema.json'), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const example = JSON.parse(await fs.readFile(path.join(examples, 'agent/agent-runners.example.json'), 'utf8'));
  expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
});

describe('session recycle adapter example', () => {
  const adapter = path.join(examples, 'scripts/session-recycle-adapter.mjs');
  let contextPath: string;
  let consumer: string;
  let bettyStub: string;
  let inputLog: string;
  let snapshotRoot: string;

  const hookContext = (overrides: Record<string, unknown>) => ({
    schemaVersion: 1,
    eventId: '11111111-1111-1111-1111-111111111111',
    runId: 'run-1',
    event: 'workspace.destroy.before',
    phase: 'before',
    operation: 'destroy',
    task: { id: 'task-1', slug: 'task-1', workspace_name: null, created_at: 'now' },
    workspace: { taskRoot: path.join(base, 'task-root'), repos: [], addedRepos: [] },
    repo: null,
    result: { status: 'succeeded', error: null, archiveRoot: null, diskReclaimed: null },
    execution: { cwd: snapshotRoot, snapshotRoot, attempt: 1, retryOf: null },
    ...overrides
  });

  beforeEach(async () => {
    snapshotRoot = path.join(base, 'agent-root/hook-runs/artifacts/run-1/snapshot');
    await fs.mkdir(snapshotRoot, { recursive: true });
    inputLog = path.join(base, 'consumer-input.json');
    contextPath = path.join(base, 'context.json');
    // Args are: --root <root> hooks status <runId> --json --no-auto-update, so $5 is the run ID.
    await writeExecutable(path.join(base, 'betty-stub'), [
      `case "$5" in`,
      `  retry-run) printf '%s' '{"data":{"retryOf":"original-run"}}' ;;`,
      `  original-run) printf '%s' '{"data":{"operationId":"op-123"}}' ;;`,
      `  no-op-run) printf '%s' '{"data":{}}' ;;`,
      `  *) printf '%s' '{"data":{"operationId":"op-123"}}' ;;`,
      `esac`,
      ''
    ].join('\n'));
    bettyStub = path.join(base, 'betty-stub');
    await writeExecutable(path.join(base, 'consumer-stub'), [
      'cat > "$RECYCLE_INPUT_LOG"',
      `printf '{"operationId":"%s","status":"%s"}' "$REPLY_OPERATION" "$REPLY_STATUS"`,
      'exit "${REPLY_EXIT:-0}"',
      ''
    ].join('\n'));
    consumer = path.join(base, 'consumer-stub');
  });

  async function runAdapter(overrides: Record<string, unknown> = {}, extraArgs: string[] = [], extraEnv: Record<string, string> = {}) {
    await fs.writeFile(contextPath, JSON.stringify(hookContext(overrides)));
    // Launch the adapter through the exact Node running the tests: the controlled
    // PATH below deliberately contains no node (CI's Node lives elsewhere).
    return run(process.execPath, [adapter, '--consumer', consumer, '--betty', bettyStub, ...extraArgs], {
      allowFailure: true,
      env: {
        PATH: '/usr/bin:/bin',
        BETTY_HOOK_CONTEXT: contextPath,
        RECYCLE_INPUT_LOG: inputLog,
        REPLY_OPERATION: 'op-123',
        REPLY_STATUS: 'prepared',
        ...extraEnv
      }
    });
  }

  const receivedEvent = async () => JSON.parse(await fs.readFile(inputLog, 'utf8'));

  it('prepares session closeout before reclamation and vetoes on a blocked consumer', async () => {
    const prepared = await runAdapter();
    expect(prepared.status).toBe(0);
    const beforeEvent = await receivedEvent();
    expect(beforeEvent).toMatchObject({
      protocol: 'session-recycle.v1', operationId: 'op-123',
      phase: 'before-reclaim', workspacePath: path.join(base, 'task-root')
    });

    const blocked = await runAdapter({}, [], { REPLY_EXIT: '1', REPLY_STATUS: 'blocked' });
    expect(blocked.status).toBe(1);
  });

  it('reports the after-reclaim outcome for success and failure, including exit 3 handoff', async () => {
    const succeeded = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_STATUS: 'closed' });
    expect(succeeded.status).toBe(0);
    expect(await receivedEvent()).toMatchObject({ phase: 'after-reclaim', outcome: 'succeeded', eventId: '11111111-1111-1111-1111-111111111111' });

    const failed = await runAdapter({ event: 'workspace.operation.failed', phase: 'failure' }, [], { REPLY_STATUS: 'closed' });
    expect(failed.status).toBe(0);
    expect(await receivedEvent()).toMatchObject({ phase: 'after-reclaim', outcome: 'failed' });

    const handedOff = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_EXIT: '3', REPLY_STATUS: 'closing' });
    expect(handedOff.status).toBe(0);
  });

  it('rejects consumer terminal statuses that do not match the phase and exit code', async () => {
    // exit 0 after reclamation must report "closed"; "blocked" cannot look like success.
    const blocked = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_STATUS: 'blocked' });
    expect(blocked.status).toBe(1);
    const unknown = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_STATUS: 'weird' });
    expect(unknown.status).toBe(1);
    // exit 3 is the durable handoff: only "closing" matches it, not "closed".
    const mismatchedHandoff = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_EXIT: '3', REPLY_STATUS: 'closed' });
    expect(mismatchedHandoff.status).toBe(1);
    // before reclamation only "prepared" on exit 0 counts.
    const earlyClose = await runAdapter({}, [], { REPLY_STATUS: 'closed' });
    expect(earlyClose.status).toBe(1);
  });

  it('refuses an exit 3 handoff at prepare and a reply for another operation', async () => {
    const prepareHandoff = await runAdapter({}, [], { REPLY_EXIT: '3' });
    expect(prepareHandoff.status).toBe(1);

    const foreignReply = await runAdapter({ event: 'workspace.destroy.after', phase: 'after' }, [], { REPLY_OPERATION: 'other-op' });
    expect(foreignReply.status).toBe(1);
  });

  it('ignores failure events of non-destroy operations without calling the consumer', async () => {
    // The finish Hook also subscribes to workspace.operation.failed, which fires
    // for failed create/add-repo operations; those must not drive closeout.
    const result = await runAdapter({ operation: 'create', event: 'workspace.operation.failed', phase: 'failure' });
    expect(result.status).toBe(0);
    await expect(fs.access(inputLog)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('resolves the operation ID through the retry chain and tolerates a missing one on failure only', async () => {
    const retried = await runAdapter({ runId: 'retry-run' });
    expect(retried.status).toBe(0);
    expect(await receivedEvent()).toMatchObject({ operationId: 'op-123' });

    const failureWithoutOp = await runAdapter({
      event: 'workspace.operation.failed', phase: 'failure', runId: 'no-op-run'
    });
    expect(failureWithoutOp.status).toBe(0);
    const beforeWithoutOp = await runAdapter({ runId: 'no-op-run' });
    expect(beforeWithoutOp.status).toBe(1);
  });

  it('fails clearly without a declared consumer', async () => {
    await fs.writeFile(contextPath, JSON.stringify(hookContext({})));
    const result = run(process.execPath, [adapter, '--betty', bettyStub], {
      allowFailure: true, env: { PATH: '/usr/bin:/bin', BETTY_HOOK_CONTEXT: contextPath }
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--consumer');
  });
});
