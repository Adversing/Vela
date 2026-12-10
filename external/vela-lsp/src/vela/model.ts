import {
  Diagnostic,
  DiagnosticRelatedInformation,
  DiagnosticSeverity,
  Location,
  MarkupKind,
  Position,
  Range,
} from "vscode-languageserver/node";

export interface VelaPosition {
  line: number;
  column: number;
  offset: number;
}

export interface VelaRange {
  uri: string;
  start: VelaPosition;
  end: VelaPosition;
}

export function makePosition(line: number, column: number, offset: number): VelaPosition {
  return { line, column, offset };
}

export function makeRange(uri: string, start: VelaPosition, end: VelaPosition): VelaRange {
  return { uri, start, end: end.offset < start.offset ? start : end };
}

export function lspPosition(position: VelaPosition): Position {
  return Position.create(Math.max(0, position.line - 1), Math.max(0, position.column - 1));
}

export function lspRange(range: VelaRange | undefined): Range {
  if (!range) {
    return Range.create(0, 0, 0, 1);
  }
  return Range.create(lspPosition(range.start), lspPosition(range.end));
}

export function locationFromRange(range: VelaRange): Location {
  return Location.create(range.uri, lspRange(range));
}

export function containsOffset(range: VelaRange | undefined, offset: number): boolean {
  return !!range && range.start.offset <= offset && offset < range.end.offset;
}

/**
 * Caret-oriented containment for editor navigation. Syntax and semantic ranges
 * remain half-open through `containsOffset`; navigation may additionally probe
 * the right edge after disambiguating adjacent tokens.
 */
export function containsOffsetAtCaret(range: VelaRange | undefined, offset: number): boolean {
  return !!range && range.start.offset <= offset && offset <= range.end.offset;
}

export function rangeLength(range: VelaRange | undefined): number {
  return range ? Math.max(1, range.end.offset - range.start.offset) : 1;
}

export function offsetToVelaPosition(text: string, offset: number): VelaPosition {
  const target = Math.max(0, Math.min(text.length, offset));
  const offsets = lineOffsets(text);
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle]! > target) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  const line = Math.max(0, low - 1);
  const lineStart = offsets[line] ?? 0;
  const characterOffset = ensureBeforeEol(text, target, lineStart);
  return { line: line + 1, column: characterOffset - lineStart + 1, offset: target };
}

export function lspPositionToOffset(text: string, position: Position): number {
  const offsets = lineOffsets(text);
  const targetLine = Math.max(0, position.line);
  if (targetLine >= offsets.length) {
    return text.length;
  }
  const lineStart = offsets[targetLine] ?? 0;
  const nextLineStart = offsets[targetLine + 1] ?? text.length;
  const requested = Math.min(lineStart + Math.max(0, position.character), nextLineStart);
  return ensureBeforeEol(text, requested, lineStart);
}

// Position conversions run once per token; reuse the line table while the same text is queried.
let lineOffsetsCache: { text: string; offsets: number[] } | undefined;

function lineOffsets(text: string): number[] {
  if (lineOffsetsCache?.text === text) {
    return lineOffsetsCache.offsets;
  }
  const offsets = [0];
  for (let index = 0; index < text.length; index++) {
    const ch = text.charCodeAt(index);
    if (ch === 13 && text.charCodeAt(index + 1) === 10) {
      index += 1;
      offsets.push(index + 1);
    } else if (ch === 13 || ch === 10) {
      offsets.push(index + 1);
    }
  }
  lineOffsetsCache = { text, offsets };
  return offsets;
}

function ensureBeforeEol(text: string, offset: number, lineStart: number): number {
  let result = offset;
  while (result > lineStart) {
    const ch = text.charCodeAt(result - 1);
    if (ch !== 13 && ch !== 10) {
      break;
    }
    result -= 1;
  }
  return result;
}

