// The light entry API (`@reunion-labs/betty/launch`): what the entries of a distribution call before they import the
// CLI, or instead of it. Its closure loads no dependency package and none of the CLI: a bin that only resolves the
// active generation, or the update worker, does not load the CLI (twice, when a generation is a different file tree),
// and an entry can turn on the compile cache first and load the rest after it (docs/plugins.md, "Distributions").
export { enableCompileCache } from './compile-cache.js';
export { setDistribution, type Distribution, type DistributionInput } from './distribution.js';
export type { ProductIdentity } from './identity.js';
export { launch, runDistribution } from './launch.js';
export { runWorker } from './worker.js';
export type { WorkerKind } from './worker-command.js';
