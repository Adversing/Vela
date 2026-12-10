import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  KEYWORDS,
  Token,
  TokenKind,
  VelaDiagnostic,
  VelaPosition,
  makePosition,
  makeRange,
} from "./model.js";

const TWO_CHAR_TOKENS: Record<string, TokenKind> = {
  "[[": TokenKind.TagOpen,
  "]]": TokenKind.TagClose,
  "==": TokenKind.Eq,
  "!=": TokenKind.Neq,
  "<=": TokenKind.Lte,
  ">=": TokenKind.Gte,
  "&&": TokenKind.And,
  "||": TokenKind.Or,
  "++": TokenKind.PlusPlus,
  "--": TokenKind.MinusMinus,
  "+=": TokenKind.PlusEq,
  "-=": TokenKind.MinusEq,
  "*=": TokenKind.StarEq,
  "/=": TokenKind.SlashEq,
  "<-": TokenKind.Arrow,
  "::": TokenKind.DoubleColon,
};

const ONE_CHAR_TOKENS: Record<string, TokenKind> = {
  "+": TokenKind.Plus,
  "-": TokenKind.Minus,
  "*": TokenKind.Star,
  "/": TokenKind.Slash,
  "%": TokenKind.Percent,
  "!": TokenKind.Not,
  "&": TokenKind.Ampersand,
  "=": TokenKind.Assign,
  "<": TokenKind.Lt,
  ">": TokenKind.Gt,
  "(": TokenKind.LParen,
  ")": TokenKind.RParen,
  "{": TokenKind.LBrace,
  "}": TokenKind.RBrace,
  "[": TokenKind.LBracket,
  "]": TokenKind.RBracket,
  ";": TokenKind.Semicolon,
  ",": TokenKind.Comma,
  ":": TokenKind.Colon,
  ".": TokenKind.Dot,
};

export interface LexResult {
  tokens: Token[];
  allTokens: Token[];
  diagnostics: VelaDiagnostic[];
}

export class Lexer {
  private static readonly shiftMnemonics = new Set(["LSL", "LSR", "ASR", "ROR"]);
  private static readonly conditionCodes = new Set([
    "EQ", "NE", "CS", "CC", "MI", "PL", "VS", "VC",
    "HI", "LS", "GE", "LT", "GT", "LE", "AL", "NV",
  ]);
  private pos = 0;
  private line = 1;
  private column = 1;
  private readonly tokens: Token[] = [];
  private readonly allTokens: Token[] = [];
  private readonly diagnostics: VelaDiagnostic[] = [];
  private asmState: "source" | "header" | "bindings" | "bodyOpen" | "body" = "source";
  private asmParenDepth = 0;

  constructor(
    private readonly text: string,
    private readonly uri: string,
  ) {}

  tokenize(): LexResult {
    while (!this.atEnd()) {
      const consumedTrivia = this.skipWhitespaceAndComments();
      if (consumedTrivia && this.atEnd()) {
        break;
      }
      if (this.atEnd()) {
        break;
      }
      this.scanToken();
    }
    const eofPos = this.currentPosition();
    const eof = this.makeToken(TokenKind.Eof, "", "", eofPos, eofPos);
    this.tokens.push(eof);
    this.allTokens.push(eof);
    return {
      tokens: this.tokens,
      allTokens: this.allTokens,
      diagnostics: this.diagnostics,
    };
  }

  private atEnd(): boolean {
    return this.pos >= this.text.length;
  }

  private peek(offset = 0): string {
    return this.text[this.pos + offset] ?? "\0";
  }

  private peekCodePoint(): string {
    const codePoint = this.text.codePointAt(this.pos);
    return codePoint === undefined ? "\0" : String.fromCodePoint(codePoint);
  }

  private currentPosition(): VelaPosition {
    return makePosition(this.line, this.column, this.pos);
  }

  private advance(): string {
    const ch = this.text[this.pos] ?? "\0";
    this.pos += 1;
    if (ch === "\n") {
      this.line += 1;
      this.column = 1;
    } else if (ch === "\r") {
      if (this.peek() !== "\n") {
        this.line += 1;
        this.column = 1;
      }
    } else {
      this.column += 1;
    }
    return ch;
  }

  private advanceCodePoint(): string {
    const codePoint = this.peekCodePoint();
    for (let index = 0; index < codePoint.length; index++) {
      this.advance();
    }
    return codePoint;
  }

  private makeToken(kind: TokenKind, value: string, lexeme: string, start: VelaPosition, end?: VelaPosition): Token {
    return {
      kind,
      value,
      lexeme,
      range: makeRange(this.uri, start, end ?? this.currentPosition()),
    };
  }