export enum TokenKind {
  IntLiteral = "INT_LITERAL",
  FloatLiteral = "FLOAT_LITERAL",
  StringLiteral = "STRING_LITERAL",
  CharLiteral = "CHAR_LITERAL",
  AsmImmediate = "ASM_IMMEDIATE",
  NullLiteral = "NULL_LITERAL",
  TrueLiteral = "TRUE_LITERAL",
  FalseLiteral = "FALSE_LITERAL",
  KwClass = "KW_CLASS",
  KwType = "KW_TYPE",
  KwSkeleton = "KW_SKELETON",
  KwAlias = "KW_ALIAS",
  KwIf = "KW_IF",
  KwElse = "KW_ELSE",
  KwFor = "KW_FOR",
  KwWhile = "KW_WHILE",
  KwRet = "KW_RET",
  KwImport = "KW_IMPORT",
  KwModule = "KW_MODULE",
  KwAsm = "KW_ASM",
  KwOnAlloc = "KW_ONALLOC",
  KwOnFree = "KW_ONFREE",
  KwPrimitive = "KW_PRIMITIVE",
  Identifier = "IDENTIFIER",
  Plus = "PLUS",
  Minus = "MINUS",
  Star = "STAR",
  Slash = "SLASH",
  Percent = "PERCENT",
  Eq = "EQ",
  Neq = "NEQ",
  Lt = "LT",
  Gt = "GT",
  Lte = "LTE",
  Gte = "GTE",
  And = "AND",
  Or = "OR",
  Not = "NOT",
  Ampersand = "AMPERSAND",
  Assign = "ASSIGN",
  PlusPlus = "PLUS_PLUS",
  MinusMinus = "MINUS_MINUS",
  PlusEq = "PLUS_EQ",
  MinusEq = "MINUS_EQ",
  StarEq = "STAR_EQ",
  SlashEq = "SLASH_EQ",
  Arrow = "ARROW",
  LParen = "LPAREN",
  RParen = "RPAREN",
  LBrace = "LBRACE",
  RBrace = "RBRACE",
  LBracket = "LBRACKET",
  RBracket = "RBRACKET",
  Semicolon = "SEMICOLON",
  Comma = "COMMA",
  Colon = "COLON",
  Dot = "DOT",
  DoubleColon = "DOUBLE_COLON",
  Ellipsis = "ELLIPSIS",
  TagOpen = "TAG_OPEN",
  TagClose = "TAG_CLOSE",
  Comment = "COMMENT",
  Eof = "EOF",
}

export const KEYWORDS: Record<string, TokenKind> = {
  alias: TokenKind.KwAlias,
  class: TokenKind.KwClass,
  else: TokenKind.KwElse,
  for: TokenKind.KwFor,
  if: TokenKind.KwIf,
  import: TokenKind.KwImport,
  module: TokenKind.KwModule,
  OnAlloc: TokenKind.KwOnAlloc,
  OnFree: TokenKind.KwOnFree,
  ret: TokenKind.KwRet,
  skeleton: TokenKind.KwSkeleton,
  type: TokenKind.KwType,
  while: TokenKind.KwWhile,
  ASM: TokenKind.KwAsm,
  primitive: TokenKind.KwPrimitive,
  null: TokenKind.NullLiteral,
  true: TokenKind.TrueLiteral,
  false: TokenKind.FalseLiteral,
};

export const KEYWORD_NAMES = [
  "alias",
  "class",
  "else",
  "for",
  "if",
  "import",
  "module",
  "OnAlloc",
  "OnFree",
  "ret",
  "skeleton",
  "type",
  "while",
  "ASM",
  "primitive",
  "null",
  "true",
  "false",
] as const;
/** The reserved type name of a method's return type. */
export const SELF_TYPE_NAME = "Self";
export const TAG_NAMES = ["get", "set", "static", "visible"] as const;
export const MODULE_TAG_NAMES = ["visible"] as const;
export const ASM_TAG_NAMES = ["in", "out"] as const;
export const ASM_REGISTER_NAMES = ["R0", "R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9"] as const;

export interface Token {
  kind: TokenKind;
  value: string;
  lexeme: string;
  range: VelaRange;
  commentKind?: "ordinary" | "documentation";
}

export interface VelaDiagnostic {
  code: string;
  message: string;
  severity: DiagnosticSeverity;
  range: VelaRange;
  source?: string;
  hint?: string;
  related?: { message: string; range: VelaRange }[];
  /** For an access to a private element: the id of the symbol that `[[visible]]` would publish. */
  privateSymbolId?: string;
  /** For a mismatch a `Cast<T>(...)` would convert: the T to write. */
  castTarget?: string;
}

