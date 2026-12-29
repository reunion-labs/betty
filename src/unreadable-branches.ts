import fs from 'node:fs';
import path from 'node:path';
import { displayName } from './distribution.js';
import { blockingError } from './errors.js';
import { commitDigits, commitsIn, lastIn, partsOf, readRefLog, type Last } from './ref-log.js';
import { ENGLISH, namesCommit, type UnpushedRevisions } from './repo-reclaim.js';
import { commandFailure, git, run, shellWord } from './shell.js';

// Branches whose commit cannot be had, although they are there or something shows that they were. The unpushed check has to
// leave them out, and `end` and `remove-repo` refuse the checkout for them instead of deleting what they hold without a
// word. Each cause needs commands of its own, because `git branch -D` cannot help: it wants to read a damaged commit, and
// does not find a branch whose file is damaged.
//
// What the commands say must hold when somebody stops after any of them and runs `end` again: nothing may be deleted
// before something else names the commits. A file of a branch hides an older commit in `packed-refs`, which comes back when
// the file is removed. The commands go through `--no-deref`, because a branch can be a symbolic ref, and Git then changes or
// deletes the branch that it leads to.

/**
 * `commit`: it is at something that is no commit or cannot be read. `file`: Git ignores what is stored for it, because that
 * is damaged or the name is not allowed. `gone`: there is no such branch any more, but its log is still there and names
 * commits that nothing else has, or is damaged. `moved`: it is there, but its log says that it was at a commit that nothing
 * else has, and not how it left that. `permission`: its file or log, or the directory it is in, may not be read. `name`: only
 * the name is a problem, because it is not UTF-8.
 */
type Cause = 'commit' | 'file' | 'gone' | 'moved' | 'permission' | 'name';

export interface UnreadableBranch {
  /** For the plan: its name, why it cannot be read, what to keep, and the Git command that left it out with what it said. */
  report: {
    /** Without `refs/heads/`, and with U+FFFD for what is not UTF-8. A directory of branches ends in `/`. */
    branch: string;
    cause: Cause;
    /** The last commit of the branch that is there; null when that is not known for sure. */
    commit: string | null;
    /** When it is not: the newest commit in the log that is there. Later ones can be missing from the log. */
    lastSeen: string | null;
    command: string;
    status: number;
    stderr: string;
  };
  /** What is wrong, and the commands that bring the commits back, keep them or let them go. It asks Git. */
  advice: () => string;
}

const HEADS = 'refs/heads/';
// What Git adds to the name of a file while it writes a new one. No branch can have such a name.
const LOCK = '.lock';
const IGNORED = /^warning: ignoring (?:broken ref|ref with broken name) (refs\/heads\/.+)$/s;

/** The branches that `git for-each-ref`, run in English, says it leaves out: their file or their name is damaged. */
export function ignoredBranches(stderr: string): string[] {
  return stderr.split('\n').flatMap((line) => IGNORED.exec(line)?.[1] ?? []);
}

const join = (directory: string | Buffer, ...names: Array<string | Buffer>) => Buffer.concat([directory, ...names].flatMap((one, index) => (index === 0 ? [Buffer.from(one)] : [Buffer.from('/'), Buffer.from(one)])));
// Bytes as text that loses none of them, to compare and to look up.
const keyOf = (bytes: Buffer | string) => Buffer.from(bytes).toString('latin1');

const isAbsent = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code as string);

// The files below a directory, and the directories that may not be read. Git leaves out branches in such a directory as
// well, and does not say so.
function filesBelow(directory: Buffer): { files: Buffer[]; locked: Buffer[] } {
  try {
    const found = fs.readdirSync(directory, { withFileTypes: true, encoding: 'buffer' }).map((entry) => {
      const inside = join(directory, entry.name);
      return entry.isDirectory() ? filesBelow(inside) : { files: [inside], locked: [] };
    });
    return { files: found.flatMap(({ files }) => files), locked: found.flatMap(({ locked }) => locked) };
  } catch (error) {
    // Without a branch there need be no directory, and with the reftable format there is a file.
    return { files: [], locked: isAbsent(error) ? [] : [directory] };
  }
}

// The branch that is checked out. `git symbolic-ref` fails when the file of that branch is damaged, and only newer
// versions have an option against it, so then it is what HEAD itself says. A detached HEAD that names no commit is
// nothing that `git status`, which has read it before, lets pass; this throws then.
function checkedOut(repoPath: string): string {
  const args = ['symbolic-ref', 'HEAD'];
  const answer = git(args, repoPath, true);
  if (answer.status === 0) {
    return answer.stdout.trim();
  }
  const head = fs.readFileSync(path.resolve(repoPath, git(['rev-parse', '--git-path', 'HEAD'], repoPath).stdout.trim()), 'utf8');
  if (!head.startsWith(`ref: ${HEADS}`)) {
    throw commandFailure('git', args, repoPath, answer);
  }
  return head.slice('ref: '.length).trim();
}