  private pushToken(kind: TokenKind, value: string, lexeme: string, start: VelaPosition): void {
    const token = this.makeToken(kind, value, lexeme, start);
    this.tokens.push(token);
    this.allTokens.push(token);
    this.trackAsmContext(kind);
  }

  private trackAsmContext(kind: TokenKind): void {
    if (this.asmState === "body") {
      if (kind === TokenKind.RBrace) {
        this.asmState = "source";
      }
      return;
    }

    if (this.asmState === "source") {
      if (kind === TokenKind.KwAsm) {
        this.asmState = "header";
      }
      return;
    }

    if (this.asmState === "header") {
      if (kind === TokenKind.LParen) {
        this.asmState = "bindings";
        this.asmParenDepth = 1;
      } else if (kind !== TokenKind.KwAsm) {
        this.asmState = "source";
      }
      return;
    }

    if (this.asmState === "bindings") {
      if (kind === TokenKind.LParen) {
        this.asmParenDepth += 1;
      } else if (kind === TokenKind.RParen) {
        this.asmParenDepth -= 1;
        if (this.asmParenDepth === 0) {
          this.asmState = "bodyOpen";
        }
      }
      return;
    }

    if (kind === TokenKind.LBrace) {
      this.asmState = "body";
    } else {
      this.asmState = "source";
    }
  }

  private static isShiftCore(value: string): boolean {
    return Lexer.shiftMnemonics.has(value)
      || (value.endsWith("S") && Lexer.shiftMnemonics.has(value.slice(0, -1)));
  }

  private static isShiftOpcode(value: string): boolean {
    const upper = value.toUpperCase();
    // Match CPU decode fallback ordering. In particular, LSLS is LSL with
    // the flag bit, not the unrelated LS condition suffix.
    if (Lexer.isShiftCore(upper)) {
      return true;
    }
    return Lexer.conditionCodes.has(upper.slice(-2))
      && Lexer.isShiftCore(upper.slice(0, -2));
  }

  private asmTokensOnCurrentLine(): Token[] {
    const lineTokens: Token[] = [];
    for (let index = this.tokens.length - 1; index >= 0; index--) {
      const token = this.tokens[index]!;
      if (token.range.start.line !== this.line || token.kind === TokenKind.LBrace) {
        break;
      }
      lineTokens.push(token);
    }
    return lineTokens.reverse();
  }

  private hashIsShiftAmount(): boolean {
    if (this.asmState !== "body") {
      return false;
    }
    const lineTokens = this.asmTokensOnCurrentLine();
    if (lineTokens.length === 0) {
      return false;
    }

    const previous = lineTokens.at(-1)!;
    if (previous.kind === TokenKind.Identifier && Lexer.shiftMnemonics.has(previous.value.toUpperCase())) {
      return true;
    }

    const opcode = lineTokens[0];
    return opcode?.kind === TokenKind.Identifier
      && Lexer.isShiftOpcode(opcode.value)
      && previous.kind === TokenKind.Comma;
  }