export function toLspDiagnostic(diagnostic: VelaDiagnostic): Diagnostic {
  const lsp = Diagnostic.create(
    lspRange(diagnostic.range),
    diagnostic.hint ? `${diagnostic.message}\n${diagnostic.hint}` : diagnostic.message,
    diagnostic.severity,
    diagnostic.code,
    diagnostic.source ?? "vela",
    diagnostic.related?.map((item): DiagnosticRelatedInformation =>
      DiagnosticRelatedInformation.create(locationFromRange(item.range), item.message),
    ),
  );
  if (diagnostic.privateSymbolId || diagnostic.castTarget) {
    lsp.data = { privateSymbolId: diagnostic.privateSymbolId, castTarget: diagnostic.castTarget } satisfies DiagnosticData;
  }
  return lsp;
}

/** What a diagnostic carries for its code actions. */
export interface DiagnosticData {
  privateSymbolId?: string;
  castTarget?: string;
}

export interface BaseNode {
  kind: string;
  range: VelaRange;
  documentation?: string;
}

export interface ProgramNode extends BaseNode {
  kind: "Program";
  modules: ModuleDeclNode[];
}

/** A path as written, `a::b::C`: one name and one range per segment. */
export interface PathSegments {
  segments: string[];
  segmentRanges: VelaRange[];
}

/** The `[[...]]` list before a declaration; the checker validates it for the position. */
export interface TaggedNode {
  tags: string[];
  tagRanges: VelaRange[];
}

export interface ModuleDeclNode extends BaseNode, TaggedNode {
  kind: "ModuleDecl";
  name: string;
  nameRange: VelaRange;
  imports: ImportDeclNode[];
  /** Declarations, including nested modules, in source order. */
  body: DeclNode[];
}

/**
 * One import tree, `path`, `path::*` or `path::{list}`. `segments` is the path
 * this node adds to its parent's; a bare `*` inside braces has no segments.
 */
export interface ImportTreeNode extends BaseNode, PathSegments {
  kind: "ImportTree";
  /** The `*` ending this node, when it imports every element. */
  globRange?: VelaRange;
  /** The braced list ending this node, with the range of `{ ... }`. */
  list?: ImportTreeNode[];
  listRange?: VelaRange;
}

/** One leaf of an import tree: the full path of an element, or of a module or folder with `*`. */
export interface ImportItemNode extends BaseNode {
  kind: "ImportItem";
  path: string[];
  pathRanges: VelaRange[];
  glob: boolean;
  /** The tree node that ends with this item. */
  tree: ImportTreeNode;
}

export interface ImportDeclNode extends BaseNode {
  kind: "ImportDecl";
  tree: ImportTreeNode;
  items: ImportItemNode[];
}

export interface AliasDeclNode extends BaseNode, TaggedNode {
  kind: "AliasDecl";
  name: string;
  nameRange: VelaRange;
  targetType: TypeExprNode;
}

export interface VarDeclNode extends BaseNode, TaggedNode {
  kind: "VarDecl";
  typeExpr: TypeExprNode;
  name: string;
  nameRange: VelaRange;
  initializer?: ExprNode;
  generated?: boolean;
}

/** `T` or `T : Bound` in a generic parameter list. */
export interface GenericParamNode extends BaseNode {
  kind: "GenericParam";
  name: string;
  nameRange: VelaRange;
  /** The bound as written, a path to a class or `type`. */
  bound?: NamedTypeNode;
}

/** `primitive Name<params>?;`: a type whose representation the compiler supplies. */
export interface PrimitiveDeclNode extends BaseNode, TaggedNode {
  kind: "PrimitiveDecl";
  name: string;
  nameRange: VelaRange;
  genericParams: GenericParamNode[];
}