const isUtf8 = (bytes: Buffer) => Buffer.from(bytes.toString()).equals(bytes);

// A word for a shell command that stands for these bytes, also when they are not UTF-8 and cannot be printed: every
// POSIX shell has a printf that knows octal numbers.
function wordOf(bytes: Buffer): string {
  if (isUtf8(bytes)) {
    return shellWord(bytes.toString());
  }
  const octal = [...bytes].map((byte) => (/[\w./-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, '0')}`));
  return `"$(printf '${octal.join('')}')"`;
}

// Whether a file may be read. Where the file of a branch would be, there can be a directory of other branches.
function access(file: Buffer): 'yes' | 'no' | 'missing' {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return fs.statSync(file).isDirectory() ? 'missing' : 'yes';
  } catch (error) {
    return isAbsent(error) ? 'missing' : 'no';
  }
}

function mayEnter(directory: Buffer): boolean {
  try {
    fs.accessSync(directory, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The same for two names of one file: a file system that ignores case can list the log of a branch under another
// spelling than Git lists the branch.
function identityOf(file: Buffer): string | null {
  if (access(file) !== 'yes') {
    return null;
  }
  const { dev, ino } = fs.statSync(file);
  return `${dev}:${ino}`;
}

/**
 * What to do about a file or directory that may not be read. When it is in a directory that may not be entered, only that
 * one can be changed, and of several the topmost.
 */
export function unlock(file: Buffer): string {
  const above = [...file.keys()].slice(1).filter((index) => file[index] === 0x2f).map((index) => file.subarray(0, index));
  const word = wordOf(above.find((directory) => !mayEnter(directory)) ?? file);
  return `${word} cannot be read. Make it readable, for example with \`chmod -R u+rwX ${word}\`.`;
}

// The commit that a file of a branch still names although Git ignores it: its name is not allowed, or it was cut and what
// is left is enough for one commit. What is behind a link is about another branch.
function isLink(file: Buffer): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    // Below a directory that may not be entered, which is reported itself, nothing is known to be one.
    return false;
  }
}

function storedCommit(repoPath: string, file: Buffer): string | null {
  const hex = access(file) === 'yes' && !isLink(file) ? /^\s*([0-9a-f]{7,64})/.exec(fs.readFileSync(file, 'latin1'))?.[1] : undefined;
  const answer = hex ? git(['rev-parse', '--verify', '--quiet', `${hex}^{commit}`], repoPath, true) : null;
  return answer?.status === 0 ? answer.stdout.trim() : null;
}

const LOGS = '/logs/';
const refOf = (common: string, log: Buffer) => log.subarray(Buffer.byteLength(common) + LOGS.length);

// The logs of branches that are not there: of the branches `wanted`, or of all. `known` are the full names of those that
// are there or are reported already, and `directories` are those of branches that may not be read, which are reported too.
function logsWithoutBranch(common: string, wanted: string[] | null, known: Buffer[], directories: Buffer[]): { files: Buffer[]; locked: Array<{ ref: string; file: Buffer }> } {
  const logOf = (ref: string | Buffer) => join(`${common}/logs`, ref);
  const all = wanted ? { files: wanted.map(logOf).filter((log) => access(log) !== 'missing'), locked: [] } : filesBelow(logOf('refs/heads'));
  const names = new Set(known.map(keyOf));
  const hidden = directories.map((directory) => `${keyOf(directory.subarray(Buffer.byteLength(common) + 1))}/`);
  const isNew = (log: Buffer) => {
    const name = keyOf(refOf(common, log));
    return !names.has(name) && !name.endsWith(LOCK) && !hidden.some((directory) => `${name}/`.startsWith(directory));
  };
  const others = all.files.filter(isNew);
  const identities = new Set(others.length === 0 ? [] : known.map((ref) => identityOf(logOf(ref))));
  return {
    files: others.filter((log) => access(log) === 'yes' && !identities.has(identityOf(log))),
    locked: [
      ...all.locked.filter(isNew).map((directory) => ({ ref: `${refOf(common, directory)}/`, file: directory })),
      ...others.filter((log) => access(log) === 'no').map((log) => ({ ref: refOf(common, log).toString(), file: log }))
    ]
  };
}

// Without this Git takes a commit for one that is there when it only has it in the file that `git gc` writes about commits.
const REV_LIST = ['-c', 'core.commitGraph=false', 'rev-list', '--ignore-missing'];

