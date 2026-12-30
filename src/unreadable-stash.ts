import fs from 'node:fs';
import path from 'node:path';
import { blockingError } from './errors.js';
import { commitDigits, linePattern, writtenPattern } from './ref-log.js';
import { ENGLISH, listStashEntries, namesCommit, type StashList } from './repo-reclaim.js';
import { commandFailure, git, run, shellWord, type RunResult } from './shell.js';
import { access, gitDirectory, ignoredRefs, unlock, unreadableHint, type Unreadable } from './unreadable.js';

// Stash entries that are there and that Git does not list, or lists although they are not complete. `git stash list`
// often succeeds and leaves them out without a word, and `end` and `remove-repo` delete a standalone clone with its stash.
//
// The entries of a stash are the lines of its log, and `refs/stash` names the last. It is read completely when Git can have
// written every line, each names the one before it, the log has every entry that a line names, the ref names the last, and
// each entry has its commit and everything that was new in it. A stash that was never there, or was cleared, has neither
// file, and entries that expired have no line any more: they are the oldest, so only the first line can name one that is
// not in the log.
//
// What the commands say must hold when somebody stops after any of them, or when one fails, also in the middle of a line of
// several or of a loop: a damaged line is what makes this refuse the clone, so it is taken out last, after everything that it
// stood for was stored again. Git never writes an empty line, and skips it: when no line is damaged, or something else shows
// that others can be missing and will not after a command, the first command leaves such a line.

/**
 * `file`: `refs/stash` is damaged, gone or at an entry that is not the last one of the log. `log`: the log is gone or
 * damaged, or lacks an entry. `permission`: one of the two may not be read. `commit`: the commit of an entry is missing or
 * damaged. `content`: something that the commit needs is.
 */
type Cause = 'file' | 'log' | 'permission' | 'commit' | 'content';

/** What is wrong, for the plan. */
export interface UnreadableStashPart {
  /** `refs/stash` or `logs/refs/stash`, whose damage is about all entries, or one entry, such as `stash@{1}`. */
  entry: string;
  cause: Cause;
  /** Of the entry, or of the newest one; null when it is not known. */
  commit: string | null;
  message: string | null;
  /** The Git command that does not show the entry, or fails for it, and what it said. */
  command: string;
  status: number;
  stderr: string;
}

export interface UnreadableStash {
  report: {
    /** How many entries Git lists. */
    listed: number;
    /** How many the log has or names; null when that is not known. */
    logged: number | null;
    entries: UnreadableStashPart[];
  };
  items: Unreadable[];
}

const STASH = 'refs/stash';
const LOG = 'logs/refs/stash';
const PACKED = 'packed-refs';
// The most commits that the hint names in one command.
const NAMED = 10;

// Everything that is new in the entries since the commits they were made on: the index, the files and the untracked files.
// Of a partial clone it is fine when something is missing that the remote has.
const NEW_IN = ['rev-list', '--objects', '--quiet', '--missing=allow-promisor', '--stdin'];

function readContent(repoPath: string, shas: string[]): RunResult {
  const result = run('git', NEW_IN, { cwd: repoPath, allowFailure: true, env: ENGLISH, input: shas.map((sha) => `${sha}\n^${sha}^1\n`).join('') });
  if (result.unanswered) {
    throw commandFailure('git', NEW_IN, repoPath, result);
  }
  return result;
}

/** A line of the log that Git could have written, whatever is around it. */
interface Entry {
  /** The first column, which is the commit of the entry before this one. */
  before: string;
  sha: string;
  message: string;
}

interface Stash {
  repoPath: string;
  list: StashList;
  /** The directory of the clone's repository. */
  common: string;
  /** Whether refs and their logs are files; with the reftable format they are not. */
  files: boolean;
  /** The length of the name of a commit. */
  digits: number;
  /** The commit that `refs/stash` names; empty when Git gives none. */
  at: string;
  /** What Git said of a damaged `refs/stash`, with the command that said it. */
  damage: { command: string; stderr: string } | null;
  /** What is in the log, a character for each byte. */
  text: string;
  /** The oldest entry first. Without files, what Git lists. */
  entries: Entry[];
}