export interface FunctionDeclNode extends BaseNode, TaggedNode {
  kind: "FunctionDecl";
  /** None for OnAlloc and OnFree. */
  returnType?: TypeExprNode;
  name: string;
  nameRange: VelaRange;
  params: ParamDeclNode[];
  body: StmtNode[];
  bodyBlock?: BlockStmtNode;
  /** A method of a `type`. */
  isSkeleton: boolean;
  /** False for `F(...);`: only an `[[intrinsic]]` prelude function has no body. */
  hasBody: boolean;
  /** `(...)`: an intrinsic taking the parameters of the effective OnAlloc. */
  variadic: boolean;
  genericParams: GenericParamNode[];
  /** OnAlloc only: `: Parent(args)` between the parameters and the body. */
  baseInit?: BaseInitNode;
  generated?: boolean;
}

export interface BaseInitNode extends BaseNode {
  kind: "BaseInit";
  parentType: NamedTypeNode;
  args: ArgumentNode[];
  /** The range of `(...)`. */
  argsRange: VelaRange;
}

/** One call argument: positional, or `name: value`. */
export interface ArgumentNode extends BaseNode {
  kind: "Argument";
  name?: string;
  nameRange?: VelaRange;
  value: ExprNode;
}

export interface ParamDeclNode extends BaseNode {
  kind: "ParamDecl";
  typeExpr: TypeExprNode;
  name: string;
  nameRange: VelaRange;
}

export interface ClassDeclNode extends BaseNode, TaggedNode {
  kind: "ClassDecl";
  name: string;
  nameRange: VelaRange;
  genericParams: GenericParamNode[];
  /** The parent as written: a class, a `type` or an instance. */
  parent?: NamedTypeNode;
  fields: VarDeclNode[];
  methods: FunctionDeclNode[];
  onAlloc?: FunctionDeclNode;
  onFree?: FunctionDeclNode;
}

export interface TypeDeclNode extends BaseNode, TaggedNode {
  kind: "TypeDecl";
  name: string;
  nameRange: VelaRange;
  parent?: NamedTypeNode;
  methods: FunctionDeclNode[];
}

export type DeclNode =
  | ModuleDeclNode
  | AliasDeclNode
  | VarDeclNode
  | FunctionDeclNode
  | ClassDeclNode
  | TypeDeclNode
  | PrimitiveDeclNode;

export type TypeExprNode = NamedTypeNode | MissingTypeNode;

/**
 * A named type with optional type arguments: `I16`, `geo::Point`, `Ptr<Array<P>>`.
 * `name` joins the segments with `::`; `nameRange` covers the path.
 */
export interface NamedTypeNode extends BaseNode, PathSegments {
  kind: "NamedType";
  name: string;
  nameRange: VelaRange;
  args: TypeExprNode[];
}

export interface MissingTypeNode extends BaseNode {
  kind: "MissingType";
  name: "<missing>";
}

export type StmtNode =
  | VarDeclNode
  | ExprStmtNode
  | ReturnStmtNode
  | IfStmtNode
  | ForStmtNode
  | WhileStmtNode
  | AssignmentStmtNode
  | AsmBlockNode
  | BlockStmtNode;

export interface BlockStmtNode extends BaseNode {
  kind: "BlockStmt";
  body: StmtNode[];
}

export interface ExprStmtNode extends BaseNode {
  kind: "ExprStmt";
  expr: ExprNode;
}

export interface ReturnStmtNode extends BaseNode {
  kind: "ReturnStmt";
  value?: ExprNode;
}

export interface IfStmtNode extends BaseNode {
  kind: "IfStmt";
  condition: ExprNode;
  thenBlock: BlockStmtNode;
  thenBody: StmtNode[];
  elseBlock?: BlockStmtNode;
  elseBody: StmtNode[];
}

export interface ForStmtNode extends BaseNode {
  kind: "ForStmt";
  init?: StmtNode;
  condition?: ExprNode;
  update?: StmtNode;
  bodyBlock: BlockStmtNode;
  body: StmtNode[];
}

export interface WhileStmtNode extends BaseNode {
  kind: "WhileStmt";
  condition: ExprNode;
  bodyBlock: BlockStmtNode;
  body: StmtNode[];
}

export interface AssignmentStmtNode extends BaseNode {
  kind: "Assignment";
  target: ExprNode;
  value: ExprNode;
  op: string;
}

export interface AsmBlockNode extends BaseNode {
  kind: "AsmBlock";
  bindings: AsmBindingNode[];
  inputs: AsmBindingNode[];
  outputs: AsmBindingNode[];
  body: string[];
  /** The tokens of each `body` line. */
  bodyTokens: Token[][];
}

