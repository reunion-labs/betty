// Compatibility facade: the task lifecycle lives in src/task-*.ts and src/source-backend.ts.
// index.ts, acceptance.ts, child.ts, repo-removal.ts and the testing entry import from here,
// and index-mock.test.ts mocks this module, so it keeps re-exporting every name it always has.
export { doctorTask } from './doctor.js';
export { expectedOrigin } from './materialization.js';
export { findTaskRootsBySlug, listTasks, listTasksTolerant, statusTask } from './task-query.js';
export { repoPathsOverlap } from './task-manifest-build.js';
export { provisionRepos, type SeedProvision } from './task-provision.js';
export { taskId, doctorAllowsLifecycle, manifestRepoSource, preflightCheckouts, globalHookEvents, type StartTaskLocalRefresh, type StartTaskLocalRefreshEntry } from './task-common.js';
export { startTask } from './task-start.js';
export { addReposToTask } from './task-add-repo.js';
export { endTask } from './task-end.js';
