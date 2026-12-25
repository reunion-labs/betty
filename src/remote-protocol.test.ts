import { describe, expect, it } from 'vitest';
import { validateDriverRequest, validateDriverResponse, type RemoteDriverRequest, type RemoteDriverResponse } from './remote-protocol.js';

const request: RemoteDriverRequest = {
  protocolVersion: 1, requestId: 'request-1', operation: 'open-workspace', dryRun: false,
  app: { id: 'driver', driverOptions: { nested: { literal: '{{remoteTaskRoot}}' } } },
  target: { id: 'dev', sshHost: 'dev-main' },
  task: { id: 'deadbeef', slug: 'demo', displayName: '任务', remoteTaskRoot: "/canonical/Task Spaces/任务 it's fine" },
  requiredBinding: { host: 'same', cwd: 'task-root', nativeNewTerminal: true }
};

function response(): RemoteDriverResponse {
  return {
    protocolVersion: 1, requestId: request.requestId, status: 'accepted-unverified',
    binding: { workspaceHandle: 'workspace:1', targetId: 'dev', sshHost: 'dev-main', taskId: 'deadbeef', remoteTaskRoot: request.task.remoteTaskRoot },
    matchedWorkspaceCount: 1,
    capabilities: { nativeNewTerminal: 'unverified', reconnect: 'unverified' },
    steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }, { id: 'focus', kind: 'launch', ran: true, status: 0 }],
    evidence: [], reason: null, warnings: []
  };
}

function validate(value: unknown, req = request) { return validateDriverResponse(JSON.stringify(value), req); }
function evidence(capability: 'firstOpen' | 'nativeNewTerminal' | 'reconnect', source: 'app-readback' | 'native-terminal-probe') {
  return { capability, source, sshHost: request.target.sshHost, remoteTaskRoot: request.task.remoteTaskRoot };
}

