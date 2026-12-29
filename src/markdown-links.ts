// The destinations of the links in a Markdown file, read as CommonMark reads them as far as that matters here: inline
// links and images, with angle brackets and titles, and the definitions of reference links. Code blocks, code spans, HTML
// comments and autolinks have none. It is a scanner and no renderer, and there is no other in this repository.
//
// The text can be anything, so nothing here may take more than a time in proportion to its length: every search either
// moves on for good or stops at the next character that could have begun it, and there is no regular expression that
// backtracks over the text.

export interface MarkdownLink {
  /** As it is written, without the angle brackets around it. */
  destination: string;
  /** The line it is on, from 1. */
  line: number;
}

// The characters that mean something, by their code.
const TAB = 9;
const LINE_FEED = 10;
const SPACE = 32;
const EXCLAMATION = 33;
const QUOTE = 34;
const APOSTROPHE = 39;
const OPEN = 40;
const CLOSE = 41;
const COLON = 58;
const LESS = 60;
const GREATER = 62;
const OPEN_BRACKET = 91;
const BACKSLASH = 92;
const CLOSE_BRACKET = 93;
const BACKTICK = 96;

const isSpace = (code: number) => code === SPACE || code === TAB || code === LINE_FEED;
const isPunctuation = (code: number) => (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126);

function skipSpace(text: string, from: number): number {
  let at = from;
  while (isSpace(text.charCodeAt(at))) at += 1;
  return at;
}

// As in the reference implementation. It also keeps `[a]([a]([a](` from being read again from every bracket to the end.
const MAX_PARENTHESES = 32;

/** The destination at `from`, with where it ends, or null when there is none. */
function readDestination(text: string, from: number): { destination: string; end: number } | null {
  if (text.charCodeAt(from) === LESS) {
    for (let at = from + 1; at < text.length; at += 1) {
      const code = text.charCodeAt(at);
      if (code === GREATER) return { destination: text.slice(from + 1, at), end: at + 1 };
      if (code === LESS || code === LINE_FEED) return null;
      if (code === BACKSLASH && isPunctuation(text.charCodeAt(at + 1))) at += 1;
    }
    return null;
  }
  let depth = 0;
  let at = from;
  for (; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code <= SPACE) break;
    if (code === BACKSLASH && isPunctuation(text.charCodeAt(at + 1))) {
      at += 1;
    } else if (code === OPEN) {
      depth += 1;
      if (depth > MAX_PARENTHESES) return null;
    } else if (code === CLOSE) {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  return depth === 0 ? { destination: text.slice(from, at), end: at } : null;
}

/** Where the title that begins at `from` ends, or -1 when it is none. */
function titleEnd(text: string, from: number): number {
  const open = text.charCodeAt(from);
  if (open !== QUOTE && open !== APOSTROPHE && open !== OPEN) return -1;
  const close = open === OPEN ? CLOSE : open;
  for (let at = from + 1; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === close) return at + 1;
    if (code === OPEN && open === OPEN) return -1;
    if (code === BACKSLASH) at += 1;
  }
  return -1;
}

/** The destination and the end of what is in the parentheses that open at `from`, or null when that is no link. */
function readParentheses(text: string, from: number): { destination: string; at: number; end: number } | null {
  const at = skipSpace(text, from + 1);
  const read = readDestination(text, at);
  if (!read) return null;
  let end = skipSpace(text, read.end);
  if (end > read.end && text.charCodeAt(end) !== CLOSE) {
    const title = titleEnd(text, end);
    if (title < 0) return null;
    end = skipSpace(text, title);
  }
  return text.charCodeAt(end) === CLOSE ? { destination: read.destination, at, end: end + 1 } : null;
}

/** Finds `needle` from positions that only grow, without searching a part of the text twice. */
function forwardSearch(text: string, needle: string): (from: number) => number {
  let next = -2;
  return (from) => {
    if (next !== -1 && next < from) next = text.indexOf(needle, from);
    return next;
  };
}

/** For a run of backticks that ends at `from`, where the next run of the same length ends, or -1. */
function backtickRuns(text: string): (length: number, from: number) => number {
  const runs = new Map<number, { starts: number[]; next: number }>();
  for (let at = text.indexOf('`'); at >= 0; at = text.indexOf('`', at)) {
    const start = at;
    while (text.charCodeAt(at) === BACKTICK) at += 1;
    const known = runs.get(at - start);
    if (known) known.starts.push(start);
    else runs.set(at - start, { starts: [start], next: 0 });
  }
  return (length, from) => {
    const known = runs.get(length);
    if (!known) return -1;
    while (known.next < known.starts.length && known.starts[known.next]! < from) known.next += 1;
    return known.next < known.starts.length ? known.starts[known.next]! + length : -1;
  };
}