  private scanAsmImmediate(start: VelaPosition): boolean {
    if (!this.hashIsShiftAmount()) {
      return false;
    }
    const match = /^#[ \t]*(?:[vV][bB][ \t]*[+-]?[01](?:_?[01])*|[vV][ \t]*[+-]?[0-9](?:_?[0-9])*|[+-]?[0-9](?:_?[0-9])*)/u.exec(
      this.text.slice(this.pos),
    );
    if (!match) {
      return false;
    }
    const lexeme = match[0];
    const following = this.text[this.pos + lexeme.length] ?? "";
    if (following !== "" && /[\p{L}\p{N}_]/u.test(following)) {
      return false;
    }
    for (let index = 0; index < lexeme.length; index++) {
      this.advance();
    }
    this.pushToken(TokenKind.AsmImmediate, lexeme, lexeme, start);
    return true;
  }

  private pushTrivia(
    kind: TokenKind,
    value: string,
    lexeme: string,
    start: VelaPosition,
    commentKind: "ordinary" | "documentation" = "ordinary",
  ): void {
    this.allTokens.push({ ...this.makeToken(kind, value, lexeme, start), commentKind });
  }

  private addDiagnostic(code: string, message: string, start: VelaPosition, hint?: string): void {
    this.diagnostics.push({
      code,
      message,
      hint,
      severity: DiagnosticSeverity.Error,
      range: makeRange(this.uri, start, this.currentPosition()),
      source: "vela-lsp",
    });
  }

  private skipWhitespaceAndComments(): boolean {
    let consumed = false;
    while (!this.atEnd()) {
      const ch = this.peek();
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        consumed = true;
        this.advance();
        continue;
      }
      if (ch === "/" && this.peek(1) === "/") {
        consumed = true;
        this.scanLineComment();
        continue;
      }
      if (ch === "/" && this.peek(1) === "*") {
        consumed = true;
        this.scanBlockComment();
        continue;
      }
      break;
    }
    return consumed;
  }

  private scanLineComment(): void {
    const start = this.currentPosition();
    const begin = this.pos;
    while (!this.atEnd() && this.peek() !== "\r" && this.peek() !== "\n") {
      this.advance();
    }
    const lexeme = this.text.slice(begin, this.pos);
    this.pushTrivia(TokenKind.Comment, lexeme, lexeme, start);
  }

  private scanBlockComment(): void {
    const start = this.currentPosition();
    const begin = this.pos;
    const markerEnd = this.pos + "/*@docs".length;
    const afterMarker = this.text[markerEnd] ?? "";
    const documentation = this.text.startsWith("/*@docs", this.pos)
      && (afterMarker === "" || /\s/u.test(afterMarker) || (afterMarker === "*" && this.text[markerEnd + 1] === "/"));
    this.advance();
    this.advance();
    if (documentation) {
      for (let index = 0; index < "@docs".length; index++) {
        this.advance();
      }
    }
    const payloadStart = this.pos;
    while (!this.atEnd() && !(this.peek() === "*" && this.peek(1) === "/")) {
      this.advance();
    }
    const payloadEnd = this.pos;
    if (this.atEnd()) {
      const lexeme = this.text.slice(begin, this.pos);
      const value = documentation
        ? normalizeDocumentationPayload(this.text.slice(payloadStart, payloadEnd))
        : lexeme;
      this.pushTrivia(TokenKind.Comment, value, lexeme, start, documentation ? "documentation" : "ordinary");
      this.addDiagnostic(
        "vela.lex.unterminatedBlockComment",
        documentation ? "unterminated documentation block" : "unterminated block comment",
        start,
        "close the block with '*/'",
      );
      return;
    }
    this.advance();
    this.advance();
    const lexeme = this.text.slice(begin, this.pos);
    const value = documentation
      ? normalizeDocumentationPayload(this.text.slice(payloadStart, payloadEnd))
      : lexeme;
    this.pushTrivia(TokenKind.Comment, value, lexeme, start, documentation ? "documentation" : "ordinary");
  }

  private scanToken(): void {
    const start = this.currentPosition();
    if (this.peek() === "#" && this.scanAsmImmediate(start)) {
      return;
    }
    if (this.text.startsWith("...", this.pos)) {
      this.advance();
      this.advance();
      this.advance();
      this.pushToken(TokenKind.Ellipsis, "...", "...", start);
      return;
    }
    const two = `${this.peek()}${this.peek(1)}`;
    const twoKind = TWO_CHAR_TOKENS[two];
    if (twoKind) {
      this.advance();
      this.advance();
      this.pushToken(twoKind, two, two, start);
      return;
    }

    const one = this.peek();
    const oneKind = ONE_CHAR_TOKENS[one];
    if (oneKind) {
      this.advance();
      this.pushToken(oneKind, one, one, start);
      return;
    }

    if (one === '"') {
      this.scanString(start);
      return;
    }
    if (one === "'") {
      this.scanChar(start);
      return;
    }
    if (isDigit(one)) {
      this.scanNumber(start);
      return;
    }
    if (isIdentifierStart(this.peekCodePoint())) {
      this.scanIdentifier(start);
      return;
    }

    const unexpected = this.advanceCodePoint();
    this.addDiagnostic(
      "vela.lex.unexpectedCharacter",
      `unexpected character ${pythonCharRepr(unexpected)}`,
      start,
      "remove the character or replace it with a valid Vela token",
    );
    if (unexpected === "#" && this.asmState === "body") {
      this.skipAsmOperandRest();
    }
  }

  /**
   * The rest of an ASM operand whose `#` was rejected belongs to that one error: lexing it again
   * would report the same operand twice (as a shift amount or as a malformed number).
   */
  private skipAsmOperandRest(): void {
    while (!this.atEnd() && !",}]\r\n".includes(this.peek()) && !(this.peek() === "/" && (this.peek(1) === "/" || this.peek(1) === "*"))) {
      this.advanceCodePoint();
    }
  }

  private scanString(start: VelaPosition): void {
    let lexeme = this.advance();
    let value = "";
    while (!this.atEnd() && this.peek() !== '"') {
      if (this.peek() === "\r" || this.peek() === "\n") {
        this.addDiagnostic(
          "vela.lex.unterminatedString",
          "unterminated string literal",
          start,
          "close the string literal before the end of the line",
        );
        this.pushToken(TokenKind.StringLiteral, value, lexeme, start);
        return;
      }
      if (this.peek() === "\\") {
        lexeme += this.advance();
        if (this.atEnd()) {
          this.addDiagnostic(
            "vela.lex.unterminatedString",
            "unterminated string literal",
            start,
            "complete the escape sequence and close the string literal",
          );
          this.pushToken(TokenKind.StringLiteral, value, lexeme, start);
          return;
        }
        const esc = this.advance();
        lexeme += esc;
        value += decodeEscape(esc, '"');
      } else {
        const ch = this.advance();
        lexeme += ch;
        value += ch;
      }
    }
    if (this.atEnd()) {
      this.addDiagnostic(
        "vela.lex.unterminatedString",
        "unterminated string literal",
        start,
        "close the string literal with a double quote",
      );
      this.pushToken(TokenKind.StringLiteral, value, lexeme, start);
      return;
    }
    lexeme += this.advance();
    this.pushToken(TokenKind.StringLiteral, value, lexeme, start);
  }

  private scanChar(start: VelaPosition): void {
    let lexeme = this.advance();
    let value = "";
    if (this.atEnd() || this.peek() === "'") {
      this.addDiagnostic(
        "vela.lex.emptyChar",
        "empty char literal",
        start,
        "provide exactly one character or escape sequence",
      );
      if (!this.atEnd() && this.peek() === "'") {
        lexeme += this.advance();
      }
      this.pushToken(TokenKind.CharLiteral, value, lexeme, start);
      return;
    }
    if (this.peek() === "\\") {
      lexeme += this.advance();
      if (this.atEnd()) {
        this.addDiagnostic(
          "vela.lex.unterminatedChar",
          "unterminated char literal",
          start,
          "complete the escape sequence and close the character literal",
        );
        this.pushToken(TokenKind.CharLiteral, value, lexeme, start);
        return;
      }
      const esc = this.advanceCodePoint();
      lexeme += esc;
      value = decodeEscape(esc, "'");
    } else {
      if (this.peek() === "\r" || this.peek() === "\n") {
        this.addDiagnostic(
          "vela.lex.unterminatedChar",
          "unterminated char literal",
          start,
          "close the character literal before the end of the line",
        );
        this.pushToken(TokenKind.CharLiteral, value, lexeme, start);
        return;
      }
      const ch = this.advanceCodePoint();
      lexeme += ch;
      value = ch;
    }
    if (this.atEnd() || this.peek() !== "'") {
      this.addDiagnostic(
        "vela.lex.unterminatedChar",
        "unterminated char literal",
        start,
        "close the character literal with a single quote",
      );
      this.pushToken(TokenKind.CharLiteral, value, lexeme, start);
      return;
    }
    lexeme += this.advance();
    this.pushToken(TokenKind.CharLiteral, value, lexeme, start);
  }

  private scanNumber(start: VelaPosition): void {
    const begin = this.pos;
    if (this.peek() === "0" && (this.peek(1) === "x" || this.peek(1) === "X")) {
      this.advance();
      this.advance();
      while (!this.atEnd() && /[0-9a-fA-F_]/.test(this.peek())) {
        this.advance();
      }
      const lexeme = this.text.slice(begin, this.pos);
      this.appendNumber(TokenKind.IntLiteral, lexeme, start, validHexInteger(lexeme));
      return;
    }
    if (this.peek() === "0" && (this.peek(1) === "b" || this.peek(1) === "B")) {
      this.advance();
      this.advance();
      while (!this.atEnd() && /[01_]/.test(this.peek())) {
        this.advance();
      }
      const lexeme = this.text.slice(begin, this.pos);
      this.appendNumber(TokenKind.IntLiteral, lexeme, start, validBinaryInteger(lexeme));
      return;
    }

    while (!this.atEnd() && /[0-9_]/.test(this.peek())) {
      this.advance();
    }
    let isFloatLiteral = false;
    if (!this.atEnd() && this.peek() === "." && this.peek(1) !== ".") {
      isFloatLiteral = true;
      this.advance();
      while (!this.atEnd() && /[0-9_]/.test(this.peek())) {
        this.advance();
      }
    }
    if (!this.atEnd() && (this.peek() === "e" || this.peek() === "E")) {
      isFloatLiteral = true;
      this.advance();
      if (!this.atEnd() && (this.peek() === "+" || this.peek() === "-")) {
        this.advance();
      }
      while (!this.atEnd() && /[0-9_]/.test(this.peek())) {
        this.advance();
      }
    }

    const lexeme = this.text.slice(begin, this.pos);
    if (isFloatLiteral) {
      this.appendNumber(TokenKind.FloatLiteral, lexeme, start, validFloat(lexeme));
    } else {
      this.appendNumber(TokenKind.IntLiteral, lexeme, start, validDecimalInteger(lexeme));
    }
  }

  private appendNumber(kind: TokenKind.IntLiteral | TokenKind.FloatLiteral, lexeme: string, start: VelaPosition, valid: boolean): void {
    if (!valid) {
      this.addDiagnostic(
        "vela.lex.invalidNumber",
        `invalid numeric literal ${JSON.stringify(lexeme)}`,
        start,
        "check the digits, prefix, exponent, and underscore separators",
      );
    }
    this.pushToken(kind, lexeme, lexeme, start);
  }

  private scanIdentifier(start: VelaPosition): void {
    const begin = this.pos;
    while (!this.atEnd() && isIdentifierContinue(this.peekCodePoint())) {
      this.advanceCodePoint();
    }
    const text = this.text.slice(begin, this.pos);
    this.pushToken(KEYWORDS[text] ?? TokenKind.Identifier, text, text, start);
  }
}

