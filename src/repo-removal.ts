// remove-repo and restore-repo. Neither runs lifecycle Hooks, but both take the
// same locks as start, add-repo and end, so they never overlap them.
//
// remove-repo is in repo-remove.ts and restore-repo in repo-restore.ts. Both use removal-common.ts and
// removal-snapshot.ts; remove-repo also uses removal-inspect.ts, restore-repo uses restore-materialize.ts.

export { removeReposFromTask, type RemoveReposOptions } from './repo-remove.js';
export { restoreReposToTask, type RestoreReposOptions } from './repo-restore.js';