/**
 * Whether a mirror has a log of the branch `ref`, which is not there, that names commits no ref has, or that may not be
 * read.
 */
export function leavesCommits(mirror: string, ref: string): boolean {
  const log = join(mirror, 'logs', ref);
  if (access(log) !== 'yes') {
    return access(log) === 'no';
  }
  const at = ['--git-dir', mirror];
  const shas = commitsIn(readRefLog(log, commitDigits(undefined, at)));
  const lost = run('git', [...at, ...REV_LIST, '--max-count=1', '--stdin', '--not', '--all'], { allowFailure: true, input: shas.map((sha) => `${sha}\n`).join('') });
  return lost.status !== 0 || lost.stdout !== '';
}

// Whether Git can read a commit. For many it is asked once, unless it stops at one that is damaged.
function readable(repoPath: string, shas: string[]): (sha: string) => boolean {
  const args = [...REV_LIST, '--no-walk', '--stdin'];
  const result = shas.length === 0 ? null : run('git', args, { cwd: repoPath, allowFailure: true, input: shas.map((sha) => `${sha}\n`).join('') });
  if (result?.unanswered) {
    throw commandFailure('git', args, repoPath, result);
  }
  const known = new Map((result?.status === 0 ? result.stdout.split('\n') : []).map((sha) => [sha, true]));
  return (sha) => {
    const answer = known.get(sha) ?? (result?.status !== 0 && namesCommit(repoPath, sha));
    known.set(sha, answer);
    return answer;
  };
}

// Whether `sha` is certainly no commit that leads to `last`: Git can tell, and says no.
const isBeside = (repoPath: string, sha: string, last: string) => git(['-c', 'core.commitGraph=false', 'merge-base', '--is-ancestor', sha, last], repoPath, true).status === 1;

// For each of these lists of commits the first that Git can read and that is lost with its log: neither `refs`, options of
// `git rev-list` that stand for refs, nor `kept` reach it.
function lostCommits(repoPath: string, named: string[][], refs: string[], kept: string[]): Array<string | undefined> {
  const args = [...REV_LIST, '--not', ...refs, '--not', '--stdin'];
  // Null when Git stops, because one of them is damaged or a commit below is missing. It has not said then what is kept.
  const lostOf = (shas: string[]): Set<string> | null => {
    const result = run('git', args, { cwd: repoPath, allowFailure: true, input: [...shas, ...kept.map((one) => `^${one}`)].map((line) => `${line}\n`).join('') });
    if (result.unanswered) {
      throw commandFailure('git', args, repoPath, result);
    }
    return result.status === 0 ? new Set(result.stdout.split('\n')) : null;
  };
  const lost = lostOf(named.flat());
  return named.map((shas) => shas.find((sha) => (lost ? lost.has(sha) : namesCommit(repoPath, sha) && lostOf([sha])?.has(sha) !== false)));
}

/** The last commit of a damaged branch, to say what to do about it. */
interface Found {
  /** The commit to keep; null when it has to be looked for. */
  commit: string | null;
  /** What Git gives for a branch whose commit it cannot read. `listed`: that is there, but not by the name of the branch. */
  at?: string;
  listed?: boolean;
  /** Its file names the commit. */
  stored?: boolean;
  /** The branch has a log, which does not tell the commit for sure. `lastSeen` is the newest one in it that Git can read. */
  doubt?: boolean;
  lastSeen?: string | null;
}

// How to find the last commit of a branch when its log does not tell, or cannot be trusted. `git fsck` lists nothing when a
// branch is at an object that is corrupt.
function search({ doubt, lastSeen }: Found, checkout: string): string {
  const later = lastSeen ? `than ${lastSeen}, the last one in it that Git can read` : 'than those in it';
  return `${doubt ? `The end of its log is damaged or names a commit that Git cannot read, so there can be later commits ${later}. Look for them first: ` : ''}\`${checkout} fsck --no-reflogs\` lists commits that no branch has as dangling; when it stops at a corrupt loose object, move the file of that object out of the repository and run it again.`;
}

// The start of a command that writes the file of a branch: through a link it would change what that leads to, or fail. As
// an example it also goes for branches without a file.
const unlink = (file: Buffer) => (isLink(file) ? `rm -f ${wordOf(file)} && ` : '');

const isAllowed = (ref: Buffer, repoPath: string) => git(['check-ref-format', ref.toString('latin1')], repoPath, true).status === 0;

