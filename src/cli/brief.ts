// The global --brief: a smaller result for a caller that needs only the verdict of the doctor report a result or an
// error carries. One rule, applied on the way out (the command log keeps the full result):
// - a doctor report keeps its summary and only the checks that did not pass;
// - a doctor report inside a result loses its copy of the task block, and the task block next to it gives the length
//   of the personal prompt (`personalPromptChars`) instead of the prompt, and that of the instructions of the task
//   (`instructionsChars`) instead of the instructions;
// - the result of `doctor` itself keeps its task block, with the same replacement, and gives its assessment once:
//   without the `before` and `after` copies of `--repair`.
// A result or error details that changed this way say so with `brief: true` first; everything else is printed as it is.

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The shape of every doctor report (doctor.ts): no other result has `health` next to `summary` and `checks`.
function isDoctorReport(value: unknown): value is JsonRecord {
  return isRecord(value) && typeof value.health === 'string' && isRecord(value.summary) && Array.isArray(value.checks);
}

// The texts of a task block, and the key of their length under --brief.
const TASK_TEXTS = new Map([['personal_prompt', 'personalPromptChars'], ['instructions', 'instructionsChars']]);

// The length in characters (Unicode code points) of each text; null, no text, is 0. The same object when it has none.
function briefTask(task: unknown): unknown {
  if (!isRecord(task) || ![...TASK_TEXTS.keys()].some((key) => key in task)) return task;
  return Object.fromEntries(Object.entries(task).map(([key, value]) => {
    const lengthKey = TASK_TEXTS.get(key);
    return lengthKey === undefined ? [key, value] : [lengthKey, typeof value === 'string' ? Array.from(value).length : 0];
  }));
}

function failingChecks(report: JsonRecord): unknown[] {
  return (report.checks as JsonRecord[]).filter((check) => check.state !== 'pass');
}

// The result of `doctor`, and the details of its failure.
function briefDoctorResult(report: JsonRecord): JsonRecord {
  const { before: _before, after: _after, ...assessment } = report;
  return { brief: true, ...assessment, task: briefTask(report.task), checks: failingChecks(report) };
}

// Every object under a `doctor` key that is a doctor report, at any depth of nested objects (a lifecycle result, its
// failure details, a saved result inside them); the same object, not a copy, when nothing in it changed.
function briefNested(value: JsonRecord): JsonRecord {
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    if (!isRecord(item)) return [key, item];
    let next: JsonRecord;
    if (key === 'doctor' && isDoctorReport(item)) {
      const { task: _task, ...report } = item;
      next = { ...report, checks: failingChecks(item) };
    } else {
      next = briefNested(item);
    }
    changed ||= next !== item;
    return [key, next];
  });
  if (!changed) return value;
  const result = Object.fromEntries(entries);
  if (isDoctorReport(value.doctor) && 'task' in value) result.task = briefTask(value.task);
  return result;
}

/** What `--brief` prints for a command's data or an error's details. */
export function briefResult(value: unknown): unknown {
  if (isDoctorReport(value)) return briefDoctorResult(value);
  if (!isRecord(value)) return value;
  const nested = briefNested(value);
  return nested === value ? value : { brief: true, ...nested };
}