/** What is wrong with the stash of a clone, or null when `list`, the result of `git stash list`, has all of it. */
export function unreadableStash(repoPath: string, list: StashList): UnreadableStash | null {
  // The pattern stands for the refs in a directory of this name as well.
  const args = ['for-each-ref', '--format=%(refname) %(objectname)', STASH];
  const { stdout, stderr } = git(args, repoPath, false, ENGLISH);
  const common = gitDirectory(repoPath);
  const digits = commitDigits(repoPath);
  const files = !fs.existsSync(path.join(common, 'reftable'));
  if (!files && list.error) {
    return null;
  }
  const file = path.join(common, LOG);
  const text = files && access(file) === 'yes' ? fs.readFileSync(file, 'latin1') : '';
  const stash: Stash = {
    repoPath, list, common, files, digits, text,
    // Where a file grew and its content was never written there are NULs. The hint takes them out, so a line can be behind them.
    entries: files
      ? text.split(/[\0\n]/).flatMap((line) => entryOf(line, digits) ?? [])
      : list.entries.map(({ sha, message }, index) => ({ before: list.entries[index + 1]?.sha ?? '', sha, message })).reverse(),
    at: stdout.split('\n').find((line) => line.startsWith(`${STASH} `))?.slice(STASH.length + 1) ?? '',
    damage: ignoredRefs(stderr).includes(STASH) ? { command: `git ${args.join(' ')}`, stderr } : null
  };
  // Damage to one of the two files is about all entries, and has to be mended before anything else can be.
  return unreadableFiles(stash) ?? unreadableEntries(stash);
}

// What a line of the log says, when Git can have written it as it is. Git reads more than that.
function entryOf(line: string, digits: number): Entry | null {
  const written = new RegExp(`^${writtenPattern(digits)}(?:[ \\t]|$)(.*)$`, 's').exec(line);
  return !written || line.includes('\0') ? null : {
    before: line.slice(0, digits).toLowerCase(), sha: line.slice(digits + 1, 2 * digits + 1).toLowerCase(), message: Buffer.from(written[1]!, 'latin1').toString()
  };
}

// Whether there is nothing in such a line of another one: a commit where the person is, or behind that another time or the
// commit of this line, with which the next one begins. The message can name any other.
function isAlone(line: string, digits: number): boolean {
  const [person, message, ...more] = line.slice(2 * digits + 1).toLowerCase().split(/> [1-9][0-9]* [-+][0-9]{4}/);
  return more.length === 0 && !new RegExp(`[0-9a-f]{${digits}}`).test(person!) && !message!.includes(line.slice(digits + 1, 2 * digits + 2).toLowerCase());
}

// The commits that a line tells of. Where two ran together, both ends of what looks like a longer name can be one.
function namedBy(line: string, digits: number): string[] {
  const entry = entryOf(line, digits);
  return entry && isAlone(line, digits)
    ? [entry.before, entry.sha]
    : [...line.toLowerCase().matchAll(new RegExp(`[0-9a-f]{${digits},}`, 'g'))].flatMap(([run]) => [run.slice(0, digits), run.slice(-digits)]);
}

// How long the line is that Git writes when an entry is stored: it has the person and the time of the commit, and its message.
function lengthOf(repoPath: string, sha: string): number {
  const commit = /^[0-9a-f]+$/.test(sha) ? git(['cat-file', 'commit', sha], repoPath, true).stdout : '';
  const [, person, message] = /^committer (.*)$[^]*?\n\n([^]*)$/m.exec(commit) ?? [];
  return person === undefined ? -1 : Buffer.byteLength(`${sha} ${sha} ${person}\t${message!.replace(/\s+/g, ' ').trim()}`);
}

// Whether the log proves that it has or names every entry: one damaged place can have held many, and of lines that are gone
// together only the last is named by the next. Each line has to lead to the one that the next begins with, and the last to
// `at`. When a line is damaged, it has to be as long as that entry says and to have both columns, or to be the first and
// nothing but NULs. That whole lines are gone at the start is not shown by anything: those that expired are.
function isComplete(repoPath: string, lines: string[], digits: number, at: string): boolean {
  // The end of a line can have become a NUL as well.
  const [, first, second] = /^(\0*)\0([^\0]+)$/.exec(lines[0]!) ?? [];
  const all = first === undefined ? lines : [first, second!, ...lines.slice(1)];
  const columns = new RegExp(`^[0-9a-f]{${digits}} `, 'i');
  return all.every((line, index) => {
    const sha = line.slice(digits + 1, 2 * digits + 1).toLowerCase();
    const next = index < all.length - 1 ? all[index + 1]!.slice(0, digits).toLowerCase() : at;
    return entryOf(line, digits)
      ? isAlone(line, digits) && sha === next
      : ((columns.test(line) && sha === next) || (index === 0 && /^\0*$/.test(line))) && line.length === lengthOf(repoPath, next);
  });
}

