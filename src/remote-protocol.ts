import { z } from 'zod';
import { validationError } from './errors.js';
import { checkSchema } from './schema-check.js';
import { isBoundedDriverOptions, remoteIdSchema, remotePathSchema, remoteSshHostSchema, remoteTextSchema, zodIssuePaths } from './remote-config.js';

export const driverRequestSchema = z.object({
  protocolVersion: z.literal(1), requestId: remoteIdSchema,
  operation: z.literal('open-workspace'), dryRun: z.boolean(),
  app: z.object({
    id: remoteIdSchema,
    driverOptions: z.custom<Record<string, unknown>>(isBoundedDriverOptions)
  }).strict(),
  target: z.object({ id: remoteIdSchema, sshHost: remoteSshHostSchema }).strict(),
  task: z.object({
    id: remoteIdSchema, slug: remoteTextSchema, displayName: remoteTextSchema,
    remoteTaskRoot: remotePathSchema
  }).strict(),
  requiredBinding: z.object({ host: z.literal('same'), cwd: z.literal('task-root'), nativeNewTerminal: z.literal(true) }).strict()
}).strict();
export type RemoteDriverRequest = z.infer<typeof driverRequestSchema>;

export function validateDriverRequest(value: unknown): RemoteDriverRequest {
  const parsed = checkSchema(driverRequestSchema, value);
  if (!parsed.success) {
    throw validationError('Remote App request is invalid.',
      'All request identity, binding and driver option fields must be valid before opening an App; details.issues names the failing fields (task fields come from the remote locate, app.driverOptions from launch.yaml).',
      { issues: zodIssuePaths(parsed.issues) });
  }
  return parsed.data;
}

export const remoteStatusSchema = z.enum(['planned', 'accepted-unverified', 'verified', 'needs-user-action', 'unsupported']);
const capabilitySchema = z.enum(['unverified', 'verified', 'unsupported']);
export const driverResponseSchema = z.object({
  protocolVersion: z.literal(1), requestId: remoteIdSchema,
  status: remoteStatusSchema,
  binding: z.object({
    workspaceHandle: remoteTextSchema.nullable(), targetId: remoteIdSchema,
    sshHost: remoteSshHostSchema, taskId: remoteIdSchema, remoteTaskRoot: remotePathSchema
  }),
  matchedWorkspaceCount: z.number().int().nonnegative(),
  capabilities: z.object({ nativeNewTerminal: capabilitySchema, reconnect: capabilitySchema }),
  steps: z.array(z.object({
    id: remoteTextSchema, kind: z.enum(['read', 'launch']), ran: z.boolean(), status: z.number().int().nullable()
  })).max(128),
  evidence: z.array(z.object({
    capability: z.enum(['firstOpen', 'nativeNewTerminal', 'reconnect']),
    source: z.enum(['app-readback', 'native-terminal-probe']),
    sshHost: remoteTextSchema, remoteTaskRoot: remotePathSchema
  })).max(32),
  reason: remoteTextSchema.nullable(),
  warnings: z.array(remoteTextSchema).max(32)
});
export type RemoteDriverResponse = z.infer<typeof driverResponseSchema>;

