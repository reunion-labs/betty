import fs from 'node:fs';
import path from 'node:path';
import { eachMarkdownLink } from './markdown-links.js';

// Which local links in the Markdown files that `child return` hands back will lead nowhere in the parent. It only looks:
// it reads those files and, of everything else, no more than whether it is there. A check that skips something or stops
// says so (`not-checked`). An empty list therefore means that the check was completed and found no broken link among those
// it looks at, and not that every link works: docs/cli-contract.md lists what it does not look at.

/**
 * - `not-returned`: the file is in `context/` of the child and is not handed back; `path` has the value for `--path`.
 * - `missing`: it is not in `context/` of the child either.
 * - `not-returnable`: it is there, but is never handed back: `manifest.yaml`, `runs/`, `.git`, or behind a symbolic link.
 * - `outside-context`: the link leaves `context/`, for example to `repos/`.
 * - `absolute-path`: an absolute path into the directory of the child, which goes when the child ends.
 * - `not-checked`: `detail` says what was not checked, and why: a file, a link that is too long, what is behind a symbolic
 *   link of the parent that leads nowhere, or all that comes after the check stopped.
 */
export type LinkWarningReason = 'not-returned' | 'missing' | 'not-returnable' | 'outside-context' | 'absolute-path' | 'not-checked';

export interface LinkWarning {
  /** The Markdown file, relative to `context/`; null for what is about all files. */
  file: string | null;
  line: number | null;
  /** The destination of the link as it is written; null for what is about a file as a whole. */
  link: string | null;
  reason: LinkWarningReason;
  path?: string;
  detail?: string;
}

export interface LinkCheckLimits {
  maxFileBytes?: number;
  maxFiles?: number;
  maxWarnings?: number;
  maxMs?: number;
  now?: () => number;
}

export interface HandBack {
  /** The task directories of the child, as they can be written: the one under tasks/ and its real path. */
  childRoots: string[];
  parentRoot: string;
  /** Where the files go, relative to the task root of the parent. */
  destination: string;
  /** What is handed back, relative to `context/` of the child. */
  paths: string[];
  /** The files in it, relative to `context/`. */
  files: string[];
  /** Whether `child return` takes a path that is in `context/`. */
  takes: (relative: string) => boolean;
}

// A link longer than this is cut in the result.
const MAX_LINK_LENGTH = 300;
// A longer path is not looked up. No file is opened by one, and to resolve one with many `..` takes a time that grows with
// the square of its length, while the clock is only looked at between two links.
const MAX_PATH_LENGTH = 4096;

type Found = 'yes' | 'no' | 'link' | 'unknown';

// Whether there is something at `relative` below `base`, looked at step by step, so that nothing behind a symbolic link
// is touched.
function lookUp(base: string, relative: string): Found {
  let current = base;
  for (const segment of relative.split('/').filter(Boolean)) {
    // `path.join` would go over all of it again at each step.
    current = `${current}/${segment}`;
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return 'link';
    } catch (error) {
      return ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE'].includes((error as NodeJS.ErrnoException).code as string) ? 'no' : 'unknown';
    }
  }
  return 'yes';
}

const isIn = (relative: string, directory: string) => relative === directory || relative.startsWith(`${directory}/`);

// The text of a file in `context`, or why it is not checked. The file, or a directory above it, can have become something
// else since it was selected, so it is opened without following a link and without waiting for a pipe. That is only about
// the last part of the path: before anything is read, what was opened should be what is there without a link on the way. This
// is no proof: when a directory is replaced again and again just then, a file elsewhere can still be read, though not copied.
function readText(context: string, file: string, maxBytes: number): { text: string } | { detail: string } {
  const place = path.join(context, file);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(place, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(descriptor);
    const there = lookUp(context, file) === 'yes' ? fs.lstatSync(place) : null;
    if (there?.ino !== opened.ino || there.dev !== opened.dev) return { detail: 'The file, or a directory above it, was replaced during the check.' };
    if (!opened.isFile()) return { detail: 'It is not a regular file.' };
    if (opened.size > maxBytes) return { detail: `The file is larger than ${maxBytes / 1024 / 1024} MiB.` };
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(descriptor)) };
  } catch (error) {
    return { detail: error instanceof TypeError ? 'The file is not UTF-8 text.' : `The file cannot be read: ${(error as Error).message}` };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

const unescape = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/&amp;/g, '&');

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

