/*
 * Exports:
 * - InstructionCheck: a parsed `<if check="…">` expression.
 * - parseInstructionCheck: parse a check over runtime slots (`===`, `!==`, `&&`, `||`, `!`, parens, quoted strings, dotted slot names);
 *   null when it does not parse.
 * - evaluateInstructionCheck: evaluate a parsed check against slot values; a missing slot is undefined and empty strings are false.
 */

export type InstructionCheck =
  | { kind: "string"; value: string }
  | { kind: "slot"; name: string }
  | { kind: "not"; operand: InstructionCheck }
  | { kind: "compare"; equal: boolean; left: InstructionCheck; right: InstructionCheck }
  | { kind: "logic"; and: boolean; left: InstructionCheck; right: InstructionCheck };

type Token = { kind: "string" | "slot" | "operator"; text: string };

const TOKEN = /\s*(?:'([^']*)'|"([^"]*)"|([a-z][a-z0-9_.-]*)|(===|!==|&&|\|\||!|\(|\)))/iuy;

function tokenize(text: string) {
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    if (!text.slice(TOKEN.lastIndex).trim()) break;
    const match = TOKEN.exec(text);
    if (!match) return null;
    if (match[1] !== undefined || match[2] !== undefined) tokens.push({ kind: "string", text: match[1] ?? match[2] ?? "" });
    else if (match[3] !== undefined) tokens.push({ kind: "slot", text: match[3].toLowerCase() });
    else tokens.push({ kind: "operator", text: match[4] ?? "" });
  }
  return tokens;
}

export function parseInstructionCheck(text: string): InstructionCheck | null {
  const tokens = tokenize(text);
  if (!tokens?.length) return null;
  let index = 0;
  const peek = (operator: string) => tokens[index]?.kind === "operator" && tokens[index]?.text === operator;
  const operand = (): InstructionCheck | null => {
    const token = tokens[index];
    if (!token) return null;
    if (token.kind === "string") { index += 1; return { kind: "string", value: token.text }; }
    if (token.kind === "slot") { index += 1; return { kind: "slot", name: token.text }; }
    if (peek("(")) {
      index += 1;
      const inner = or();
      if (!inner || !peek(")")) return null;
      index += 1;
      return inner;
    }
    return null;
  };
  const unary = (): InstructionCheck | null => {
    if (peek("!")) {
      index += 1;
      const inner = unary();
      return inner && { kind: "not", operand: inner };
    }
    const left = operand();
    if (!left || !(peek("===") || peek("!=="))) return left;
    const equal = peek("===");
    index += 1;
    const right = operand();
    return right && { kind: "compare", equal, left, right };
  };
  const chain = (operator: "&&" | "||", next: () => InstructionCheck | null) => (): InstructionCheck | null => {
    let left = next();
    while (left && peek(operator)) {
      index += 1;
      const right = next();
      left = right && { kind: "logic", and: operator === "&&", left, right };
    }
    return left;
  };
  const and = chain("&&", unary);
  const or: () => InstructionCheck | null = chain("||", and);
  const check = or();
  return check && index === tokens.length ? check : null;
}

export function evaluateInstructionCheck(check: InstructionCheck, slots: Readonly<Record<string, string>>): boolean {
  const slot = (name: string) => Object.entries(slots).find(([key]) => key.toLowerCase() === name)?.[1];
  const value = (node: InstructionCheck) => node.kind === "string" ? node.value
    : node.kind === "slot" ? slot(node.name)
    : evaluateInstructionCheck(node, slots);
  const test = (node: InstructionCheck) => evaluateInstructionCheck(node, slots);
  switch (check.kind) {
    case "string": return check.value !== "";
    case "slot": return Boolean(slot(check.name));
    case "not": return !test(check.operand);
    case "compare": return (value(check.left) === value(check.right)) === check.equal;
    case "logic": return check.and ? test(check.left) && test(check.right) : test(check.left) || test(check.right);
  }
}