// What to do about a branch, whose full name is `ref`. `common` is the directory of the clone or of the shared mirror. The
// commands were all tried for each cause: `git branch -D`, `branch -f` and `fetch` each fail for one of them.
function advise(cause: Exclude<Cause, 'permission' | 'gone'>, ref: Buffer, found: Found, repoPath: string, common: string): string {
  const checkout = `git -C ${shellWord(repoPath)}`;
  const [word, file, log] = [wordOf(ref), join(common, ref), join(common, 'logs', ref)];
  const letGo = `${checkout} update-ref --no-deref -d ${word}`;
  if (cause === 'name') {
    return `the name is not UTF-8, and ${displayName()} cannot give it to Git. Rename the branch with \`${checkout} branch -m ${wordOf(ref.subarray(HEADS.length))} <new-name>\`, or, when nobody needs its commits, delete it with \`${letGo}\`.`;
  }
  const { commit, stored } = found;
  if (cause === 'file') {
    const loose = access(file) === 'yes';
    const all = loose ? `rm ${[file, ...(access(log) === 'yes' ? [log] : [])].map(wordOf).join(' ')}` : letGo;
    const write = `${unlink(file)}echo ${commit ?? '<commit>'} > ${wordOf(file)}`;
    return [
      `Git leaves it out, because what is stored for it is damaged or its name is not allowed${stored ? `, but the commit that it names, ${commit}, is there` : ''}.`,
      ...(commit ? (stored ? [] : [`The last commit in its log is ${commit}.`]) : [search(found, checkout)]),
      loose && isAllowed(ref, repoPath)
        ? `Write ${commit ? 'that' : 'the last one'} into its file with \`${write}\`, or, when nobody needs its commits, remove what is left with \`${all}\`.`
        : `Keep ${commit ? 'that' : 'what somebody needs'} in a new branch with \`${checkout} update-ref --no-deref ${HEADS}<new-name> ${commit ?? '<commit>'}\`${commit ? ', unless nobody needs it' : ''}, and only then remove what is stored with \`${all}\`.`
    ].join(' ');
  }
  const { at, listed } = found;
  return [
    ...(listed
      ? [`Git lists it at ${at}, but does not find it by its name, because its file is damaged. That can be an older commit.`]
      : [
          `it is at ${at}, which is missing, damaged or no commit.`,
          `Get that back if the remote, another checkout or a backup has it, for example with \`${checkout} fetch origin ${at}\`; when Git stops at a corrupt loose object, first move the file of that object out of the repository. Otherwise keep the commits before it.`
        ]),
    ...(commit ? [] : [search(found, checkout)]),
    `Set the branch to the last one that Git can read: \`${unlink(file)}${checkout} update-ref --no-deref ${word} ${commit ?? '<commit>'}\`.`,
    `When nobody needs any of them, delete the branch with \`${letGo}\`.`
  ].join(' ');
}

// The same for a branch that is gone, with the last commit in its log that nothing else has.
function adviseGone(ref: Buffer, found: Found, repoPath: string, common: string): string {
  const checkout = `git -C ${shellWord(repoPath)}`;
  const log = wordOf(join(common, 'logs', ref));
  const { commit } = found;
  const look = commit ? [] : [search(found, checkout)];
  // A program that synchronizes files can leave a copy of a log under a name that no branch can have.
  if (!isAllowed(ref, repoPath)) {
    return [
      'there is no such branch, but a log with that name has commits that nothing else has.', ...look,
      `Keep the last of them in a new branch with \`${checkout} update-ref --no-deref ${HEADS}<new-name> ${commit ?? '<commit>'}\`, unless nobody needs it, and then delete the log with \`rm ${log}\`.`
    ].join(' ');
  }
  const lock = join(common, Buffer.concat([ref, Buffer.from(LOCK)]));
  return [
    commit ? 'the branch is gone, but its log still names commits that nothing else has.' : 'the branch is gone, but its log is not.', ...look,
    ...(access(lock) === 'missing' ? [] : [`An interrupted Git left a lock, and no other can change the branch until that is removed: when none is running, do it with \`rm ${wordOf(lock)}\`.`]),
    `Make the branch again at the last of them with \`${unlink(join(common, ref))}${checkout} update-ref --no-deref ${wordOf(ref)} ${commit ?? '<commit>'}\`, or, when nobody needs them, delete the log with \`rm ${log}\`.`
  ].join(' ');
}

/**
 * How a branch that can be read has moved without Git. `before`: its log names a commit that is lost. `after`: it goes on
 * after where the branch is, with something that cannot be read. `leads`: the branch leads to another one. Of many branches
 * the first in this order gives the example for all: what is said for `after` deletes a log that can name lost commits, and
 * what is said for `leads` takes a branch away from commits of its own.
 */
