import fs from 'node:fs';
import { git } from './shell.js';

// How the log of a ref is read when Git cannot be asked for it: the ref is damaged or gone, or the log is damaged itself.
// Git skips every line that it cannot read, and says nothing. A line is the commit that the ref was at before, the one that
// it is at since, who did it and when, and a message.

/** The length of the name of a commit in a repository, whose Git directory `args` can name. */
export function commitDigits(repoPath: string | undefined, args: string[] = []): number {
  return git([...args, 'rev-parse', '--show-object-format'], repoPath).stdout.trim() === 'sha256' ? 64 : 40;
}

// This must accept nothing that Git does not, and no less where it matters: Git reads capital letters in the name of a
// commit, and `git fsck` does not list what a line that Git reads names.
const HEX = '[0-9a-fA-F]';

/** What Git takes for the start of a line, for `grep -E` as well. */
export const linePattern = (digits: number) => `${HEX}{${digits}} ${HEX}{${digits}} [^>]*> [1-9][0-9]* [-+][0-9]{4}`;

/** The same for the lines that it writes: it takes `<` and `>` out of the name and the address of a person. */
export const writtenPattern = (digits: number) => linePattern(digits).replace('[^>]*>', '[^<>]*<[^<>]*>');

export interface LogLine {
  /** The first column, which is the commit before this one; null when it cannot be read. */
  before: string | null;
  /** What Git reads in the line, or will when the NULs are taken out; null when the line is damaged. */
  entry: { sha: string; message: string } | null;
  /** Git reads the line as it is, or will when it has an end. */
  read: boolean;
  /**
   * What the line says: a commit, and before it the one that the ref was at before. When Git could not write the end of a
   * line, it writes the next one into the same, and reads only the first, or none.
   */
  pairs: Array<[string, string]>;
  /** All commits that the line names in its columns, in their order. */
  named: string[];
}

export interface RefLog {
  /** The oldest line first. */
  lines: LogLine[];
  /** The last line has an end: Git skips one without. */
  ended: boolean;
  /** Nothing is wrong with the end of the log: Git reads the last line, which has an end and no NUL, and all that it says. */
  whole: boolean;
  /** The last commit that something complete leads to, and whether there is more after that, which cannot be read. */
  last: { sha: string; more: boolean } | null;
}

export function readRefLog(file: string | Buffer, digits: number): RefLog {
  const pattern = linePattern(digits);
  const start = new RegExp(`^${pattern}\t?(.*)$`, 's');
  const rest = pattern.slice(pattern.indexOf(' [^>]'));
  const columns = `${HEX}{${digits}}(?: ${HEX}{${digits}})+`;
  // Without the look behind, a run of commits that no person follows is tried from each of them, at each length.
  const complete = new RegExp(`(?<!${HEX}{${digits}} )${columns}(?=${rest})`, 'g');
  const beside = new RegExp(`${columns}(?!${HEX})`, 'g');
  // More than two commits next to each other are the columns of more than one line, of which the last one is complete. The
  // line before it can have been cut after its first column, and led to the commit that comes next.
  const pairsIn = (part: string, both: RegExp) => [...part.matchAll(both)].flatMap((match) => {
    const names = match[0].toLowerCase().split(' ');
    return names.flatMap((name, index): Array<[string, string]> => ((names.length - index) % 2 === 0 || index === 0 ? [[name, names[index + 1]!]] : []));
  });
  const namesIn = (part: string) => [...part.toLowerCase().matchAll(new RegExp(`[0-9a-f]{${digits},}`, 'g'))];
  const lastPart = (match: RegExpMatchArray) => match[0].slice(-digits);
  // What is left of another line behind the columns of the last one that is complete. Nobody has the name of a commit. The
  // message can name any, but hardly two next to each other, or one with a person and a time after it. Git begins it with a tab.
  const leftIn = (line: string): { names: string[]; clean: boolean } => {
    const last = [...line.matchAll(complete)].at(-1)!;
    const tail = line.slice(last.index + last[0].length);
    const person = new RegExp(`^${rest}`).exec(tail)![0];
    const message = tail.slice(person.length);
    const another = new RegExp(rest.slice(rest.indexOf('> '))).test(message);
    const names = [...namesIn(person).map(lastPart), ...(another ? namesIn(message.split('>')[0]!).map(lastPart) : pairsIn(message, beside).flat())];
    return { names, clean: !another && names.length === 0 && /^(?:\t|$)/.test(message) };
  };

  const text = fs.readFileSync(file, 'latin1');
  const raw = text.split('\n').filter((line) => line !== '');
  const lines = raw.map((line): LogLine => {
    // Where a file grew and its content was never written there are NULs, and Git stops at the first.
    const pieces = line.split('\0');
    const at = pieces.findIndex((piece) => start.test(piece));
    const piece = pieces[at];
    const entry = piece === undefined ? null : { sha: piece.slice(digits + 1, 2 * digits + 1).toLowerCase(), message: Buffer.from(start.exec(piece)![1]!, 'latin1').toString() };
    if (at === 0) {
      const pairs = pairsIn(line, complete);
      return { before: line.slice(0, digits).toLowerCase(), entry, read: true, pairs, named: [...pairs.flat(), ...leftIn(line).names] };
    }
    // Of a damaged line everything counts that is in front of the message, and what is complete after that.
    const head = line.split('>')[0]!;
    const after = pairsIn(line.slice(head.length), complete);
    const names = namesIn(head);
    const before = names.find((match) => match.index === 0 && match[0].length === digits)?.[0] ?? null;
    return { before, entry, read: false, pairs: [...pairsIn(head, beside), ...after], named: [...names.map(lastPart), ...after.flat()] };
  });
  // What comes after the last one that is complete. Without the end of its line, a message is followed by the next line, which
  // begins with the commit that this one led to. No other message has that and goes on: a commit cannot name itself, and Git
  // ends with it when it says where it moved to. NULs in a message can be the rest of that line, which was not written to its
  // end, when there is no room in them for another.
  const hidden = new RegExp(`^${rest}[^\t\0]|\0(?:.*[^\0]|\0{${2 * digits}})`, 's');
  const last = raw.flatMap((line, index) => [...line.matchAll(complete)].map((match) => {
    const sha = lastPart(match).toLowerCase();
    const tail = line.slice(match.index + match[0].length).toLowerCase();
    return { sha, more: index < raw.length - 1 || hidden.test(tail) || tail.includes(`${sha} `) };
  })).at(-1) ?? null;
  const ended = text === '' || text.endsWith('\n');
  const end = raw.at(-1) ?? '';
  return { lines, ended, whole: ended && lines.at(-1)?.read === true && !end.includes('\0') && leftIn(end).clean, last };
}

