// `error.details.subcode` says which failure an error is, for callers that must not parse the message: the error code
// alone covers many failures. Every value is defined here and nowhere else. A value is a long-term promise (listed in
// docs/cli-contract.md, "Subcodes"): add new ones, never rename or reuse one. An error without a subcode has none yet.
export const SUBCODES = {
  taskNotFound: 'task-not-found',
  taskArchived: 'task-archived',
  taskAmbiguous: 'task-ambiguous',
  lockHeld: 'lock-held',
  hookRunning: 'hook-running',
  unknownCommand: 'unknown-command',
  unknownOption: 'unknown-option',
  unsupportedFileVersion: 'unsupported-file-version',
  unknownKey: 'unknown-key'
} as const;

export type ErrorSubcode = (typeof SUBCODES)[keyof typeof SUBCODES];

export type SubcodeDetails = {
  subcode: ErrorSubcode;
  /** Whether the same command, run again unchanged a little later, may succeed. Only what this machine can tell: a Git or network failure has no such field. */
  retryable: boolean;
};

/** The two fields an error with a subcode adds to its details. */
export function subcodeDetails(subcode: ErrorSubcode, retryable: boolean): SubcodeDetails {
  return { subcode, retryable };
}
