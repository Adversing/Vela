import type { AsmBlockNode, Token, VelaRange } from "./model.js";

/**
 * Inline ASM checks the compiler performs during code generation (src/codegen/cpu_target.py):
 * shift amounts, duplicate labels in one block, and nonlocal labels defined in several blocks.
 * Lines are the parser's body lines: one source line's tokens joined by single spaces.
 */

export interface AsmLine {
  text: string;
  tokens: Token[];
}

export interface AsmProblem {
  message: string;
  range: VelaRange;
}

const IDENT = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const LABEL = new RegExp(String.raw`^\s*(${IDENT})\s*:\s*$`, "u");
const TOKENS = new RegExp(String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|${IDENT}`, "gu");
const OPERAND_TOKEN = /^(?:[RQA]\d+|SP|LR|PC|LE|HEX|V(?:B)?[+-]?[\d_]+|F[+-]?[\d_.]+)$/iu;
const SHIFT = /^(LSL|LSR|ASR|ROR)(.*)$/iu;
const AMOUNT = /^\s*#?\s*(VB|V)?\s*([+-]?\s*[\d_]+)\s*$/iu;
const SHIFTED_OR_LITERAL = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(LSL|LSR|ASR|ROR)\s+(#?\s*(?:VB|V)?\s*[+-]?\s*[\d_]+)\s*$/digu;
const CONDITIONS = new Set(["EQ", "NE", "LT", "GT", "LE", "GE", "MI", "PL", "CS", "CC", "HI", "LS", "VS", "VC", "AL", "NV"]);

export function asmLines(tokensByLine: Token[][]): AsmLine[] {
  return tokensByLine.map((tokens) => ({ text: tokens.map((token) => token.lexeme).join(" "), tokens }));
}

/** Source range of the characters `[start, end)` of a line's text. */
function spanRange(line: AsmLine, start: number, end: number): VelaRange {
  let offset = 0;
  const covered: Token[] = [];
  for (const token of line.tokens) {
    const tokenEnd = offset + token.lexeme.length;
    if (tokenEnd > start && offset < Math.max(end, start + 1)) {
      covered.push(token);
    }
    offset = tokenEnd + 1;
  }
  const first = covered[0] ?? line.tokens[0]!;
  return { uri: first.range.uri, start: first.range.start, end: (covered.at(-1) ?? first).range.end };
}

/** Every ASM block reachable from `roots` through AST objects (`register_inline` sees all of them). */
export function collectAsmBlocks(roots: object[]): AsmBlockNode[] {
  const blocks: AsmBlockNode[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object" || seen.has(value)) {
      return;
    }
    seen.add(value);
    if ((value as { kind?: unknown }).kind === "AsmBlock") {
      blocks.push(value as AsmBlockNode);
      return;
    }
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      visit(child);
    }
  };
  roots.forEach(visit);
  return blocks;
}

/** `asm_label_names`: label definitions of one block, reporting a name defined twice. */
export function asmLabels(lines: AsmLine[], problems: AsmProblem[]): Map<string, VelaRange> {
  const labels = new Map<string, VelaRange>();
  for (const line of lines) {
    const name = LABEL.exec(line.text)?.[1];
    if (!name) {
      continue;
    }
    if (labels.has(name)) {
      problems.push({ message: `duplicate inline ASM label '${name}' in one block`, range: line.tokens[0]!.range });
    } else {
      labels.set(name, line.tokens[0]!.range);
    }
  }
  return labels;
}

/** `_split_operands`: commas outside brackets and literals, with each operand's text span. */
function splitOperands(text: string, base: number): { text: string; start: number; end: number }[] {
  const parts: { text: string; start: number; end: number }[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  let escaped = false;
  const push = (end: number) => {
    const raw = text.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    parts.push({ text: raw.trim(), start: base + start + lead, end: base + start + lead + raw.trim().length });
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
    } else if (char === "\"" || char === "'") {
      quote = char;
    } else if ("([{".includes(char)) {
      depth += 1;
    } else if (")]}".includes(char)) {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      push(index);
      start = index + 1;
    }
  }
  push(text.length);
  return parts;
}

/** `_shift_amount`: the message for an invalid amount, or undefined when it is valid or an expression. */
function shiftAmountProblem(text: string): string | undefined {
  const match = AMOUNT.exec(text);
  if (!match) {
    return undefined;
  }
  const binary = match[1]?.toUpperCase() === "VB";
  const digits = match[2]!.replace(/[ \t_]/gu, "");
  const unsigned = digits.replace(/^[+-]/u, "");
  if (!(binary ? /^[01]+$/u : /^\d+$/u).test(unsigned)) {
    return `invalid ASM shift amount '${text}'`;
  }
  const amount = Number.parseInt(digits, binary ? 2 : 10);
  return amount >= 0 && amount <= 31 ? undefined : `ASM shift amount ${amount} is outside 0..31`;
}

/** The mnemonic and operand text of a line, with the operand text's offset (`str.split(None, 1)`). */
function splitInstruction(text: string): { mnemonic: string; rest: string; restStart: number } | undefined {
  const match = /^(\s*)(\S+)\s+(\S[\s\S]*)$/u.exec(text);
  if (!match) {
    return undefined;
  }
  return { mnemonic: match[2]!, rest: match[3]!, restStart: text.length - match[3]!.length };
}

/** `normalize_asm_line`: the shift amount checks of one instruction line. */
export function asmShiftProblems(line: AsmLine, problems: AsmProblem[]): void {
  const instruction = splitInstruction(line.text);
  if (!instruction) {
    return;
  }
  const shift = SHIFT.exec(instruction.mnemonic);
  if (shift) {
    const suffix = shift[2]!.toUpperCase();
    const condition = CONDITIONS.has(suffix.slice(-2)) ? suffix.slice(-2) : "";
    const marker = condition ? suffix.slice(0, -2) : suffix;
    const operands = splitOperands(instruction.rest, instruction.restStart);
    if ((marker !== "" && marker !== "S") || (operands.length !== 2 && operands.length !== 3)) {
      return;
    }
    const amount = operands.at(-1)!;
    const message = shiftAmountProblem(amount.text);
    if (message) {
      problems.push({ message, range: spanRange(line, amount.start, amount.end) });
    }
    return;
  }
  for (const match of instruction.rest.matchAll(SHIFTED_OR_LITERAL)) {
    const amount = match[2];
    const message = amount === undefined ? undefined : shiftAmountProblem(amount);
    if (message) {
      const [start, end] = match.indices![2]!;
      problems.push({ message, range: spanRange(line, instruction.restStart + start, instruction.restStart + end) });
    }
  }
}

/** `asm_control_flow`: nonlocal identifiers a block refers to, with their ranges. */
export function asmNonlocalReferences(lines: AsmLine[], local: Map<string, VelaRange>): { name: string; range: VelaRange }[] {
  const references: { name: string; range: VelaRange }[] = [];
  for (const line of lines) {
    const instruction = splitInstruction(line.text);
    if (!instruction || LABEL.test(line.text)) {
      continue;
    }
    const mnemonic = instruction.mnemonic.toUpperCase();
    const base = CONDITIONS.has(mnemonic.slice(-2)) ? mnemonic.slice(0, -2) : mnemonic;
    const operands = splitOperands(instruction.rest, instruction.restStart);
    if (base === "B" || base === "BL") {
      const target = operands[0]!;
      if (!local.has(target.text) && new RegExp(`^${IDENT}$`, "u").test(target.text) && !OPERAND_TOKEN.test(target.text)) {
        references.push({ name: target.text, range: spanRange(line, target.start, target.end) });
      }
      continue;
    }
    for (const operand of operands.slice(1)) {
      for (const match of operand.text.matchAll(TOKENS)) {
        const token = match[0];
        const after = operand.text.slice(match.index + token.length);
        const before = operand.text.slice(0, match.index);
        // A barrel shift follows its register, in the same operand or as the next one
        // (`R2, LSL #4`), where the amount follows the keyword.
        const shift = ["LSL", "LSR", "ASR", "ROR"].includes(token.toUpperCase()) && (/(?:R\d+|LR|SP|PC|LE|HEX)\s*,?\s*$/iu.test(before)
          || !before.trim() && /^\s*(?:#|VB?\b|VB?[+\-\d]|[+\-\d])/iu.test(after));
        if (token[0] === "\"" || token[0] === "'" || OPERAND_TOKEN.test(token) || local.has(token) || shift
          || (["V", "VB", "F"].includes(token.toUpperCase()) && /^\s*[+\-\d.(]/u.test(after))) {
          continue;
        }
        const start = operand.start + match.index;
        references.push({ name: token, range: spanRange(line, start, start + token.length) });
      }
    }
  }
  return references;
}