type Move = 'before' | 'after' | 'leads';
const MOVES: Move[] = ['before', 'after', 'leads'];

// The same for a branch that is at `at`, and whose log says that it was elsewhere last.
function adviseMoved(ref: string, at: string, move: Move, found: Found, repoPath: string, common: string): string {
  const checkout = `git -C ${shellWord(repoPath)}`;
  const remove = `\`rm ${wordOf(join(common, 'logs', ref))}\``;
  const { commit, lastSeen } = found;
  const what = {
    before: `it is at ${at}, but its log says that it was at ${commit ?? lastSeen} before something other than Git changed it, and nothing else has that commit.`,
    after: `it is at ${at}, but its log goes on after that with something that cannot be read.`,
    leads: `it leads to another branch, at ${at}, and has a log of its own.`
  }[move];
  const keep = `Keep ${commit ? 'it' : 'the last one'} in a new branch with \`${checkout} update-ref --no-deref ${HEADS}<new-name> ${commit ?? '<commit>'}\``;
  const then = {
    before: `${keep}, or, when nobody needs it, delete the log with ${remove}.`,
    after: `${keep}, and only then delete the log with ${remove}, because its end stays damaged. When there is no later one, it is enough to delete the log.`,
    // What a branch only leads to is not lost when it is set to something else.
    leads: `Set the branch to the last one with \`${unlink(join(common, ref))}${checkout} update-ref --no-deref ${wordOf(Buffer.from(ref))} <commit>\`, or, when nobody needs it, delete the log with ${remove}.`
  }[move];
  return [what, ...(commit ? [] : [search(found, checkout)]), then].join(' ');
}

interface Moved {
  ref: string;
  at: string;
  /** Where its log says that it was, the newest first, without where it is. */
  before: Last[];
  /** It is where the last line of its log that can be read led, and something that cannot be read comes after that. */
  more: boolean;
  /** Its file became a link or a symbolic ref to another branch, and its log does not tell its last commit for sure. */
  leads: boolean;
  /** The newest commit in its log that is there. */
  newest: string | null;
}

// The branches among `refs`, which can be read, whose log says that they were elsewhere before they were lost or changed
// without Git: the last line of a log is where the branch is.
function movedBranches(repoPath: string, common: string, refs: string[], all: boolean): Moved[] {
  if (refs.length === 0) {
    return [];
  }
  const { stdout } = git(['for-each-ref', '--format=%(objectname) %(refname) %(symref)', ...(all ? ['refs/heads'] : refs)], repoPath, false, ENGLISH);
  const logOf = (ref: string, digits: number) => (access(join(common, 'logs', ref)) === 'yes' ? readRefLog(join(common, 'logs', ref), digits) : null);
  const doubted = stdout.split('\n').flatMap((line) => {
    const [at, ref, target] = line.split(' ') as [string, string, string];
    const log = refs.includes(ref) ? logOf(ref, at.length) : null;
    const parts = log && log.lines.length > 0 ? partsOf(log).reverse() : [];
    return parts.length === 0 || (parts.length === 1 && log!.whole && log!.lines.at(-1)!.pairs.at(-1)![1] === at) ? [] : [{ at, ref, target, log: log!, parts }];
  });
  const isThere = readable(repoPath, doubted.flatMap(({ log }) => commitsIn(log)));
  // What is committed through a symbolic ref is in the log of its branch as well, and that one can go on without it, get
  // another name or be followed by a new one.
  const others = doubted.some(({ target }) => target) ? filesBelow(join(common, 'logs', HEADS)).files.map((file) => ({ file, identity: identityOf(file) })) : [];
  const namedBeside = (ref: string, digits: number) => {
    const own = identityOf(join(common, 'logs', ref));
    return others.filter(({ identity }) => identity !== null && identity !== own).flatMap(({ file }) => commitsIn(readRefLog(file, digits)));
  };
  return doubted.map(({ at, ref, target, log, parts }) => {
    const ends = parts.map((part) => lastIn(part, null, isThere));
    const named = target ? namedBeside(ref, at.length) : [];
    const leads = (target !== '' || isLink(join(common, ref))) && !ends[0]!.sure;
    // Git writes the log first and the branch after that, but a power loss can take the end of the log alone. A branch at a
    // commit that its log does not have is newer than what is left of that, which can have been replaced since, unless it
    // comes before that in the history.
    const { commit: last, sure } = ends[0]!;
    const newer = last !== null && !sure && !leads && !commitsIn(log).includes(at) && isBeside(repoPath, at, last);
    const before = ends.slice(newer ? 1 : 0).filter(({ commit }) => commit !== null && commit !== at && !named.includes(commit));
    return { ref, at, before, more: log.last?.sha === at && log.last.more, leads, newest: last };
  }).filter(({ before, more, leads }) => before.length > 0 || more || leads);
}