interface Target {
  /** The names that the link can mean, the likeliest first. */
  names: string[];
  /** The one to go by when there is nothing under any of them: without a line number. */
  fallback: string;
  /** `localhost:3000` looks like `main.go:80`, so such a link is only about a file when one is there. */
  guess: boolean;
}

// What a link leads to, or null when it is not about a file of the task: a web or mail address, an anchor in the same
// file, a path in the home directory or on a drive. A line number (`a.ts:12`, `a.ts:12:3`, `a.ts:12-20`) counts only when
// no file has that name, and what is left without it can still be an address: the number of `http://localhost:3000` is a
// port. Every step takes a time in proportion to the length of the link, which can be that of the whole file.
function targetOf(destination: string): Target | null {
  const written = unescape(destination).replace(/^file:\/\/(?=\/)/i, '').replace(/[?#].*$/s, '');
  const numbered = /^(.*?[^:]):\d+(?:[-:]\d+)?$/s.exec(written);
  const plain = numbered ? numbered[1]! : written;
  if (plain === '' || /^(?:\/\/|~\/|[a-z]:[\\/]|[a-z][a-z0-9+.-]+:)/i.test(plain)) return null;
  return { names: [...new Set([written, plain].flatMap((name) => [decoded(name), name]))], fallback: decoded(plain), guess: numbered !== null && !written.includes('/') };
}

type Verdict = Pick<LinkWarning, 'reason' | 'path' | 'detail'> | null;

/** The warnings about the links in the Markdown files, in the order of the files and their lines. */
export function linkWarnings(given: HandBack, limits: LinkCheckLimits = {}): LinkWarning[] {
  const { maxFileBytes = 2 * 1024 * 1024, maxFiles = 5000, maxWarnings = 100, maxMs = 2000, now = () => performance.now() } = limits;
  const { childRoots, parentRoot, destination, paths, takes } = given;
  const context = path.join(childRoots[0]!, 'context');
  const deadline = now() + maxMs;
  const warnings: LinkWarning[] = [];
  const known = new Map<string, Verdict>();

  // The verdict on a place in the parent, or `otherwise` when nothing is there. A symbolic link counts when something is
  // behind it, and that is all that is looked at there.
  const inParent = (place: string, otherwise: () => Verdict): Verdict => {
    const found = lookUp(parentRoot, place);
    if (found === 'no') return otherwise();
    if (found === 'unknown') return { reason: 'not-checked', detail: 'It cannot be looked up whether the parent has the file.' };
    return found === 'yes' || fs.existsSync(path.join(parentRoot, place)) ? null : { reason: 'not-checked', detail: 'The parent has a symbolic link there, and nothing can be found behind it.' };
  };

  // What becomes of `relative`, a path in context/, once everything is handed back.
  const judge = (relative: string): Verdict => {
    const here = lookUp(context, relative);
    if (paths.some((returned) => isIn(relative, returned))) return here === 'yes' ? null : { reason: 'missing' };
    // A directory that something is copied into is there afterwards.
    if (relative === '' || paths.some((returned) => isIn(returned, relative))) return null;
    return inParent(`${destination}/${relative}`, () => {
      if (here === 'no') return { reason: 'missing' };
      if (here === 'unknown') return { reason: 'not-checked', detail: 'It cannot be looked up whether the file is there.' };
      return here === 'yes' && takes(relative) ? { reason: 'not-returned', path: relative } : { reason: 'not-returnable' };
    });
  };

  // The verdict on one place that a link can mean, with a name for it that is the same for every link to it.
  const verdictOn = (file: string, target: string): { place: string; verdict: Verdict } => {
    if (target.startsWith('/')) {
      const place = path.posix.normalize(target);
      return { place, verdict: childRoots.some((root) => isIn(place, root)) ? { reason: 'absolute-path' } : null };
    }
    const joined = path.posix.join(path.posix.dirname(file), target).replace(/\/+$/, '');
    const relative = joined === '.' ? '' : joined;
    if (!known.has(relative)) {
      const outside = (): Verdict => ({ reason: 'outside-context' });
      // A link can be written for the place that the file gets in the parent.
      const there = path.posix.join(destination, relative);
      known.set(relative, !isIn(relative, '..') ? judge(relative) : isIn(there, '..') ? outside() : inParent(there, outside));
    }
    return { place: relative, verdict: known.get(relative)! };
  };

  const verdictOf = (file: string, { names, fallback }: Target): { place: string; verdict: Verdict } => {
    if (fallback.length > MAX_PATH_LENGTH) return { place: fallback, verdict: { reason: 'not-checked', detail: `The link is too long: its path has more than ${MAX_PATH_LENGTH} characters.` } };
    const verdicts = names.map((name) => verdictOn(file, name));
    return verdicts.find((one) => one.verdict === null)
      ?? verdicts.find((one) => ['not-returned', 'not-returnable', 'not-checked'].includes(one.verdict!.reason))
      ?? verdictOn(file, fallback);
  };

  const markdown = given.files.filter((file) => /\.md$/i.test(file));
  let checked = 0;
  // Why the check ends before everything was looked at. Whatever ends it sets this in the same step, so that it never ends
  // without saying so.
  let stopped: string | null = markdown.length > maxFiles ? `More than ${maxFiles} Markdown files are handed back.` : null;
  const outOfTime = (): boolean => {
    if (now() < deadline) return false;
    stopped = `The check took longer than ${maxMs / 1000} seconds.`;
    return true;
  };
  const add = (warning: LinkWarning): boolean => {
    if (warnings.length >= maxWarnings) {
      stopped = `There are more than ${maxWarnings} warnings.`;
      return false;
    }
    warnings.push(warning);
    return true;
  };
  // Whether the check goes on after this file.
  const checkFile = (file: string): boolean => {
    const read = readText(context, file, maxFileBytes);
    if ('detail' in read) return add({ file, line: null, link: null, reason: 'not-checked', detail: read.detail });
    const seen = new Set<string>();
    let going = true;
    eachMarkdownLink(read.text, ({ destination: link, line }) => {
      going = going && !outOfTime();
      const target = going ? targetOf(link) : null;
      if (!target) return;
      const { place, verdict } = verdictOf(file, target);
      if (!verdict || (target.guess && verdict.reason === 'missing') || seen.has(place)) return;
      seen.add(place);
      going = add({ file, line, link: link.length > MAX_LINK_LENGTH ? `${link.slice(0, MAX_LINK_LENGTH)}…` : link, ...verdict });
    });
    if (going) checked += 1;
    return going;
  };
  for (const file of markdown.slice(0, maxFiles)) {
    if (outOfTime() || !checkFile(file)) break;
  }

  // Two values for --path must not overlap, so a file in a directory that is needed as well comes with the directory.
  const needed = [...new Set(warnings.flatMap((warning) => (warning.path === undefined ? [] : [warning.path])))].sort();
  const roots = needed.filter((one, index) => !needed.some((other, at) => at !== index && isIn(one, other)));
  for (const warning of warnings) {
    if (warning.path !== undefined) warning.path = roots.find((one) => isIn(warning.path!, one));
  }
  if (stopped) {
    warnings.push({ file: null, line: null, link: null, reason: 'not-checked', detail: `${stopped} ${checked} of ${markdown.length} Markdown files were checked to the end; there can be more links that do not work.` });
  }
  return warnings;
}

const ADVICE: Record<LinkWarningReason, string> = {
  'not-returned': 'not-returned: the file stays in the child. Hand it back too, with --path and the path of the warning; after a return that was no dry run, one with only these paths is enough.',
  missing: 'missing: there is no such file in the child. Correct the link.',
  'not-returnable': 'not-returnable: child return never copies this file. Copy what matters into another file in context/ and link that.',
  'outside-context': 'outside-context: only files in context/ are handed back. For code, name the commit and the path instead; for anything else, copy the file into context/evidence/ and link it there.',
  'absolute-path': 'absolute-path: the directory of the child goes when it ends. Write the link relative to the file, and hand back what it leads to.',
  'not-checked': 'not-checked: detail says what was not looked at, so links there can be broken without a warning.'
};

/** What to do about the warnings, one sentence or two for each kind that is there. */
export function linkWarningsHint(warnings: LinkWarning[]): string | undefined {
  if (warnings.length === 0) return undefined;
  const reasons = (Object.keys(ADVICE) as LinkWarningReason[]).filter((reason) => warnings.some((warning) => warning.reason === reason));
  const [unchecked, broken] = [reasons.includes('not-checked'), reasons.some((reason) => reason !== 'not-checked')];
  const first = !broken
    ? 'Not everything in the Markdown files could be checked; no broken link was found in the rest.'
    : unchecked
      ? 'Some links in the Markdown files will not work in the parent, and not everything could be checked.'
      : 'These links in the Markdown files will not work in the parent.';
  return [first, 'Nothing was changed or held back because of this.', ...reasons.map((reason) => ADVICE[reason])].join(' ');
}