describe('exec-json-v1 response validation', () => {
  it('validates a complete outgoing request without transforming IDs or literal driver options', () => {
    expect(validateDriverRequest(request)).toEqual(request);
    const spaced = { ...request, app: { ...request.app, id: ' 自定义 App ' }, target: { ...request.target, id: ' dev target ' } };
    expect(validateDriverRequest(spaced)).toEqual(spaced);
  });

  it.each([
    null, {}, { ...request, protocolVersion: 2 }, { ...request, requestId: '' }, { ...request, operation: 'open-terminal' },
    { ...request, dryRun: 'false' }, { ...request, app: { ...request.app, id: '' } }, { ...request, app: { ...request.app, id: ' \t ' } },
    { ...request, app: { ...request.app, driverOptions: { invalid: undefined } } },
    { ...request, target: { ...request.target, id: '' } }, { ...request, target: { ...request.target, id: 'dev\nother' } },
    { ...request, target: { ...request.target, sshHost: '-oProxyCommand=bad' } },
    { ...request, task: { ...request.task, id: '' } }, { ...request, task: { ...request.task, displayName: '' } },
    { ...request, task: { ...request.task, remoteTaskRoot: '/root/../task' } },
    { ...request, requiredBinding: { ...request.requiredBinding, nativeNewTerminal: false } }
  ])('rejects an incomplete or unsafe outgoing request %#', (value) => {
    expect(() => validateDriverRequest(value)).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR', details: { issues: expect.any(Array) } }));
  });

  it('names the failing request fields by path, code and a fixed message only', () => {
    const bad = { ...request, task: { ...request.task, remoteTaskRoot: '/private/../value' }, target: { ...request.target, sshHost: '-oPrivateValue' } };
    let caught: unknown;
    try { validateDriverRequest(bad); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ details: { issues: [
      { path: 'target.sshHost', code: 'custom', message: 'Fails a validation rule of this field.' },
      { path: 'task.remoteTaskRoot', code: 'custom', message: 'Fails a validation rule of this field.' }
    ] } });
    expect(JSON.stringify(caught)).not.toMatch(/private|PrivateValue/i);
  });

  it('keeps process acceptance distinct from native Terminal and reconnect verification', () => {
    const result = response();
    expect(validate(result)).toEqual(result);
    expect(validate({ ...result, extra: 'future', binding: { ...result.binding, extra: 1 } })).toEqual(result);
    expect(validate({ ...result, binding: { ...result.binding, workspaceHandle: null }, matchedWorkspaceCount: 0 })).toMatchObject({ status: 'accepted-unverified' });
  });

  it.each([
    { name: 'no steps', steps: [] },
    { name: 'read-only steps', steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }] },
    { name: 'unperformed steps', steps: [{ id: 'inspect', kind: 'read', ran: false, status: null }, { id: 'open', kind: 'launch', ran: false, status: null }] },
    { name: 'inspection and a deferred launch', steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }, { id: 'open', kind: 'launch', ran: false, status: null }] }
  ])('does not accept a real open with $name', ({ steps }) => {
    expect(() => validate({ ...response(), steps })).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });

  it('accepts an already-open exact workspace through readback without launching it again', () => {
    const existing = { ...response(), status: 'verified', steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }], evidence: [evidence('firstOpen', 'app-readback')] };
    expect(validate(existing)).toMatchObject({ status: 'verified', matchedWorkspaceCount: 1, steps: [{ id: 'inspect', kind: 'read', ran: true, status: 0 }] });
  });

  it('accepts read-only dry-run steps and explicitly unexecuted mutations', () => {
    const result = response();
    result.status = 'planned';
    result.steps[1] = { id: 'focus', kind: 'launch', ran: false, status: null };
    expect(validate(result, { ...request, dryRun: true })).toEqual(result);
    expect(() => validate(result)).toThrowError('Remote App driver returned only a plan for a real open.');
  });

  it.each(['needs-user-action', 'unsupported'] as const)('preserves actionable %s outcomes without requiring a GUI handle', (status) => {
    const result = { ...response(), status, reason: 'needs-user-registration', matchedWorkspaceCount: 0, binding: { ...response().binding, workspaceHandle: null }, steps: [{ id: 'inspect', kind: 'read' as const, ran: true, status: 0 }] };
    expect(validate(result)).toEqual(result);
    expect(validate(result, { ...request, dryRun: true })).toEqual(result);
    expect(() => validate({ ...result, reason: null })).toThrowError(expect.objectContaining({
      message: 'An unsupported or needs-user-action response must explain its reason.', details: { status }
    }));
  });

  it.each(['', '{}\n{}', 'text before {}', '{', 'undefined'])('rejects invalid stdout JSON %s', (stdout) => {
    expect(() => validateDriverResponse(stdout, request)).toThrowError('Remote App driver returned invalid JSON.');
  });

  it.each([
    null, {}, [], { ...response(), protocolVersion: 2 }, { ...response(), status: 'launched' },
    { ...response(), requestId: '' }, { ...response(), matchedWorkspaceCount: -1 }, { ...response(), matchedWorkspaceCount: 0.5 },
    { ...response(), binding: { ...response().binding, remoteTaskRoot: 'relative' } },
    { ...response(), capabilities: { nativeNewTerminal: 'yes', reconnect: 'unverified' } },
    { ...response(), evidence: [{ ...evidence('firstOpen', 'app-readback'), source: 'exit-zero' }] },
    { ...response(), steps: [{ id: 'x', kind: 'read', ran: true }] },
    { ...response(), warnings: Array(33).fill('warning') }
  ])('rejects an incompatible protocol document %#', (value) => {
    expect(() => validate(value)).toThrowError(expect.objectContaining({ message: 'Remote App driver response is incompatible.', details: { issues: expect.any(Array) } }));
  });

  it('caps the listed response issues at 20', () => {
    const wide = { ...response(), steps: Array.from({ length: 30 }, (_, index) => ({ id: `s${index}`, kind: 'jump', ran: true, status: 0 })) };
    let caught: { details: { issues: Array<{ path: string; code: string; message: string }> } } | undefined;
    try { validate(wide); } catch (error) { caught = error as typeof caught; }
    expect(caught?.details.issues).toHaveLength(20);
    expect(caught?.details.issues[0]).toEqual({ path: 'steps.0.kind', code: 'invalid_enum_value', message: 'Not one of the allowed values.' });
    // zod's own enum message quotes the received value; the fixed message does not.
    expect(JSON.stringify(caught?.details)).not.toContain('jump');
  });

  it.each([
    { ...response(), requestId: 'other-request' },
    { ...response(), binding: { ...response().binding, targetId: 'other-target' } },
    { ...response(), binding: { ...response().binding, sshHost: 'other-host' } },
    { ...response(), binding: { ...response().binding, taskId: 'other-task' } },
    { ...response(), binding: { ...response().binding, remoteTaskRoot: '/other/task' } },
    { ...response(), matchedWorkspaceCount: 2 }
  ])('fails closed on wrong request/binding or duplicate workspace %#', (value) => {
    expect(() => validate(value)).toThrowError('Remote App driver binding mismatch or ambiguous workspace.');
  });

  it('names every mismatched binding field and the workspace count', () => {
    const wrong = { ...response(), requestId: 'other-request', binding: { ...response().binding, sshHost: 'other-host', remoteTaskRoot: '/other/task' } };
    expect(() => validate(wrong)).toThrowError(expect.objectContaining({
      hint: expect.stringContaining('echo requestId'),
      details: { mismatched: ['requestId', 'binding.sshHost', 'binding.remoteTaskRoot'], matchedWorkspaceCount: 1 }
    }));
    expect(() => validate({ ...response(), binding: { ...response().binding, targetId: 'x', taskId: 'y' }, matchedWorkspaceCount: 2 })).toThrowError(expect.objectContaining({
      details: { mismatched: ['binding.targetId', 'binding.taskId'], matchedWorkspaceCount: 2 }
    }));
  });

  it.each([
    { id: 'step', kind: 'read', ran: false, status: 0 },
    { id: 'step', kind: 'read', ran: true, status: null },
    { id: 'step', kind: 'launch', ran: true, status: 2 }
  ])('rejects inconsistent or failed operation status %#', (step) => {
    expect(() => validate({ ...response(), steps: [response().steps[0], step] })).toThrowError(expect.objectContaining({
      message: 'Remote App driver reported an unsuccessful or inconsistent step.',
      hint: expect.stringContaining('ran:false with status:null'),
      details: { steps: [{ index: 1, ...step }].map(({ kind: _kind, ...rest }) => rest) }
    }));
  });

  it.each([
    { ...response(), status: 'planned' },
    { ...response(), steps: [] },
    { ...response(), status: 'verified', steps: [] }
  ])('rejects execution or completion claims in dry-run %#', (value) => {
    expect(() => validate(value, { ...request, dryRun: true })).toThrowError('Remote App driver violated dry-run.');
  });

  it('names the status and the launch steps that violated dry-run', () => {
    expect(() => validate({ ...response(), status: 'planned' }, { ...request, dryRun: true })).toThrowError(expect.objectContaining({
      details: { status: 'planned', launchedSteps: [{ index: 1, id: 'focus' }] }
    }));
    expect(() => validate({ ...response(), steps: [] }, { ...request, dryRun: true })).toThrowError(expect.objectContaining({
      details: { status: 'accepted-unverified', launchedSteps: [] }
    }));
    expect(() => validate({ ...response(), status: 'planned', steps: [{ id: 'focus', kind: 'launch', ran: false, status: null }] })).toThrowError(expect.objectContaining({
      message: 'Remote App driver returned only a plan for a real open.', hint: expect.stringContaining('dryRun:false'), details: { status: 'planned' }
    }));
    expect(() => validate({ ...response(), steps: [] })).toThrowError(expect.objectContaining({
      message: 'Accepted remote open requires a successful performed launch step.', details: { status: 'accepted-unverified' }
    }));
  });

  it('requires exact-binding first-open readback and separate evidence for native terminal and reconnect', () => {
    const result = response();
    result.status = 'verified';
    result.evidence = [evidence('firstOpen', 'app-readback')];
    expect(validate(result).capabilities).toEqual({ nativeNewTerminal: 'unverified', reconnect: 'unverified' });
    result.capabilities = { nativeNewTerminal: 'verified', reconnect: 'verified' };
    result.evidence.push(evidence('nativeNewTerminal', 'native-terminal-probe'), evidence('reconnect', 'app-readback'));
    expect(validate(result)).toEqual(result);
    expect(() => validate({ ...result, binding: { ...result.binding, workspaceHandle: null } })).toThrowError('Verified open requires an exact App workspace readback.');
    expect(() => validate({ ...result, matchedWorkspaceCount: 0 })).toThrowError('Verified open requires an exact App workspace readback.');
    expect(() => validate({ ...result, evidence: [] })).toThrowError('Verified open requires an exact App workspace readback.');
    expect(() => validate({ ...result, evidence: [evidence('firstOpen', 'native-terminal-probe')] })).toThrowError('Verified open requires an exact App workspace readback.');
    expect(() => validate({ ...result, binding: { ...result.binding, workspaceHandle: null }, matchedWorkspaceCount: 0, evidence: [] })).toThrowError(expect.objectContaining({
      hint: expect.stringContaining('{capability: firstOpen, source: app-readback}'),
      details: { workspaceHandle: false, matchedWorkspaceCount: 0, firstOpenReadback: false }
    }));
  });

  it('rejects another host or directory as evidence for the requested workspace', () => {
    for (const item of [
      { ...evidence('firstOpen', 'app-readback'), sshHost: 'wrong-host' },
      { ...evidence('firstOpen', 'app-readback'), remoteTaskRoot: '/tmp' }
    ]) expect(() => validate({ ...response(), evidence: [evidence('firstOpen', 'app-readback'), item] })).toThrowError(expect.objectContaining({
      message: 'Remote App driver evidence does not match the requested binding.', hint: expect.stringContaining('binding.sshHost'), details: { evidence: [1] }
    }));
  });

  it('does not infer native fixed task-root behavior from an initial cd or ordinary readback', () => {
    const result = response();
    result.capabilities.nativeNewTerminal = 'verified';
    for (const items of [[], [evidence('firstOpen', 'app-readback')], [evidence('nativeNewTerminal', 'app-readback')]]) {
      expect(() => validate({ ...result, evidence: items })).toThrowError(expect.objectContaining({
        message: 'Verified native new Terminal requires an independent native-terminal probe.',
        details: { capability: 'nativeNewTerminal', requiredSource: 'native-terminal-probe' }
      }));
    }
    result.capabilities.nativeNewTerminal = 'unsupported';
    result.capabilities.reconnect = 'verified';
    expect(() => validate(result)).toThrowError(expect.objectContaining({
      message: 'Verified reconnect requires an App readback.', hint: expect.stringContaining('capabilities.reconnect as unverified'),
      details: { capability: 'reconnect', requiredSource: 'app-readback' }
    }));
    expect(() => validate({ ...result, evidence: [evidence('reconnect', 'native-terminal-probe')] })).toThrowError('Verified reconnect requires an App readback.');
    result.evidence = [evidence('reconnect', 'app-readback')];
    expect(validate(result).capabilities).toEqual({ nativeNewTerminal: 'unsupported', reconnect: 'verified' });
  });
});