function unreadableFiles({ repoPath, list, common, files, digits, at, damage, text, entries }: Stash): UnreadableStash | null {
  const [ref, log] = [path.join(common, STASH), path.join(common, LOG)];
  const { command, stderr } = damage ?? { command: 'git stash list', stderr: '' };
  const report = (entry: string, cause: Cause, commits: Array<string | null>, logged: number | null, advice: () => string): UnreadableStash => ({
    report: { listed: list.entries.length, logged, entries: commits.map((commit) => ({ entry, cause, commit, message: null, command, status: 0, stderr })) },
    items: [{ name: entry, cause, advice: () => advice().replace(/^(?:The|A) /, (word) => word.toLowerCase()) }]
  });
  for (const [name, file] of files ? [[STASH, ref], [LOG, log]] as const : []) {
    if (access(file) === 'no') {
      return report(name, 'permission', [at || null], null, () => unlock(Buffer.from(file)));
    }
  }
  if (at === '' && !damage && text === '' && entries.length === 0) {
    return null;
  }

  // Git skips a line without an end.
  const ended = text === '' || text.endsWith('\n');
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  const damaged = lines.filter((line) => !entryOf(line, digits)).length;
  const has = new Set(entries.map(({ sha }) => sha));
  const newest = entries.at(-1)?.sha;
  // An entry has a second parent, its index. Git stores no other commit.
  const isEntry = (sha: string) => namesCommit(repoPath, `${sha}^2`);
  const missing = (shas: string[]) => [...new Set(shas)].filter((sha) => !has.has(sha) && isEntry(sha));
  // What the first line names as the one before it can have expired.
  const oldest = new RegExp(`^[0-9a-f]{${digits}}(?= )`, 'i').exec(lines[0] ?? '')?.[0].toLowerCase() ?? '';
  // Git goes back to what the file of all refs has when the one of this ref is removed, and does not list it as dangling. When
  // the log has entries, that can be one that was dropped.
  const packed = path.join(common, PACKED);
  const latest = at || (newest === undefined && access(packed) === 'yes' ? new RegExp(`^(\\S+) ${STASH}$`, 'm').exec(fs.readFileSync(packed, 'utf8'))?.[1] ?? '' : '');
  const named = [...lines.flatMap((line) => namedBy(line, digits)).filter((sha) => sha !== oldest), ...(latest ? [latest] : [])];
  // Where a line does not name the one before it, either the lines between the two are gone or `refs/stash` was. When the entry
  // that it names has a line after that, it was stored again.
  const gaps = entries.slice(1).map(({ before }) => before).filter((before, index) => before !== entries[index]!.sha && !entries.slice(index + 1).some(({ sha }) => sha === before));
  if (at !== '' && at === newest && damaged === 0 && ended && gaps.length === 0 && missing(named).length === 0) {
    return null;
  }
  // Before anything else, the end of the log and the ref have to be such that Git can store an entry. Neither proves then that
  // nothing came after the last line, and a log without any line that Git reads proves nothing at all.
  const unready = newest === undefined || at === '' || !ended;
  const complete = !unready && isComplete(repoPath, lines, digits, at);
  // When more can be missing, the one before the first line can be one of them, and is stored again as well.
  const lost = missing(complete ? named : [oldest, ...named]);
  const open = gaps.some((sha) => !lost.includes(sha));
  // The ref names an entry that is not the last one, as after a power loss when the file of all refs still had it.
  const behind = has.has(at) && at !== newest;

  const [refWord, logWord, checkout] = [shellWord(ref), shellWord(log), `git -C ${shellWord(repoPath)}`];
  const store = `${checkout} stash store -m`;
  const isKind = (file: string, kind: 'isDirectory' | 'isSymbolicLink') => fs.lstatSync(file, { throwIfNoEntry: false })?.[kind]() === true;
  // `rm` does not remove a directory, and whatever is in it should be looked at.
  const move = (file: string) => `mv ${shellWord(file)} ${shellWord(`${common}/${path.relative(common, file).replaceAll('/', '-')}.old`)}`;
  const away = (file: string) => isKind(file, 'isDirectory') ? move(file) : `rm -f ${shellWord(file)}`;
  const write = (line: string, file: string) => `${isKind(file, 'isDirectory') || isKind(file, 'isSymbolicLink') ? `${away(file)} && ` : ''}echo${line} > ${shellWord(file)}`;
  const drop = `${checkout} update-ref --no-deref -d ${STASH}`;
  // The first command of the hint can have moved a directory away already.
  const forget = at === ''
    ? [...[ref, log].filter((file) => isKind(file, 'isDirectory')).map((file) => `[ ! -d ${shellWord(file)} ] || ${move(file)}`), `rm -f ${refWord} ${logWord}`].join(' && ')
    : drop;
  // Without `--no-reflogs`, Git does not list what a line of the log still names in its first column.
  const search = `\`${checkout} fsck --no-reflogs\` lists every commit that no ref names as dangling, also entries that are not missing and other old commits. Compare it with \`${checkout} stash list --format='%H %gs'\`: only what that does not have can be missing, and \`${checkout} show --no-patch <commit>\` tells what it is. Store again what somebody needs with \`${store} <message> <commit>\`${lost.length > 0 && newest !== undefined ? ', but not what the next command stores' : ''}.`;
  // The one that the ref names comes last, and has to be among them: nothing else names it.
  const again = lost.length > NAMED ? [...lost.slice(0, NAMED - 1), lost.at(-1)!] : lost;
  // The loop ends with the first that fails: what comes after it would take away what still names that one.
  const storing = again.length === 1 ? `${store} recovered ${again[0]}` : `(for commit in ${again.join(' ')}; do ${store} recovered $commit || exit; done)`;
  const point = write(` ${newest}`, ref);
  // Git stores nothing that the ref names already. Both in one command, because the ref does not name it any more after the first.
  const pointed = newest === undefined || at === '' || at === newest;
  // Whatever Git stores goes into the ref that this one leads to, which can be a branch.
  const leadsTo = at === '' || newest === undefined ? '' : git(['symbolic-ref', '--quiet', STASH], repoPath, true).stdout.trim();
  const blank = lines.filter((line) => line === '').length;
  // One command writes both, because the log can look whole once its last line has an end.
  const mark = text === '' ? `${fs.existsSync(path.dirname(log)) ? '' : `mkdir -p ${shellWord(path.dirname(log))} && `}${write('', log)}` : ended ? `echo >> ${logWord}` : `printf '\\n\\n' >> ${logWord}`;
  const marked = 'This leaves an empty line in the log, for which the clone is refused until the last step.';
  // Without a damaged line, one entry that is stored again can make the log look whole while others are missing. And when the
  // ref names another entry than the last one, only that tells of what came after the last line.
  const marks = !unready && blank === 0 && (damaged === 0 || !pointed);
  const cut = lost.length > NAMED ? [`These are ${NAMED} of ${lost.length}: the command names the others when it is run again.`] : [];
  const mend = [
    ...(leadsTo ? [`${STASH} is a symbolic ref to ${leadsTo}, which would move when an entry is stored. Give it the same commit without that ref first, with \`${write(` ${at}`, ref)}\`.`] : []),
    ...(complete ? [] : [`There can be more entries that the log does not tell of. Look for them before you go on, because nothing shows in the end that they are missing: ${search}`]),
    ...(lost.length > 0 && newest !== undefined
      ? [pointed ? `Store again what it lacks with \`${storing}\`.` : `Name the newest entry that the log has, and store again what it lacks, with \`${point} && ${storing}\`.`]
      : pointed ? [] : [`Name the newest entry that the log has with \`${point}\`.`]),
    ...(newest === undefined ? [] : cut),
    ...(lost.length <= NAMED
      ? [`Take the damaged and empty lines out last with \`LC_ALL=C tr '\\000' '\\n' < ${logWord} | LC_ALL=C grep -aE '^${writtenPattern(digits)}([[:blank:]]|$)' > ${shellWord(`${log}.new`)} && mv ${shellWord(`${log}.new`)} ${logWord} || { rm -f ${shellWord(`${log}.new`)}; false; }\`.${newest === undefined && lost.length === 0 ? ' When nothing was found, no line is left and it fails: then delete the stash with the next command.' : ''}`]
      : []),
    ...(open && lost.length <= NAMED
      ? [`Then let each line of the log name the one before it again, which is what shows that some can be gone: \`${checkout} reflog expire --rewrite --expire=never --expire-unreachable=never ${STASH}\`.`]
      : [])
  ];
  const logged = Math.max(lines.length - blank, entries.length + lost.length);

  if (newest === undefined) {
    // Git stores nothing that the ref names already, and goes back to what the file of all refs has when the one of this ref is
    // removed. So the ref is set to a commit that is no entry, but a part of the last one, and nothing has to be deleted.
    const ready = lost.length > 0 ? `${write(` ${git(['rev-parse', `${lost.at(-1)}^2`], repoPath).stdout.trim()}`, ref)} && ${storing}` : at === '' ? away(ref) : write(` ${at}`, ref);
    return report(LOG, 'log', lost.length > 0 ? lost : [at || null], lost.some((sha) => sha !== latest) ? logged : null, () => [
      `the log of the stash is ${isKind(log, 'isDirectory') ? 'a directory' : 'gone, empty or damaged'}, so Git lists no entry.${at ? ` ${STASH} still names the newest one, ${at}.` : lost.includes(latest) ? ` ${PACKED} still names one, ${latest}.` : ''}`,
      `${lost.length > 0 ? 'Store again what is known' : 'Make the stash ready for what is found'} with \`${mark} && ${ready}\`. ${marked}`,
      ...cut,
      ...mend,
      `When nobody needs any of them, it is enough to delete what is left with \`${forget}\`.`
    ].join(' '));
  }

  const broken = [
    ...(damaged > blank ? [`${damaged - blank} of the ${lines.length - blank} lines of the log are damaged, and Git leaves out ${lines.some((line) => !entryOf(line, digits) && new RegExp(`^${linePattern(digits)}`).test(line)) ? 'what it cannot read there' : 'their entries'}.`] : []),
    ...(blank > 0 ? ['The log has an empty line, which Git never writes: entries that are gone were there, or a step of this hint left it.'] : []),
    ...(ended ? [] : ['The last line of the log has no end, so Git leaves it out and would write the next entry into the same line.']),
    ...(open ? ['A line of the log does not name the one before it, so lines between the two can be gone.'] : []),
    ...(damaged === 0 && lost.some((sha) => sha !== at) ? ['The log lacks entries that its own lines name, so Git leaves them out.'] : []),
    ...(at !== '' && !has.has(at) ? [`The log lacks the entry that ${STASH} names as the newest, so Git leaves it out.`] : [])
  ];
  return report(at === '' || behind ? STASH : LOG, at === '' || behind ? 'file' : 'log', lost.length > 0 ? lost : [at !== '' && !has.has(at) ? at : newest], logged, () => [
    ...(behind ? [`it names ${at}, but the last entry in the log is ${newest}.`] : []),
    ...(at === ''
      ? [
          `it names the newest entry and is ${isKind(ref, 'isDirectory') ? 'a directory' : 'damaged or gone'}, so Git lists no entry. The log still has ${entries.length === 1 ? 'the entry' : `all ${entries.length}`}: \`cat ${logWord}\` shows them, the newest last and the commit of each in the second column.`
        ]
      : []),
    ...broken,
    ...(unready || marks ? [`${at === '' ? `Name the newest one again with \`${mark} && ${point}\`` : `${ended ? 'First mark the log' : 'End that line'} with \`${mark}\``}. ${marked}`] : []),
    ...mend,
    // An entry that was taken out by hand leaves the same trace. `git stash drop` leaves none.
    ...(damaged === 0 && ended && lost.some((sha) => sha !== at) ? [`When nobody needs it, because somebody took it out on purpose with git reflog delete, store it all the same and delete it after the last step with \`${checkout} stash drop\`.`] : []),
    `When nobody needs ${at === '' ? 'them, delete both files' : 'any entry, delete the stash'} with \`${forget}\`.`
  ].join(' '));
}

