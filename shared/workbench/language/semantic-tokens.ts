/*
 * Exports:
 * - SemanticToken: one absolute token (LSP semantic token data is five numbers a token, positions relative to the previous one).
 * - decodeSemanticTokens/encodeSemanticTokens: between LSP token data and absolute tokens.
 * - translateSemanticTokens: another server's tokens as absolute tokens of dxlint's scope legend.
 * - mergeSemanticTokens: dxlint's token data with other servers' tokens added; theirs win where both colour the same text.
 */

export interface SemanticToken {
  line: number;
  character: number;
  length: number;
  type: number;
  modifiers: number;
}

export interface SemanticTokensLegend {
  tokenTypes: readonly string[];
  tokenModifiers: readonly string[];
}

export function decodeSemanticTokens(data: readonly number[]): SemanticToken[] {
  const tokens: SemanticToken[] = [];
  let line = 0, character = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    const deltaLine = data[i]!;
    line += deltaLine;
    character = deltaLine === 0 ? character + data[i + 1]! : data[i + 1]!;
    tokens.push({ line, character, length: data[i + 2]!, type: data[i + 3]!, modifiers: data[i + 4]! });
  }
  return tokens;
}

/** Tokens must be sorted by position. */
export function encodeSemanticTokens(tokens: readonly SemanticToken[]): number[] {
  const data: number[] = [];
  let line = 0, character = 0;
  for (const token of tokens) {
    data.push(token.line - line, token.line === line ? token.character - character : token.character, token.length, token.type,
      token.modifiers);
    line = token.line;
    character = token.character;
  }
  return data;
}

/**
 * Standard token types as the TextMate scopes VS Code itself falls back to for them. dxlint's scope types carry a `source` root
 * that themes' "inside code" rules match; standard types reach no such rule, so passed-through tokens use these.
 */
const STANDARD_AS_SCOPES: Readonly<Record<string, string>> = {
  namespace: "entity-name-namespace",
  class: "entity-name-type-class",
  enum: "entity-name-type",
  interface: "entity-name-type",
  struct: "entity-name-type",
  type: "entity-name-type",
  typeParameter: "entity-name-type",
  parameter: "variable-parameter",
  variable: "variable-other",
  property: "variable-other-property",
  event: "variable-other-property",
  enumMember: "variable-other-constant",
  function: "entity-name-function",
  method: "entity-name-function",
  macro: "entity-name-function",
  decorator: "entity-name-function",
  keyword: "keyword-other",
  modifier: "storage-modifier",
  comment: "comment-line",
  string: "string-quoted",
  number: "constant-numeric",
  regexp: "string-regexp",
  operator: "keyword-operator",
};
/** A readonly variable reads as a constant, as in VS Code's own fallback. */
const READONLY_AS_SCOPES: Readonly<Record<string, string>> = { variable: "variable-other-constant" };

/** Types with no place in `scopes` are left out; modifiers are dropped. */
export function translateSemanticTokens(data: readonly number[], legend: SemanticTokensLegend, scopes: readonly string[]): SemanticToken[] {
  const readonlyAt = legend.tokenModifiers.indexOf("readonly");
  const readonly = readonlyAt < 0 ? 0 : 1 << readonlyAt;
  return decodeSemanticTokens(data).flatMap(token => {
    const name = legend.tokenTypes[token.type];
    if (name === undefined) return [];
    const scope = (token.modifiers & readonly ? READONLY_AS_SCOPES[name] : undefined) ?? STANDARD_AS_SCOPES[name] ?? name;
    const type = scopes.indexOf(scope);
    return type < 0 ? [] : [{ ...token, type, modifiers: 0 }];
  });
}

/** `theirs` are absolute tokens of the same legend; they win overlaps (names a server resolved, where dxlint knows only syntax). */
export function mergeSemanticTokens(ours: readonly number[], theirs: readonly SemanticToken[]): number[] {
  if (!theirs.length) return [...ours];
  const lines = new Map<number, SemanticToken[]>();
  for (const token of theirs) {
    const onLine = lines.get(token.line);
    if (onLine) onLine.push(token); else lines.set(token.line, [token]);
  }
  const overlaps = (a: SemanticToken, b: SemanticToken) => a.character < b.character + b.length && b.character < a.character + a.length;
  const kept = decodeSemanticTokens(ours).filter(token => !(lines.get(token.line) ?? []).some(other => overlaps(token, other)));
  return encodeSemanticTokens([...theirs, ...kept].sort((a, b) => a.line - b.line || a.character - b.character));
}