export interface AsmBindingNode extends BaseNode {
  kind: "AsmBinding";
  direction: "in" | "out";
  tags: string[];
  tagRanges: VelaRange[];
  register: string;
  registerRange: VelaRange;
  variable: string;
  variableRange: VelaRange;
}

export interface BaseExprNode extends BaseNode {
  inferredType?: VelaType;
  declaredType?: TypeExprNode;
}

export type ExprNode =
  | IntLiteralNode
  | FloatLiteralNode
  | StringLiteralNode
  | CharLiteralNode
  | NullLiteralNode
  | BoolLiteralNode
  | IdentifierExprNode
  | BinaryExprNode
  | UnaryExprNode
  | CallExprNode
  | MethodCallExprNode
  | FieldAccessExprNode
  | IndexExprNode
  | DerefExprNode
  | AddressOfExprNode
  | MultiDispatchExprNode
  | MissingExprNode;

export interface IntLiteralNode extends BaseExprNode {
  kind: "IntLiteral";
  value: number;
}

export interface FloatLiteralNode extends BaseExprNode {
  kind: "FloatLiteral";
  value: number;
}

export interface StringLiteralNode extends BaseExprNode {
  kind: "StringLiteral";
  value: string;
}

export interface CharLiteralNode extends BaseExprNode {
  kind: "CharLiteral";
  value: string;
}

export interface NullLiteralNode extends BaseExprNode {
  kind: "NullLiteral";
}

export interface BoolLiteralNode extends BaseExprNode {
  kind: "BoolLiteral";
  value: boolean;
}

/**
 * A name or a path, `x`, `geo::Area` or `Counter::created`: `name` joins the segments
 * with `::`. `segmentArgs` holds the `<...>` written after a segment, by segment index.
 */
export interface IdentifierExprNode extends BaseExprNode, PathSegments {
  kind: "IdentifierExpr";
  name: string;
  nameRange: VelaRange;
  segmentArgs: Map<number, TypeExprNode[]>;
}

export interface BinaryExprNode extends BaseExprNode {
  kind: "BinaryExpr";
  op: string;
  left: ExprNode;
  right: ExprNode;
  operatorRange: VelaRange;
}

export interface UnaryExprNode extends BaseExprNode {
  kind: "UnaryExpr";
  op: string;
  operand: ExprNode;
  operatorRange: VelaRange;
}

/** `path<types>(args)`: functions, static methods and the prelude functions. */
export interface CallExprNode extends BaseExprNode {
  kind: "CallExpr";
  callee: IdentifierExprNode;
  typeArgs: TypeExprNode[];
  /** The type arguments of a call of a generic function, written or inferred; set by the checker. */
  inferredTypeArgs?: VelaType[];
  args: ArgumentNode[];
  /** The range of `(...)`. */
  argsRange: VelaRange;
}

export interface MethodCallExprNode extends BaseExprNode {
  kind: "MethodCallExpr";
  obj: ExprNode;
  method: string;
  methodRange: VelaRange;
  args: ArgumentNode[];
  argsRange: VelaRange;
}

export interface FieldAccessExprNode extends BaseExprNode {
  kind: "FieldAccessExpr";
  obj: ExprNode;
  fieldName: string;
  fieldRange: VelaRange;
}

export interface IndexExprNode extends BaseExprNode {
  kind: "IndexExpr";
  obj: ExprNode;
  index: ExprNode;
}

export interface DerefExprNode extends BaseExprNode {
  kind: "DerefExpr";
  operand: ExprNode;
  operatorRange: VelaRange;
}

export interface AddressOfExprNode extends BaseExprNode {
  kind: "AddressOfExpr";
  operand: ExprNode;
  operatorRange: VelaRange;
}

export interface MultiDispatchExprNode extends BaseExprNode {
  kind: "MultiDispatchExpr";
  targets: ExprNode[];
  method: string;
  methodRange: VelaRange;
  args: ArgumentNode[];
  argsRange: VelaRange;
}

export interface MissingExprNode extends BaseExprNode {
  kind: "MissingExpr";
}