// Every line of the log is an entry here, and Git counts them from the newest.
function unreadableEntries({ repoPath, list, common, entries: all }: Stash): UnreadableStash | null {
  const checkout = `git -C ${shellWord(repoPath)}`;
  const listed = new Set(list.entries.map(({ sha }) => sha));
  const entries = all.map(({ sha, message }, index) => ({ name: `stash@{${all.length - 1 - index}}`, commit: sha, message }));
  const gone = new Set(entries.filter(({ commit }) => !listed.has(commit) && !namesCommit(repoPath, commit)));
  const there = entries.filter((entry) => !gone.has(entry));
  const complete = there.length === 0 || readContent(repoPath, there.map(({ commit }) => commit)).status === 0;
  const parts = entries.flatMap((entry): Array<[UnreadableStashPart, string]> => {
    const { name, commit, message } = entry;
    const back = `Nothing of a stash is ever pushed, so only a backup or another copy of this clone has it: \`cp -Rn <backup>/objects/. ${shellWord(`${common}/objects/`)}\` brings back what is missing. When Git stops at a corrupt loose object, first move the file of that object out of the repository.`;
    const take = `When nobody needs it, take it out of the stash with \`${checkout} reflog delete --updateref --rewrite 'refs/${name}'\`.`;
    const part = (cause: Cause, command: string[], { status, stderr: said }: RunResult): UnreadableStashPart => ({ entry: name, cause, commit, message, command: `git ${command.join(' ')}`, status, stderr: said });
    if (gone.has(entry)) {
      const verify = ['rev-parse', '--verify', `${commit}^{commit}`];
      return [[part('commit', verify, git(verify, repoPath, true, ENGLISH)), `its commit ${commit} is missing or damaged, so Git leaves it out or lists nothing. ${back} What it held can still be there: \`${checkout} fsck --no-reflogs\` lists its files as a dangling tree. ${take}`]];
    }
    const answer = complete ? null : readContent(repoPath, [commit]);
    return answer && answer.status !== 0
      ? [[part('content', NEW_IN, answer), `Git lists it, but not everything that it holds is there, so it cannot be applied. ${back} Single files can still be readable, with \`${checkout} show ${commit}:<file>\`. ${take}`]]
      : [];
  });
  if ((parts.length === gone.size && !complete) || (!list.error && there.some(({ commit }) => !listed.has(commit)))) {
    throw blockingError(`The stash of ${repoPath} changed while it was read.`, 'Run the command again.');
  }
  // The oldest entry comes first: taking one out changes the numbers of the older ones.
  return parts.length === 0 ? null : {
    report: { listed: list.entries.length, logged: all.length, entries: parts.map(([part]) => part) },
    items: parts.map(([{ entry, cause }, advice]) => ({ name: entry, cause, advice: () => advice }))
  };
}