export function validateDriverResponse(stdout: string, request: RemoteDriverRequest): RemoteDriverResponse {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch {
    throw validationError('Remote App driver returned invalid JSON.', 'stdout must contain exactly one protocol-v1 JSON object.');
  }
  const parsed = checkSchema(driverResponseSchema, value);
  if (!parsed.success) {
    throw validationError('Remote App driver response is incompatible.',
      'Use exec-json-v1 and include all required response fields; details.issues names the failing fields.',
      { issues: zodIssuePaths(parsed.issues) });
  }
  const result = parsed.data;
  const binding = result.binding;
  // Details name the failing response fields, step indexes and ids, never other
  // driver output, which may carry private diagnostics.
  const mismatched = ([
    ['requestId', result.requestId === request.requestId],
    ['binding.targetId', binding.targetId === request.target.id],
    ['binding.sshHost', binding.sshHost === request.target.sshHost],
    ['binding.taskId', binding.taskId === request.task.id],
    ['binding.remoteTaskRoot', binding.remoteTaskRoot === request.task.remoteTaskRoot]
  ] as const).filter(([, matches]) => !matches).map(([field]) => field);
  if (mismatched.length > 0 || result.matchedWorkspaceCount > 1) {
    throw validationError('Remote App driver binding mismatch or ambiguous workspace.',
      'Match target, host, task and canonical root exactly before opening: echo requestId and the request target.id, target.sshHost, task.id and task.remoteTaskRoot into binding, and return matchedWorkspaceCount 0 or 1.',
      { mismatched, matchedWorkspaceCount: result.matchedWorkspaceCount });
  }
  const badSteps = result.steps.map((step, index) => ({ index, id: step.id, ran: step.ran, status: step.status }))
    .filter((step) => (!step.ran && step.status !== null) || (step.ran && step.status !== 0));
  if (badSteps.length > 0) {
    throw validationError('Remote App driver reported an unsuccessful or inconsistent step.',
      'Report every step as ran:false with status:null, or ran:true with status:0. When a step fails, exit non-zero, or return needs-user-action or unsupported with a reason.',
      { steps: badSteps });
  }
  const launchedSteps = result.steps.map((step, index) => ({ index, id: step.id, kind: step.kind, ran: step.ran }))
    .filter((step) => step.ran && step.kind === 'launch').map(({ index, id }) => ({ index, id }));
  if (request.dryRun && (launchedSteps.length > 0 || result.status === 'accepted-unverified' || result.status === 'verified')) {
    throw validationError('Remote App driver violated dry-run.', 'A trusted driver must not launch, focus, create or write during dry-run.',
      { status: result.status, launchedSteps });
  }
  if (!request.dryRun && result.status === 'planned') {
    throw validationError('Remote App driver returned only a plan for a real open.',
      'For dryRun:false, open the workspace and return accepted-unverified or verified, or return needs-user-action or unsupported with a reason.',
      { status: result.status });
  }
  // The consistency check above already requires status 0 for every ran step.
  if (result.status === 'accepted-unverified' && launchedSteps.length === 0) {
    throw validationError('Accepted remote open requires a successful performed launch step.', 'For an already-open workspace, return verified with an exact App readback instead.',
      { status: result.status });
  }
  const strayEvidence = result.evidence.map((item, index) => ({ item, index }))
    .filter(({ item }) => item.sshHost !== binding.sshHost || item.remoteTaskRoot !== binding.remoteTaskRoot).map(({ index }) => index);
  if (strayEvidence.length > 0) {
    throw validationError('Remote App driver evidence does not match the requested binding.',
      'Every evidence item must carry binding.sshHost and binding.remoteTaskRoot exactly.', { evidence: strayEvidence });
  }
  const hasEvidence = (capability: 'firstOpen' | 'nativeNewTerminal' | 'reconnect', source: 'app-readback' | 'native-terminal-probe') =>
    result.evidence.some((item) => item.capability === capability && item.source === source);
  const firstOpenReadback = hasEvidence('firstOpen', 'app-readback');
  if (result.status === 'verified' && (!binding.workspaceHandle || result.matchedWorkspaceCount !== 1 || !firstOpenReadback)) {
    throw validationError('Verified open requires an exact App workspace readback.',
      'Return verified only with binding.workspaceHandle, matchedWorkspaceCount 1 and an evidence item {capability: firstOpen, source: app-readback}; otherwise return accepted-unverified.',
      { workspaceHandle: binding.workspaceHandle !== null, matchedWorkspaceCount: result.matchedWorkspaceCount, firstOpenReadback });
  }
  if (result.capabilities.nativeNewTerminal === 'verified' && !hasEvidence('nativeNewTerminal', 'native-terminal-probe')) {
    throw validationError('Verified native new Terminal requires an independent native-terminal probe.',
      'Add an evidence item {capability: nativeNewTerminal, source: native-terminal-probe}, or report capabilities.nativeNewTerminal as unverified.',
      { capability: 'nativeNewTerminal', requiredSource: 'native-terminal-probe' });
  }
  if (result.capabilities.reconnect === 'verified' && !hasEvidence('reconnect', 'app-readback')) {
    throw validationError('Verified reconnect requires an App readback.',
      'Add an evidence item {capability: reconnect, source: app-readback}, or report capabilities.reconnect as unverified.',
      { capability: 'reconnect', requiredSource: 'app-readback' });
  }
  if ((result.status === 'needs-user-action' || result.status === 'unsupported') && !result.reason) {
    throw validationError('An unsupported or needs-user-action response must explain its reason.',
      'Set reason to a short cause the user can act on, for example needs-user-registration.', { status: result.status });
  }
  return result;
}