/** Python's `repr()` of one character, as the compiler prints it in `unexpected character {ch!r}`. */
function pythonCharRepr(ch: string): string {
  if (ch === "'") {
    return `"'"`;
  }
  if (ch === "\\") {
    return "'\\\\'";
  }
  // str.isprintable() is false for these categories (every separator except the ASCII space).
  if (/^(?:[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs})$/u.test(ch)) {
    const code = ch.codePointAt(0)!;
    const [prefix, width]: [string, number] = code < 0x100 ? ["x", 2] : code < 0x10000 ? ["u", 4] : ["U", 8];
    return `'\\${prefix}${code.toString(16).padStart(width, "0")}'`;
  }
  return `'${ch}'`;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentifierStart(ch: string): boolean {
  return ch === "_" || /^\p{L}$/u.test(ch);
}

function isIdentifierContinue(ch: string): boolean {
  return ch === "_" || /^[\p{L}\p{N}]$/u.test(ch);
}

function decodeEscape(ch: string, quote: '"' | "'"): string {
  const escapes: Record<string, string> = {
    n: "\n",
    t: "\t",
    "\\": "\\",
    "0": "\0",
  };
  escapes[quote] = quote;
  return escapes[ch] ?? ch;
}

function validUnderscoreDigits(text: string, digitPattern: string): boolean {
  return new RegExp(`^[${digitPattern}]+(?:_[${digitPattern}]+)*$`).test(text);
}

function validDecimalInteger(text: string): boolean {
  return validUnderscoreDigits(text, "0-9");
}

function validHexInteger(text: string): boolean {
  const digits = text.slice(2);
  return /^0[xX]/.test(text) && validUnderscoreDigits(digits.startsWith("_") ? digits.slice(1) : digits, "0-9a-fA-F");
}

function validBinaryInteger(text: string): boolean {
  const digits = text.slice(2);
  return /^0[bB]/.test(text) && validUnderscoreDigits(digits.startsWith("_") ? digits.slice(1) : digits, "01");
}

function validFloat(text: string): boolean {
  const dec = String.raw`\d+(?:_\d+)*`;
  const body = new RegExp(String.raw`^${dec}\.(?:${dec})?(?:[eE][+-]?${dec})?$`);
  const expOnly = new RegExp(String.raw`^${dec}[eE][+-]?${dec}$`);
  return (body.test(text) || expOnly.test(text)) && Number.isFinite(Number(text.replaceAll("_", "")));
}

export function normalizeDocumentationPayload(payload: string): string {
  const lines = payload.replace(/\r\n?|\n/gu, "\n").split("\n");
  while (lines.length > 0 && /^\s*$/u.test(lines[0]!)) {
    lines.shift();
  }
  while (lines.length > 0 && /^\s*$/u.test(lines.at(-1)!)) {
    lines.pop();
  }
  const nonBlank = lines.filter((line) => !/^\s*$/u.test(line));
  const commonIndent = nonBlank.length === 0
    ? 0
    : Math.min(...nonBlank.map((line) => /^[\t ]*/u.exec(line)?.[0].length ?? 0));
  return lines.map((line) => line.slice(Math.min(commonIndent, line.length))).join("\n").trim();
}