/** What is wrong with the stash of the repo `name` and what to do. `list` says where all of it is. */
export function unreadableStashHint(name: string, { report, items }: UnreadableStash, consequence: string, list: string): string {
  const { listed, logged } = report;
  return unreadableHint({
    opening: [
      `The stash of ${name} cannot be read completely: Git lists ${listed}${logged === null ? '' : ` of ${logged}`} ${(logged ?? listed) === 1 ? 'entry' : 'entries'}.`,
      consequence,
      'Until this is mended, take out no entry except as said here, and do not run git gc: Git then writes the log anew, without what shows that entries are missing.'
    ],
    items,
    causes: ['file', 'log', 'permission', 'commit', 'content'],
    what: 'entry',
    several: 'entries',
    list,
    commits: report.entries.some(({ commit }) => commit !== null) ? ' and, if it is known, its commit' : '',
    more: ['Take out the entry with the highest number first, because the numbers of the older ones change.']
  });
}

/** For a restore point that has to hold the whole stash of a clone: throws when it became unreadable since the plan. */
export function requireStash(name: string, repoPath: string): void {
  const stash = unreadableStash(repoPath, listStashEntries(repoPath));
  if (stash) {
    throw blockingError('The stash became unreadable before it was saved.', unreadableStashHint(name, stash, 'The checkout was not removed.', 'details.stash.entries'), { repo: name, stash: stash.report });
  }
}
