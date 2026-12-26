/*
 * Exports:
 * - CodeToken: one coloured token of a line of code and its class.
 * - codeTokens: the coloured tokens of some code (strings, line comments, numbers, common keywords) by offset; the rest
 *   stays plain.
 */

export interface CodeToken {
  start: number;
  end: number;
  className: string;
}

const KEYWORDS = new Set("const let var function return if else for while class interface type import export from default async await new throw try catch true false null undefined public private readonly static extends implements def fn pub use struct enum match impl void int string boolean".split(" "));
const TOKEN = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/.*$|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/gmu;

function tokenClass(token: string) {
  if (token.startsWith("//")) return "text-fg/muted";
  if (/^["'`]/u.test(token)) return "text-emerald-800 dark:text-emerald-200";
  if (KEYWORDS.has(token)) return "text-purple-800 dark:text-purple-200";
  if (/^\d/u.test(token)) return "text-sky-800 dark:text-sky-200";
  return null;
}

export function codeTokens(text: string): CodeToken[] {
  return Array.from(text.matchAll(TOKEN)).flatMap(match => {
    const className = tokenClass(match[0]);
    return className ? [{ start: match.index, end: match.index + match[0].length, className }] : [];
  });
}