/** The types of the checker (src/semantic/types.py). */
export type VelaType =
  | { kind: "void" }
  | { kind: "int"; bits: 8 | 16; signed: boolean }
  | { kind: "float"; bits: 16 }
  /** `B8`: one byte holding 0 or 1. */
  | { kind: "bool" }
  | PtrType
  | RefType
  | ClassType
  | InterfaceType
  | TypeParamType
  /** `Self` in a method's return type: the static class of the receiver at each call. */
  | { kind: "self" }
  | { kind: "unknown"; name: string };

/** `Ptr<T>`: the address of values of type T; indexable; may be null. `display` is an alias spelling. */
export interface PtrType {
  kind: "ptr";
  inner: VelaType;
  display?: string;
}

/** `Ref<T>`: a reference to an object of class or `type` T, never null. */
export interface RefType {
  kind: "ref";
  inner: VelaType;
  display?: string;
}

/**
 * A class: one object per class (and per generic instance), identified by `key`, its full path
 * (`pkg::geo::Point`, `stdlib::types::array::Array<app::P>`). `name` is the spelling messages use;
 * an alias spelling is a copy whose prototype is the class object, so it sees the layout filled later.
 */
export interface ClassType {
  kind: "class";
  key: string;
  name: string;
  /** The parent class: the declared one, else Storeable (none for Storeable itself). */
  parent?: ClassType;
  /** The `type` the class declares as its parent. */
  interface?: InterfaceType;
  /** Instance fields, inherited ones first, with their byte offsets (vtable at 0). */
  fields: ClassFieldInfo[];
  methods: string[];
  size: number;
  vtable: Record<string, number>;
  /** OnFree in the chain, or a field that needs destruction: such objects are not copyable. */
  destructible: boolean;
  laidOut: boolean;
  /** A generic class's instance: the template's key and the type arguments. */
  template?: string;
  args: VelaType[];
}

/** A `type`: identified by `key`, its full path; `name` is the spelling messages use. */
export interface InterfaceType {
  kind: "interface";
  key: string;
  name: string;
  methods: string[];
  /** The `type` this one extends. */
  parent?: InterfaceType;
}

/** A generic parameter seen opaquely in its generic body. */
export interface TypeParamType {
  kind: "typeParam";
  name: string;
  /** Key of the generic class or function declaring it. */
  owner: string;
  bound?: ClassType | InterfaceType;
}

export interface ClassFieldInfo {
  name: string;
  type: VelaType;
  declaredType?: TypeExprNode;
  range: VelaRange;
  offset?: number;
}

export const U0: VelaType = { kind: "void" };
export const U8: VelaType = { kind: "int", bits: 8, signed: false };
export const I8: VelaType = { kind: "int", bits: 8, signed: true };
export const U16: VelaType = { kind: "int", bits: 16, signed: false };
export const I16: VelaType = { kind: "int", bits: 16, signed: true };
export const F16: VelaType = { kind: "float", bits: 16 };
export const B8: VelaType = { kind: "bool" };
export const SELF: VelaType = { kind: "self" };
export const NULL_PTR: VelaType = { kind: "ptr", inner: U0 };
export const UNKNOWN: VelaType = { kind: "unknown", name: "<unknown>" };

export function typeToString(type: VelaType | undefined): string {
  if (!type) {
    return "<unknown>";
  }
  switch (type.kind) {
    case "void":
      return "U0";
    case "int":
      return `${type.signed ? "I" : "U"}${type.bits}`;
    case "float":
      return `F${type.bits}`;
    case "bool":
      return "B8";
    case "ptr":
      return type.display ?? `Ptr<${typeToString(type.inner)}>`;
    case "ref":
      return type.display ?? `Ref<${typeToString(type.inner)}>`;
    case "class":
    case "interface":
    case "typeParam":
    case "unknown":
      return type.name;
    case "self":
      return "Self";
  }
}

/** A type expression as written: `Array<P>`, `geo::Point`. */
export function typeExprText(texpr: TypeExprNode): string {
  if (texpr.kind === "MissingType") {
    return texpr.name;
  }
  return texpr.args.length ? `${texpr.name}<${texpr.args.map(typeExprText).join(", ")}>` : texpr.name;
}