// The links in one paragraph, heading or row of a table, which begins on `line`.
function scanInline(text: string, line: number, found: (link: MarkdownLink) => void): void {
  if (!text.includes('](')) return;
  const codeSpanEnd = backtickRuns(text);
  const commentEnd = forwardSearch(text, '-->');
  const brackets: Array<{ image: boolean }> = [];
  // A link cannot be in a link: once one is read, the brackets that were open before it begin none any more.
  let closedBelow = 0;
  // Links are found in the order of the text, so the lines are counted once.
  let [counted, lineEnd] = [line, text.indexOf('\n')];
  const lineOf = (position: number) => {
    for (; lineEnd >= 0 && lineEnd < position; lineEnd = text.indexOf('\n', lineEnd + 1)) counted += 1;
    return counted;
  };
  let at = 0;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (code === BACKSLASH) {
      at += 2;
    } else if (code === BACKTICK) {
      const start = at;
      while (text.charCodeAt(at) === BACKTICK) at += 1;
      const end = codeSpanEnd(at - start, at);
      if (end >= 0) at = end;
    } else if (code === LESS) {
      at = skipAngle(text, at, commentEnd);
    } else if (code === OPEN_BRACKET) {
      brackets.push({ image: text.charCodeAt(at - 1) === EXCLAMATION });
      at += 1;
    } else if (code === CLOSE_BRACKET) {
      at += 1;
      const opener = brackets.pop();
      const link = opener && (opener.image || brackets.length >= closedBelow) && text.charCodeAt(at) === OPEN ? readParentheses(text, at) : null;
      closedBelow = Math.min(closedBelow, brackets.length);
      if (link) {
        found({ destination: link.destination, line: lineOf(link.at) });
        if (!opener!.image) closedBelow = brackets.length;
        at = link.end;
      }
    } else {
      at += 1;
    }
  }
}

// Behind the comment or the autolink that begins at `from`, else behind the bracket.
function skipAngle(text: string, from: number, commentEnd: (from: number) => number): number {
  if (text.startsWith('<!--', from)) {
    const end = commentEnd(from + 4);
    return end < 0 ? from + 4 : end + 3;
  }
  for (let at = from + 1, scheme = false; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === GREATER) return scheme ? at + 1 : from + 1;
    if (code === LESS || code <= SPACE) break;
    scheme ||= code === COLON;
  }
  return from + 1;
}

// The destination of `[label]: destination`, with an optional title. Formatters put a long destination on a line of its
// own. A footnote (`[^1]: text`) looks the same and is none.
function readDefinition(content: string, following: string): { destination: string; onNextLine: boolean } | null {
  if (content.charCodeAt(0) !== OPEN_BRACKET || content.charAt(1) === '^') return null;
  let at = 1;
  for (; at < content.length && content.charCodeAt(at) !== CLOSE_BRACKET; at += 1) {
    const code = content.charCodeAt(at);
    if (code === OPEN_BRACKET) return null;
    if (code === BACKSLASH) at += 1;
  }
  if (content.charAt(at + 1) !== ':' || content.slice(1, at).trim() === '') return null;
  let text = content;
  let from = skipSpace(text, at + 2);
  const onNextLine = from >= text.length;
  if (onNextLine) {
    text = following;
    from = skipSpace(text, 0);
    if (NEW_BLOCK.test(text.slice(from, from + 12))) return null;
  }
  const read = readDestination(text, from);
  if (!read || read.end === from) return null;
  const rest = skipSpace(text, read.end);
  // A title can go on on the next lines; what is behind it does not matter here.
  const defined = rest >= text.length || (rest > read.end && [QUOTE, APOSTROPHE, OPEN].includes(text.charCodeAt(rest)));
  return defined ? { destination: read.destination, onNextLine } : null;
}

// How far the text of a line is indented, in columns, and where it begins.
function indentation(line: string, from: number, column: number): { at: number; column: number } {
  let at = from;
  let reached = column;
  for (; at < line.length; at += 1) {
    const code = line.charCodeAt(at);
    if (code === SPACE) reached += 1;
    else if (code === TAB) reached += 4 - (reached % 4);
    else break;
  }
  return { at, column: reached };
}

const FENCE = /^(`{3,}|~{3,})/;
const NEW_BLOCK = /^(?:[-+*>#|`~<[]|\d{1,9}[.)])/;
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
// What HTML has on a line of its own goes on to its closing tag, or for other tags to the next blank line, and is no Markdown.
const RAW_HTML = /^<(pre|script|style|textarea)(?=[\s>]|$)/i;
const BLOCK_HTML = /^<\/?(?:address|article|aside|blockquote|body|center|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|nav|ol|optgroup|option|p|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>]|$)/i;
const ONE_TAG = /^<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?>[ \t]*$/i;

const withoutReturn = (line: string) => (line.endsWith('\r') ? line.slice(0, -1) : line);