/**
 * What the unpushed check left out although it is there, with `revisions` its result: branches whose commit is missing or
 * damaged, whose own file is damaged, whose name is damaged or not UTF-8, or which may not be read. Git deletes the log of
 * a branch with the branch, so a log without one is what is left of a branch that was lost, and counts when it names
 * commits that nothing else has or is damaged. A branch that can be read counts when its log says that it was at such a
 * commit, and Git did not take it away from there. A branch that does not exist and has no such log, such as a task branch
 * that was deleted, a new branch without a commit or a symbolic ref to a branch that is gone, holds nothing and is not among
 * them. In a worktree only the task branch and the checked-out one count.
 */
export function unreadableBranches(repoPath: string, { tips, exclusions, without, branches }: UnpushedRevisions): UnreadableBranch[] {
  const wanted = [...new Set(without.map((revision) => (revision === 'HEAD' ? checkedOut(repoPath) : revision)))];
  const healthy = tips.filter((tip) => tip.startsWith(HEADS));
  if (!branches && wanted.length === 0 && healthy.length === 0) {
    return [];
  }
  const args = branches?.args ?? ['for-each-ref', '--format=%(refname)', ...wanted];
  const { stdout, stderr } = branches?.result ?? (wanted.length === 0 ? { stdout: '', stderr: '' } : git(args, repoPath, false, ENGLISH));
  const listed = [...new Set(stdout.split('\n').filter(Boolean))];
  const ignored = [...new Set(ignoredBranches(stderr))].filter((ref) => branches || wanted.includes(ref));
  const common = path.resolve(repoPath, git(['rev-parse', '--git-common-dir'], repoPath).stdout.trim());

  // The text has lost the bytes that are not UTF-8, and two names can have become one, so Git is asked for the bytes then.
  const odd = [...listed, ...ignored].some((ref) => ref.includes('\uFFFD'));
  const raw = odd ? run('git', ['for-each-ref', '--format=%(objectname) %(refname)', ...args.slice(2)], { cwd: repoPath, env: ENGLISH, encoding: 'latin1' }) : null;
  const commitOf = new Map(raw?.stdout.split('\n').map((line) => [line.slice(line.indexOf(' ') + 1), line.slice(0, line.indexOf(' '))]));
  const bytesOf = (ref: string, from: string[]): Buffer[] => {
    const same = from.map((one) => Buffer.from(one, 'latin1')).filter((one) => one.toString() === ref);
    if (raw && same.length === 0) {
      throw blockingError(`The branches of ${repoPath} changed while they were read.`, 'Run the command again.');
    }
    return raw ? same : [Buffer.from(ref)];
  };
  const there = listed.flatMap((ref) => bytesOf(ref, [...commitOf.keys()]).map((bytes) => ({ ref, bytes })));
  const skipped = ignored.flatMap((ref) => bytesOf(ref, ignoredBranches(raw?.stderr ?? '')).map((bytes) => {
    const file = join(common, bytes);
    return { ref, bytes, file, stored: storedCommit(repoPath, file) };
  }));
  const directories = branches ? filesBelow(join(common, 'refs', 'heads')).locked : [];
  const hidden = branches ? [] : wanted.filter((ref) => !listed.includes(ref) && !ignored.includes(ref) && access(join(common, ref)) === 'no');

  const add = (cause: Cause, ref: string, command: string[], status: number, said: string, advice: () => string, { commit, lastSeen = null }: Found = { commit: null }): UnreadableBranch =>
    ({ report: { branch: ref.slice(HEADS.length) || ref, cause, commit, lastSeen, command: `git ${command.join(' ')}`, status, stderr: said }, advice });
  // Git says nothing about these.
  const locked = (ref: string, file: Buffer) => add('permission', ref, args, 0, '', () => unlock(file));
  const known = [...[...there, ...skipped].map(({ bytes }) => bytes), ...hidden.map((ref) => Buffer.from(ref))];
  const orphans = logsWithoutBranch(common, branches ? null : wanted, known, directories);

  // Git shows the log of none of these. What it says of all their commits is asked for once.
  const unnamed = there.filter(({ ref, bytes }) => isUtf8(bytes) && wanted.includes(ref));
  const logOf = (bytes: Buffer) => join(common, 'logs', bytes);
  const files = [...[...unnamed, ...skipped].map(({ bytes }) => logOf(bytes)).filter((log) => access(log) === 'yes'), ...orphans.files];
  const digits = files.length === 0 ? 0 : commitDigits(repoPath);
  const logs = new Map(files.map((log) => [keyOf(log), readRefLog(log, digits)]));
  const values = unnamed.length === 0 ? '' : git(['for-each-ref', '--format=%(refname) %(objectname)', ...unnamed.map(({ ref }) => ref)], repoPath, false, ENGLISH).stdout;
  const valueOf = new Map(values.split('\n').map((line) => line.split(' ') as [string, string]));
  const isThere = readable(repoPath, [...valueOf.values(), ...[...logs.values()].flatMap(commitsIn)].filter(Boolean));
  const foundIn = (log: Buffer, tip: string | null = null): Found => {
    const listed = tip !== null && isThere(tip);
    const content = logs.get(keyOf(log));
    if (!content) return { commit: listed ? tip : null, listed };
    const { commit, sure } = lastIn(content, listed ? null : tip, isThere);
    if (listed) return sure ? { commit, listed } : { commit: null, doubt: true, lastSeen: commit && commitsIn(content).includes(tip) ? commit : tip, listed };
    return sure ? { commit } : { commit: null, doubt: true, lastSeen: commit };
  };

  const found = [
    ...there.filter(({ ref, bytes }) => !isUtf8(bytes) || wanted.includes(ref)).map(({ ref, bytes }) => {
      const verify = ['rev-parse', '--verify', `${ref}^{commit}`];
      const answer = git(verify, repoPath, true);
      const cause = isUtf8(bytes) ? 'commit' : 'name';
      const at = valueOf.get(ref)!;
      const last = cause === 'name' ? { commit: null } : { ...foundIn(logOf(bytes), at), at };
      return add(cause, ref, verify, answer.status, answer.stderr, () => advise(cause, bytes, last, repoPath, common), last);
    }),
    ...skipped.map(({ ref, bytes, file, stored }) => {
      const said = stderr.split('\n').filter((line) => line.endsWith(` ${ref}`)).join('\n');
      if (access(file) === 'no') return add('permission', ref, args, 0, said, () => unlock(file));
      const last = stored ? { commit: stored, stored: true } : foundIn(logOf(bytes));
      return add('file', ref, args, 0, said, () => advise('file', bytes, last, repoPath, common), last);
    }),
    ...directories.map((directory) => locked(`${directory.subarray(Buffer.byteLength(common) + 1)}/`, directory)),
    ...hidden.map((ref) => locked(ref, join(common, ref)))
  ];

  // The other branches of a worktree's mirror stay, and a clone has them all in `tips`.
  const refs = branches ? ['--remotes'] : ['--remotes', '--branches'];
  const moved = movedBranches(repoPath, common, healthy, branches !== null);
  const named = [...orphans.files.map((log) => commitsIn(logs.get(keyOf(log))!)), ...moved.map(({ before }) => before.map(({ commit }) => commit!))];
  // Nor is a commit lost that a branch above still names.
  const kept = named.length === 0 ? [] : [
    ...tips,
    ...exclusions.filter((revision) => revision !== '--remotes'),
    ...there.filter(({ bytes }) => !isUtf8(bytes)).map(({ bytes }) => commitOf.get(keyOf(bytes))!).filter((sha) => namesCommit(repoPath, sha)),
    ...skipped.flatMap(({ stored }) => stored ?? [])
  ];
  const lost = named.length === 0 ? [] : lostCommits(repoPath, named, refs, kept);
  const others = [
    ...found,
    ...orphans.locked.map(({ ref, file }) => locked(ref, file)),
    ...orphans.files.flatMap((log, index) => {
      const [ref, last, commit] = [refOf(common, log), foundIn(log), lost[index]];
      // A log that is damaged at its end counts as well when nothing that it names is lost, unless it is another file.
      const doubt = !last.commit && logs.get(keyOf(log))!.lines.length > 0 && isAllowed(ref, repoPath);
      if (!commit && !doubt) return [];
      const what = last.commit ? { commit: commit! } : last;
      return [add('gone', ref.toString(), args, 0, '', () => adviseGone(ref, what, repoPath, common), what)];
    })
  ];
  // A branch whose file is a link comes first, and is the example for many then. What is said for it holds for the others as
  // well, but not the other way round: that would write the branch that it leads to. That one is mended after it.
  const linked = ({ report }: UnreadableBranch) => Number(isLink(join(common, HEADS + report.branch)));
  return [
    ...others.sort((one, other) => linked(other) - linked(one)),
    ...moved.flatMap(({ ref, at, before, more, leads, newest }, index) => {
      const commit = lost[orphans.files.length + index] ?? null;
      if (!commit && !more && !leads) return [];
      const move: Move = leads ? 'leads' : commit ? 'before' : 'after';
      const sure = move === 'before' && !more && before.find((one) => one.commit === commit)!.sure;
      const what: Found = sure ? { commit } : { commit: null, doubt: true, lastSeen: commit ?? (move === 'after' ? newest : null) };
      return [{ move, one: add('moved', ref, args, 0, '', () => adviseMoved(ref, at, move, what, repoPath, common), what) }];
    }).sort((one, other) => MOVES.indexOf(one.move) - MOVES.indexOf(other.move)).map(({ one }) => one)
  ];
}