/** Render a declaration with its source spelling when it has one. */
export function sourceTypeToString(type: VelaType | undefined, declaredType?: TypeExprNode): string {
  return declaredType?.kind === "NamedType" ? typeExprText(declaredType) : typeToString(type);
}

export function isNumeric(type: VelaType): boolean {
  return type.kind === "int" || type.kind === "float";
}

export function isFloat(type: VelaType): boolean {
  return type.kind === "float";
}

export function isInteger(type: VelaType): boolean {
  return type.kind === "int";
}

/** A value of a class (or `type`) type: stored inline, never in a register. */
export function isObject(type: VelaType): type is ClassType | InterfaceType {
  return type.kind === "class" || type.kind === "interface";
}

export function isAddress(type: VelaType): type is PtrType | RefType {
  return type.kind === "ptr" || type.kind === "ref";
}

/** Type identity, as the checker's type equality: spellings and layout do not take part. */
export function typeEquals(left: VelaType, right: VelaType): boolean {
  switch (left.kind) {
    case "int":
      return right.kind === "int" && left.bits === right.bits && left.signed === right.signed;
    case "float":
      return right.kind === "float" && left.bits === right.bits;
    case "ptr":
    case "ref":
      return right.kind === left.kind && typeEquals(left.inner, right.inner);
    case "class":
    case "interface":
      return right.kind === left.kind && left.key === right.key;
    case "typeParam":
      return right.kind === "typeParam" && left.name === right.name && left.owner === right.owner;
    default:
      return left.kind === right.kind;
  }
}

/** The same class or `type` spelled `display` in messages; it shares the layout filled later. */
export function spelled(type: VelaType, display: string): VelaType {
  if (type.kind === "class" || type.kind === "interface") {
    return Object.assign(Object.create(type) as typeof type, { name: display });
  }
  if (type.kind === "ptr" || type.kind === "ref") {
    return { ...type, display };
  }
  return type;
}

/** `type` without alias names: an inferred type, such as an address, has no declared spelling. */
export function unspelled(type: VelaType): VelaType {
  if (type.kind === "ptr" || type.kind === "ref") {
    return { kind: type.kind, inner: unspelled(type.inner) };
  }
  if (type.kind === "class" || type.kind === "interface") {
    return canonical(type);
  }
  return type;
}

/** The class or `type` object itself, under any alias spelling. */
export function canonical<T extends ClassType | InterfaceType>(type: T): T {
  let current = type;
  while (!Object.hasOwn(current, "kind")) {
    current = Object.getPrototypeOf(current) as T;
  }
  return current;
}

/**
 * Whether `source` (a class or `type`) is `target` or derives from it: classes derive from their
 * parent class and their `type` parent; a `type` from the `type` it extends.
 */
export function isSubtype(source: VelaType, target: VelaType): boolean {
  if (typeEquals(source, target)) {
    return true;
  }
  if (source.kind === "class") {
    return [source.parent, source.interface].some((up) => up !== undefined && isSubtype(up, target));
  }
  if (source.kind === "interface") {
    return source.parent !== undefined && isSubtype(source.parent, target);
  }
  return false;
}

/** `type` with `Self` replaced by `cls`. */
export function substituteSelf(type: VelaType, cls: VelaType | undefined): VelaType {
  if (!cls) {
    return type;
  }
  if (type.kind === "self") {
    return cls;
  }
  if (type.kind === "ptr" || type.kind === "ref") {
    return { kind: type.kind, inner: substituteSelf(type.inner, cls) };
  }
  return type;
}

export function containsSelf(type: VelaType): boolean {
  return type.kind === "self" || (isAddress(type) && containsSelf(type.inner));
}

/** Pointee conversion of an upcast: D to B when D derives from B (`Self` is the current class). */
function upcast(source: VelaType, target: VelaType, selfClass: VelaType | undefined): boolean {
  if (typeEquals(source, target)) {
    return true;
  }
  const actual = source.kind === "self" ? selfClass : source;
  return actual !== undefined && isSubtype(actual, target) && target.kind !== "self";
}