/** Calls `found` for every link of the text, in the order in which the links end. */
export function eachMarkdownLink(source: string, found: (link: MarkdownLink) => void): void {
  let paragraph: string[] = [];
  let paragraphLine = 0;
  // The code block or the HTML that is open: what closes it, and the quotation and list item that it is in, with which it
  // ends as well. HTML with an empty `until` ends at a blank line.
  let raw: { fence?: string; until: string; quotes: number; column: number } | null = null;
  // The columns at which the content of the list items begins that are open.
  let lists: number[] = [];
  let quotes = 0;
  let afterBlank = true;
  const listColumn = () => lists[lists.length - 1] ?? 0;
  // A block that begins further to the left than the content of an item is not in it.
  const leaveLists = (column: number) => {
    while (lists.length > 0 && column < listColumn()) lists.pop();
  };
  const flush = () => {
    if (paragraph.length > 0) scanInline(paragraph.join('\n'), paragraphLine, found);
    paragraph = [];
  };
  // Only a paragraph goes on without the marks of its quotation: another block has as many as it stands behind.
  const begin = (column: number, depth: number) => {
    flush();
    if (depth !== quotes) lists = [];
    quotes = depth;
    leaveLists(column);
  };
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const number = index + 1;
    const line = withoutReturn(lines[index]!);
    let { at, column } = indentation(line, 0, 0);
    let depth = 0;
    // In a code block outside of a quotation, `>` is code.
    while (depth < (raw ? raw.quotes : Infinity) && line.charCodeAt(at) === GREATER) {
      depth += 1;
      ({ at, column } = indentation(line, at + 1, 0));
      // The space that belongs to the mark.
      column = Math.max(0, column - 1);
    }
    const blank = at >= line.length;
    if (raw && depth === raw.quotes && (blank || column >= raw.column)) {
      const rest = line.slice(at);
      const closing = raw.fence && FENCE.exec(rest)?.[1];
      if (raw.fence ? closing && closing.startsWith(raw.fence) && rest.slice(closing.length).trim() === '' : raw.until === '' ? blank : rest.toLowerCase().includes(raw.until)) raw = null;
      afterBlank = blank;
      continue;
    }
    raw = null;
    // A line without the mark still belongs to a paragraph of the quotation.
    if (depth !== quotes && (blank || paragraph.length === 0 || depth > quotes)) {
      flush();
      lists = [];
      quotes = depth;
    }
    if (blank) {
      flush();
      afterBlank = true;
      continue;
    }
    if (afterBlank || paragraph.length === 0) leaveLists(column);
    afterBlank = false;
    if (column - listColumn() >= 4) {
      // Code, or a paragraph that goes on.
      if (paragraph.length > 0) paragraph.push(line.slice(at));
      continue;
    }
    for (let marker = LIST_MARKER.exec(line.slice(at, at + 12)); marker; marker = LIST_MARKER.exec(line.slice(at, at + 12))) {
      begin(column, depth);
      const content = indentation(line, at + marker[0].length, column + marker[0].length);
      const width = content.column - column - marker[0].length;
      lists.push(column + marker[0].length + (width >= 1 && width <= 4 ? width : 1));
      // One that begins with indented code has nothing else on this line.
      ({ at, column } = width > 4 ? { at: line.length, column } : content);
    }
    if (at >= line.length) continue;
    const content = line.slice(at);
    const fence = FENCE.exec(content)?.[1];
    if (fence && !(fence.startsWith('`') && content.includes('`', fence.length))) {
      begin(column, depth);
      raw = { fence, until: '', quotes, column: listColumn() };
      continue;
    }
    if (content.startsWith('<')) {
      const tag = RAW_HTML.exec(content.slice(0, 12))?.[1];
      const until = content.startsWith('<!--') ? '-->' : tag ? `</${tag.toLowerCase()}>` : '';
      if (until !== '' || BLOCK_HTML.test(content.slice(0, 16)) || (paragraph.length === 0 && ONE_TAG.test(content))) {
        begin(column, depth);
        if (until === '' || !content.toLowerCase().includes(until)) raw = { until, quotes, column: listColumn() };
        continue;
      }
    }
    if (/^#{1,6}(?=[ \t]|$)/.test(content.slice(0, 8)) || content.startsWith('|')) {
      begin(column, depth);
      scanInline(content, number, found);
      continue;
    }
    if (paragraph.length === 0) {
      const definition = readDefinition(content, withoutReturn(lines[index + 1] ?? ''));
      if (definition) {
        if (definition.onNextLine) index += 1;
        found({ destination: definition.destination, line: index + 1 });
        continue;
      }
      paragraphLine = number;
    }
    paragraph.push(content);
  }
  flush();
}

/** Every link of the text. */
export function markdownLinks(source: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  eachMarkdownLink(source, (link) => links.push(link));
  return links;
}