// The commands for one branch take about a kilobyte, and a lost pack can damage hundreds of branches at once. Up to this
// many branches get their own; of more, only the first of each cause does.
const EACH = 2;
// These examples are together at most this many characters long, however long the paths are. The first is always there.
const ROOM = 3700;
// From this many on it is worth looking for one thing that damaged them all.
const MANY = 5;
const CAUSES: Cause[] = ['commit', 'file', 'gone', 'moved', 'permission', 'name'];

/**
 * What is wrong with the branches of the repo `name` and what to do. `consequence` gets `it holds` or `they hold`, and
 * `list` says where all of them are, because the hint names only examples when there are more than two.
 */
export function unreadableBranchesHint(name: string, repoPath: string, branches: UnreadableBranch[], consequence: (they: string) => string, list: string): string {
  const advised = ({ report, advice }: UnreadableBranch) => `${report.branch}: ${advice()}`;
  const again = 'Then run the command again.';
  if (branches.length <= EACH) {
    const one = branches.length === 1;
    const names = branches.map(({ report }) => report.branch).join(', ');
    return [`The commits of ${one ? 'branch' : 'branches'} ${names} of ${name} cannot be read.`, consequence(one ? 'it holds' : 'they hold'), ...branches.map(advised), again].join(' ');
  }
  // A branch whose commit is known needs other commands than one whose commit has to be looked for.
  const kinds = CAUSES.flatMap((cause) => [true, false].map((known) => ({
    label: known || ['permission', 'name'].includes(cause) ? cause : `${cause}, commit not known`,
    all: branches.filter(({ report }) => report.cause === cause && (report.commit !== null) === known)
  }))).filter(({ all }) => all.length > 0);
  const hint = [`The commits of ${branches.length} branches of ${name} cannot be read.`, consequence('they hold')];
  // A name that is not UTF-8 is no damage. For branches that are gone or moved a backup is no help: its refs can be older
  // than the logs here, and nothing would show then that later commits are lost.
  if (branches.filter(({ report }) => !['gone', 'moved', 'name'].includes(report.cause)).length >= MANY) {
    hint.push('So many at once usually come from one thing, such as a pack that is gone, a copy that is not complete or wrong permissions. Look for that first: bringing back missing objects from a backup or another checkout is less work than mending each branch.');
  }
  const later: string[] = [];
  let length = 0;
  for (const { label, all } of kinds) {
    const example = `Cause ${label} (${all.length} of ${branches.length}), for example ${advised(all[0]!)}`;
    if (length > 0 && length + example.length > ROOM) {
      later.push(`${label} (${all.length} of ${branches.length})`);
    } else {
      length += example.length;
      hint.push(example);
    }
  }
  if (later.length > 0) {
    hint.push(`The commands for cause ${later.join(', ')} come when these branches are mended and the command is run again.`);
  }
  const known = branches.some(({ report }) => report.commit !== null || report.lastSeen !== null);
  hint.push(`All ${branches.length} are in ${list}, each with its cause${known ? ' and its commit, or lastSeen when the commit is not known for sure' : ''}: do for every branch what the example with the same cause says${known ? ', with the commit of that branch and not the one of the example' : ''}.`);
  if (branches.filter(({ report }) => report.cause === 'commit').length > 1) {
    hint.push(`\`git -C ${shellWord(repoPath)} rev-parse refs/heads/<branch>\` gives the commit that another one is at.`);
  }
  return [...hint, again].join(' ');
}

/** `revisions`, for a bundle that has to hold all of them: throws when a branch has become unreadable since the plan. */
export function requireReadable(name: string, repoPath: string, revisions: UnpushedRevisions): UnpushedRevisions {
  const branches = unreadableBranches(repoPath, revisions);
  if (branches.length > 0) {
    throw blockingError('A branch became unreadable before its commits were saved.', unreadableBranchesHint(name, repoPath, branches, () => 'The checkout was not removed.', 'details.branches'), {
      repo: name,
      branches: branches.map((branch) => branch.report)
    });
  }
  return revisions;
}