/**
 * Whether a `source` value converts implicitly to `target`. `selfClass` is the class whose method
 * is being checked: there `Ref<Self>` converts to `Ref` of that class and of its ancestors. An
 * unknown type, which a reported error left, converts both ways.
 */
export function typesCompatible(target: VelaType, source: VelaType, selfClass?: VelaType): boolean {
  if (target.kind === "unknown" || source.kind === "unknown" || typeEquals(target, source)) {
    return true;
  }
  // Signed-to-unsigned is always explicit; unsigned-to-signed only when every value fits.
  if (target.kind === "int" && source.kind === "int") {
    if (target.signed === source.signed) {
      return target.bits >= source.bits;
    }
    return target.signed && target.bits > source.bits;
  }
  if (target.kind === "float" && source.kind === "float") {
    return true;
  }
  if (target.kind === "ref") {
    return source.kind === "ref" && upcast(source.inner, target.inner, selfClass);
  }
  if (target.kind === "ptr" && isAddress(source)) {
    if (target.inner.kind === "void" || (source.kind === "ptr" && source.inner.kind === "void")) {
      return true;
    }
    if (isObject(target.inner) || target.inner.kind === "self") {
      return upcast(source.inner, target.inner, selfClass);
    }
    return typeEquals(target.inner, source.inner);
  }
  return false;
}

export function markdown(value: string): { kind: MarkupKind; value: string } {
  return { kind: MarkupKind.Markdown, value };
}

export type SymbolKindName =
  | "module"
  | "folder"
  | "import"
  | "alias"
  | "class"
  | "type"
  | "field"
  | "method"
  | "function"
  | "global"
  | "local"
  | "param"
  | "primitive"
  | "typeParam"
  | "keyword"
  | "tag"
  | "register";

export interface VelaSymbol {
  id: string;
  name: string;
  kind: SymbolKindName;
  type: VelaType;
  declaredType?: TypeExprNode;
  uri: string;
  range: VelaRange;
  selectionRange: VelaRange;
  /**
   * Full path identity, as the analysis reached it: `pkg::geo::Point` for a module
   * element, `pkg::geo::Point.Area` for a member, `pkg::geo` for a module or folder.
   */
  key?: string;
  /** Full path of the module declaring the symbol (of its class, for a member). */
  moduleName?: string;
  className?: string;
  /** Id of the class or `type` symbol declaring a member. */
  ownerId?: string;
  /**
   * Ids of a class's or `type`'s direct supertypes: the declared parent, and Storeable for a
   * class whose parent class is the implicit root.
   */
  superIds?: string[];
  /** Reachable from other modules: `[[visible]]`, a public method, or a top-level module. */
  visible?: boolean;
  params?: { name: string; type: VelaType; declaredType?: TypeExprNode; range: VelaRange }[];
  returnType?: VelaType;
  defaultLibrary?: boolean;
  generated?: boolean;
  documentation?: string;
  decl?: DeclNode | ModuleDeclNode | ParamDeclNode | GenericParamNode;
}

export interface VelaReference {
  symbolId: string;
  name: string;
  range: VelaRange;
  uri: string;
  write?: boolean;
}

export interface AnalysisResult {
  uri: string;
  diagnostics: VelaDiagnostic[];
  symbols: VelaSymbol[];
  references: VelaReference[];
  expressionTypes: { range: VelaRange; type: VelaType }[];
  visibleSymbols: VelaSymbol[];
  callEdges: { from: VelaSymbol; to: VelaSymbol; range: VelaRange }[];
  /** Each module of the file, innermost last, with the names its code reaches without a path. */
  moduleScopes: ModuleScope[];
  /**
   * Every other file the analysis loaded, by uri, with the range of this file whose name or
   * import first reached it, directly or through another loaded file.
   */
  dependencies: { uri: string; range: VelaRange }[];
}

/**
 * A module of an analyzed file: its declaration's range, its full path, and the element each
 * name reaches from its code (own declarations and imports, `*` imports, enclosing modules).
 */
export interface ModuleScope {
  range: VelaRange;
  key: string;
  names: Map<string, VelaSymbol>;
}

export interface ParseResult {
  uri: string;
  text: string;
  tokens: Token[];
  allTokens: Token[];
  diagnostics: VelaDiagnostic[];
  program: ProgramNode;
}