// The name that Git gives to no commit at all: that of a branch before it was there.
const isNone = (sha: string) => /^0+$/.test(sha);

/** The commits that a log names, the newest first. */
export const commitsIn = ({ lines }: RefLog) => [...new Set(lines.flatMap(({ named }) => named).reverse())].filter((sha) => !isNone(sha));

/** What a log tells of the last commit of a branch. */
export interface Last {
  /** The newest commit in it that Git can read. */
  commit: string | null;
  /** That was the last one, or the last before `tip`: nothing is wrong with the end of the log, and it leads there. */
  sure: boolean;
}

/**
 * The last commit in a log that is there. `tip` is the commit that the branch itself names, when it is known: Git cannot
 * read it. Without that, a commit that only the last line names and that Git cannot read is no proof, because the line can
 * be damaged.
 */
export function lastIn(log: RefLog, tip: string | null, isThere: (sha: string) => boolean): Last {
  let at = tip;
  for (const [before, sha] of log.whole ? log.lines.flatMap(({ pairs }) => pairs).reverse() : []) {
    if (at !== null && sha !== at) break;
    if (isThere(sha)) return { commit: sha, sure: true };
    if (at === null) break;
    if (isThere(before)) return { commit: before, sure: true };
    at = before;
  }
  return { commit: commitsIn(log).find(isThere) ?? null, sure: false };
}

/**
 * The parts of a log that begin when the branch did not exist, the oldest first. Git deletes the log with the branch, so of a
 * branch that was lost and made anew without that there is more than one, and the last commit of each part is where the
 * branch was. The same goes for two lines that ran together and do not fit. Between two others there can be a gap after
 * `git gc`.
 */
export function partsOf(log: RefLog): RefLog[] {
  const parts: RefLog[] = [{ ...log, lines: [] }];
  for (const line of log.lines) {
    const pairs = line.pairs.length > 0 ? line.pairs.map((pair) => [pair]) : [[]];
    pairs.forEach((pair, index) => {
      const last = parts.at(-1)!;
      if (pair[0] && (index > 0 ? pair[0][0] !== pairs[index - 1]![0]![1] : isNone(pair[0][0]) && last.lines.length > 0)) {
        // Nothing is wrong between the two parts when Git reads the lines on both sides.
        last.whole = line.read && last.lines.at(-1)!.read;
        parts.push({ ...log, lines: [] });
      }
      parts.at(-1)!.lines.push({ ...line, pairs: pair, named: index === pairs.length - 1 ? line.named.slice(2 * index) : pair.flat() });
    });
  }
  return parts;
}
