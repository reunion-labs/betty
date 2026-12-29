import { describe, expect, it } from 'vitest';
import { markdownLinks } from './markdown-links.js';

const links = (text: string) => markdownLinks(text).map(({ destination }) => destination);
const at = (text: string) => markdownLinks(text).map(({ destination, line }) => [line, destination]);

describe('markdownLinks', () => {
  it.each<[string, string, string[]]>([
    ['a link and an image', 'See [a](a.md) and ![b](img/b.png).', ['a.md', 'img/b.png']],
    ['an image in a link', '[![i](i.png)](l.md)', ['i.png', 'l.md']],
    ['a link in a link, of which only the inner one is one', '[a [b](b.md) c](a.md) [d](d.md)', ['b.md', 'd.md']],
    ['an image around a link', '![a [b](b.md)](a.png)', ['b.md', 'a.png']],
    ['brackets in the text', '[a [b] c](a.md) ] [', ['a.md']],
    ['angle brackets', '[a](<with space.md>) [b](<>) [c](<\\>.md>)', ['with space.md', '', '\\>.md']],
    ['angle brackets that do not close', '[a](<b.md) [c](<d\n>) [e](<f<g>)', []],
    ['titles', '[a](a.md "t") [b](b.md \'t\') [c](c.md (t)) [d](d.md "a \\" b")', ['a.md', 'b.md', 'c.md', 'd.md']],
    ['what looks like a title and is none', '[a](a.md "t) [b](b.md t) [c](c.md (t(u)) [d](d.md "t" x)', []],
    ['white space around', '[a](  a.md  ) [b](\nb.md\n"t"\n)', ['a.md', 'b.md']],
    ['parentheses and escapes', '[a](a_(1).md) [b](b\\).md) [c](c(.md) [d]((d).md)', ['a_(1).md', 'b\\).md', '(d).md']],
    ['too many parentheses', `[a](${'('.repeat(33)}${')'.repeat(33)})`, []],
    ['no destination', '[a]() [b] (b.md) [c]', ['']],
    ['text over two lines', '[a\nb](ab.md)', ['ab.md']],
    ['escaped brackets', '\\[a](a.md) \\![b](b.md) [c\\](c.md)', ['b.md']],
    ['a backslash before punctuation and before anything else', '[a](a\\{\\[\\:\\z\\\u00e9\\(.md)', ['a\\{\\[\\:\\z\\\u00e9\\(.md']],
    ['escaped backticks', '\\`` [a](a.md)', ['a.md']],
    ['a backslash in a code span, where it escapes nothing', '\\`` [a](a.md) \\`[b](b.md)`', ['b.md']],
    ['code spans', '`[a](a.md)` ``[b](b.md) ` `` [c](c.md) `[d](d.md)', ['c.md', 'd.md']],
    ['a code span over a bracket', '[a`](a.md)`](b.md)', ['b.md']],
    ['autolinks, which are none, and other angle brackets', '<https://e.x/[a](a.md)> <b [b](b.md)> 1 < 2 [c](c.md) <', ['b.md', 'c.md']],
    ['comments', 'x <!-- [a](a.md) --> [b](b.md) <!-- [c](c.md)', ['b.md', 'c.md']],
    ['definitions', '[a]: a.md\n[b]: <b c.md> "t"\n[c]: c.md (t)\n[d]: d.md "over\nlines"', ['a.md', 'b c.md', 'c.md', 'd.md']],
    ['a definition with its destination on the next line', '[a]:\n  a.md\n[b]:\n- b.md\n[c]:', ['a.md']],
    ['what looks like a definition and is none', '[^1]: note.md\n\n[ ]: a.md\n\n[a]: b.md c\n\n[a[]: c.md\n\n[a\\]: d.md\n\n[a] e.md\n\ntext\n[b]: f.md\n\n[c]: <', []],
    ['headings and rows of a table', '# [a](a.md)\n| [b](b.md) | `x |\n| [c](c.md) | ` |\n#no [d](d.md)', ['a.md', 'b.md', 'c.md', 'd.md']],
    ['lists and quotations', '- [a](a.md)\n  - [b](b.md)\n\n    [c](c.md)\n1. - [d](d.md)\n> [e](e.md)\n> > [f\nf](f.md)\n-\n  [g](g.md)', ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md']],
    ['the line ends of Windows', '[a](a.md)\r\n\r\n```\r\n[b](b.md)\r\n```\r\n[c]:\r\nc.md\r\n', ['a.md', 'c.md']]
  ])('reads %s', (_what, text, expected) => {
    expect(links(text)).toEqual(expected);
  });

  it.each<[string, string, string[]]>([
    ['a fenced block', '```\n[a](a.md)\n```\n[b](b.md)', ['b.md']],
    ['a fence with other fences in it', '````md\n```\n[a](a.md)\n~~~\n```` x\n[b](b.md)\n`````\n[c](c.md)', ['c.md']],
    ['a fence that is no fence', '``` a`b\n[a](a.md)', ['a.md']],
    ['a fence that is never closed', '[a](a.md)\n~~~\n[b](b.md)', ['a.md']],
    ['a fence in a list, which ends with the item', '- ```\n  [a](a.md)\n\n  [b](b.md)\n[c](c.md)', ['c.md']],
    ['a fence right behind a list', '- a\n```\n[a](a.md)\n```\n[b](b.md)', ['b.md']],
    ['a fence in a quotation, which ends with it', '> ```\n> [a](a.md)\n[b](b.md)', ['b.md']],
    ['a fence right behind a quotation', '> a\n```\n> [a](a.md)\n[b](b.md)\n```\n[c](c.md)', ['c.md']],
    ['an indented block', 'a\n\n    [a](a.md)\n\n\t[b](b.md)\n\n[c](c.md)\n    [d](d.md)', ['c.md', 'd.md']],
    ['an indented block in a list', '- a\n\n      [a](a.md)\n-     [b](b.md)\n- c', []],
    ['a comment over blank lines', '<!--\n\n[a](a.md)\n\n--> [b](b.md)\n[c](c.md)', ['c.md']],
    ['HTML up to a blank line', '<div>\n[a](a.md)\n</div>\n\n<details><summary>x</summary>\n\n[b](b.md)\n\n<my-tag a="b">\n[c](c.md)\n\n> <p>\n[d](d.md)', ['b.md', 'd.md']],
    ['HTML whose text is taken as it is', '<pre>\n\n[a](a.md)\n\n</pre>\n<script>[b](b.md)</script>\n[c](c.md)', ['c.md']],
    ['HTML in a line, which is no block', 'a\n<b>\n[a](a.md)', ['a.md']]
  ])('reads none in %s', (_what, text, expected) => {
    expect(links(text)).toEqual(expected);
  });

  it('gives the line of the destination', () => {
    expect(at('# t\n\n[a](a.md) [b\nb](b.md)\n[c](\nc.md) [d](d.md)\n\n- x\n- [e](e.md)\n\n[f]:\n  f.md\n[g]: g.md\n| [h](h.md) |')).toEqual([
      [3, 'a.md'], [4, 'b.md'], [6, 'c.md'], [6, 'd.md'], [9, 'e.md'], [12, 'f.md'], [13, 'g.md'], [14, 'h.md']
    ]);
  });

  // Each of these took minutes with a scan that goes back over the text for every bracket, quote or line.
  it.each(['[', ']', '![', '[a](', '[a](b "', '[a](b \'x ', '[a](<b', '[a](\\(', '`a``b[a](c)', '<!--a [a](b)', 'x <!-- [a](b)', '<a:', '\\', '> ', '- ', '- - - x\n', '\t[a](b)', '[x]: \n', '[x\n', '| [a](b) | `x |\n', '[a](b.md) ', '<div>[a](b)\n', '[l'])(
    'takes no longer than in proportion for a megabyte of %j', (part) => {
      const started = performance.now();
      markdownLinks(part.repeat(Math.ceil(1_000_000 / part.length)));
      expect(performance.now() - started).toBeLessThan(10_000);
    }
  );
});
