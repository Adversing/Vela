import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  AliasDeclNode,
  ArgumentNode,
  AsmBindingNode,
  AsmBlockNode,
  AssignmentStmtNode,
  BaseInitNode,
  BinaryExprNode,
  BlockStmtNode,
  BoolLiteralNode,
  CallExprNode,
  CharLiteralNode,
  ClassDeclNode,
  DeclNode,
  ExprNode,
  ExprStmtNode,
  FieldAccessExprNode,
  FloatLiteralNode,
  ForStmtNode,
  FunctionDeclNode,
  GenericParamNode,
  IdentifierExprNode,
  IfStmtNode,
  ImportDeclNode,
  ImportItemNode,
  ImportTreeNode,
  IndexExprNode,
  IntLiteralNode,
  MethodCallExprNode,
  MissingExprNode,
  MissingTypeNode,
  ModuleDeclNode,
  MultiDispatchExprNode,
  NamedTypeNode,
  NullLiteralNode,
  ParamDeclNode,
  ParseResult,
  PathSegments,
  PrimitiveDeclNode,
  ProgramNode,
  ReturnStmtNode,
  StmtNode,
  StringLiteralNode,
  Token,
  TokenKind,
  TypeDeclNode,
  TypeExprNode,
  UnaryExprNode,
  VarDeclNode,
  VelaDiagnostic,
  VelaRange,
  WhileStmtNode,
  makeRange,
} from "./model.js";

interface ParsedTags {
  tags: string[];
  ranges: VelaRange[];
}

const NO_TAGS: ParsedTags = { tags: [], ranges: [] };

const DECL_SYNC = new Set<TokenKind>([
  TokenKind.KwImport,
  TokenKind.KwModule,
  TokenKind.KwAlias,
  TokenKind.KwClass,
  TokenKind.KwType,
  TokenKind.KwPrimitive,
  TokenKind.TagOpen,
  TokenKind.Identifier,
  TokenKind.RBrace,
  TokenKind.Eof,
]);

const STMT_SYNC = new Set<TokenKind>([
  TokenKind.Semicolon,
  TokenKind.RBrace,
  TokenKind.KwRet,
  TokenKind.KwIf,
  TokenKind.KwFor,
  TokenKind.KwWhile,
  TokenKind.KwAsm,
  TokenKind.Eof,
]);

const ASSIGNMENT_OPS: Partial<Record<TokenKind, string>> = {
  [TokenKind.Assign]: "=",
  [TokenKind.PlusEq]: "+=",
  [TokenKind.MinusEq]: "-=",
  [TokenKind.StarEq]: "*=",
  [TokenKind.SlashEq]: "/=",
};

export class Parser {
  private pos = 0;
  private readonly diagnostics: VelaDiagnostic[];

  constructor(
    private readonly tokens: Token[],
    diagnostics: VelaDiagnostic[] = [],
    private readonly uri: string = tokens[0]?.range.uri ?? "",
    private readonly text = "",
    private readonly allTokens: Token[] = tokens,
  ) {
    this.diagnostics = [...diagnostics];
  }

  parse(): ParseResult {
    const start = this.current().range.start;
    const modules: ModuleDeclNode[] = [];
    while (!this.at(TokenKind.Eof)) {
      const documentation = this.documentationBefore(this.current().range.start.offset);
      const moduleStart = this.pos;
      const parsedTags = this.at(TokenKind.TagOpen) ? this.parseTags() : NO_TAGS;
      if (this.at(TokenKind.KwModule)) {
        modules.push(this.parseModule(parsedTags, documentation));
      } else {
        this.pos = moduleStart;
        this.error(this.current(), "vela.parse.expectedModule", "expected 'module' declaration", "a Vela source file starts with module name { ... }");
        const imports: ImportDeclNode[] = [];
        const body: DeclNode[] = [];
        while (!this.at(TokenKind.Eof)) {
          const before = this.pos;
          if (this.at(TokenKind.KwImport)) {
            imports.push(this.parseImport());
          } else {
            const decl = this.parseTopLevelDecl();
            if (decl) {
              body.push(decl);
            }
          }
          this.ensureProgress(before);
        }
        modules.push({
          kind: "ModuleDecl",
          name: "<global>",
          nameRange: this.current().range,
          imports,
          body,
          tags: [],
          tagRanges: [],
          range: makeRange(this.uri, start, this.current().range.end),
        });
      }
    }
    const end = this.current().range.end;
    const program: ProgramNode = {
      kind: "Program",
      modules,
      range: makeRange(this.uri, start, end),
    };
    return {
      uri: this.uri,
      text: this.text,
      tokens: this.tokens,
      allTokens: this.allTokens,
      diagnostics: this.diagnostics,
      program,
    };
  }

  private current(): Token {
    return this.tokens[Math.min(this.pos, this.tokens.length - 1)]!;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  private at(...kinds: TokenKind[]): boolean {
    return kinds.includes(this.current().kind);
  }

  private advance(): Token {
    const token = this.current();
    if (this.pos < this.tokens.length - 1) {
      this.pos += 1;
    }
    return token;
  }

  private ensureProgress(previousPosition: number): void {
    if (this.pos === previousPosition && !this.at(TokenKind.Eof)) {
      this.advance();
    }
  }

  private match(...kinds: TokenKind[]): Token | undefined {
    if (!this.at(...kinds)) {
      return undefined;
    }
    return this.advance();
  }

  private expect(kind: TokenKind, message?: string): Token {
    if (this.at(kind)) {
      return this.advance();
    }
    const token = this.current();
    this.error(token, "vela.parse.expectedToken", message ?? `expected ${this.kindLabel(kind)}, got ${this.tokenLabel(token)}`, this.expectedHint(kind, token));
    return token;
  }

  private consumeExpected(kind: TokenKind, message?: string): Token | undefined {
    if (!this.at(kind)) {
      this.expect(kind, message);
      return undefined;
    }
    return this.advance();
  }

  private expectName(message: string): Token {
    return this.expect(TokenKind.Identifier, message);
  }

  private error(token: Token, code: string, message: string, hint?: string): void {
    // One error per token: what fails again at the token that just failed is a cascade of that error.
    const previous = this.diagnostics.at(-1);
    if (previous?.severity === DiagnosticSeverity.Error && previous.range.start.offset === token.range.start.offset && previous.range.uri === token.range.uri) {
      return;
    }
    this.diagnostics.push({
      code,
      message,
      hint,
      severity: DiagnosticSeverity.Error,
      range: token.range,
      source: "vela-lsp",
    });
  }

  private kindLabel(kind: TokenKind): string {
    const labels: Partial<Record<TokenKind, string>> = {
      [TokenKind.Semicolon]: "';'",
      [TokenKind.LBrace]: "'{'",
      [TokenKind.RBrace]: "'}'",
      [TokenKind.LParen]: "'('",
      [TokenKind.RParen]: "')'",
      [TokenKind.LBracket]: "'['",
      [TokenKind.RBracket]: "']'",
      [TokenKind.Comma]: "','",
      [TokenKind.Colon]: "':'",
      [TokenKind.Dot]: "'.'",
      [TokenKind.Lt]: "'<'",
      [TokenKind.Gt]: "'>'",
      [TokenKind.Identifier]: "identifier",
      [TokenKind.KwModule]: "'module'",
      [TokenKind.KwClass]: "'class'",
      [TokenKind.KwRet]: "'ret'",
      [TokenKind.Eof]: "end of file",
    };
    return labels[kind] ?? kind;
  }

  /** Spelled like the compiler's `_token_label`: `KIND ('value')`, the value quoted as Python's repr quotes it. */
  private tokenLabel(token: Token): string {
    if (token.kind === TokenKind.Eof) {
      return "end of file";
    }
    if (!token.value) {
      return token.kind;
    }
    const quote = token.value.includes("'") && !token.value.includes('"') ? '"' : "'";
    const escaped = token.value.replace(/\\/gu, "\\\\").replace(/\n/gu, "\\n").replace(/\r/gu, "\\r").replace(/\t/gu, "\\t").replaceAll(quote, `\\${quote}`);
    return `${token.kind} (${quote}${escaped}${quote})`;
  }

  private expectedHint(kind: TokenKind, token: Token): string | undefined {
    if (kind === TokenKind.Semicolon) {
      return "statements and declarations must end with ';'";
    }
    if (kind === TokenKind.RBrace && token.kind === TokenKind.Eof) {
      return "close the block with '}'";
    }
    if (kind === TokenKind.RParen) {
      return "close the argument list or condition with ')'";
    }
    if (kind === TokenKind.KwModule && token.kind === TokenKind.Identifier) {
      return "a Vela source file starts with a module declaration, for example: module app { ... }";
    }
    if (kind === TokenKind.Identifier && token.kind !== TokenKind.Identifier) {
      return "insert a name here";
    }
    return undefined;
  }

  private documentationBefore(offset: number): string | undefined {
    let low = 0;
    let high = this.allTokens.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.allTokens[middle]!.range.end.offset <= offset) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const previous = this.allTokens[low - 1];
    if (previous?.kind !== TokenKind.Comment || previous.commentKind !== "documentation") {
      return undefined;
    }
    return /^\s*$/u.test(this.text.slice(previous.range.end.offset, offset))
      ? previous.value
      : undefined;
  }

  private withDocumentation<T extends { documentation?: string }>(node: T, documentation: string | undefined): T {
    if (documentation !== undefined) {
      node.documentation = documentation;
    }
    return node;
  }

  private parseModule(parsedTags: ParsedTags = NO_TAGS, documentation?: string): ModuleDeclNode {
    const start = this.expect(TokenKind.KwModule);
    const nameToken = this.expectName("expected module name");
    this.expect(TokenKind.LBrace);
    const imports: ImportDeclNode[] = [];
    const body: DeclNode[] = [];
    while (!this.at(TokenKind.RBrace, TokenKind.Eof)) {
      const before = this.pos;
      if (this.at(TokenKind.KwImport)) {
        imports.push(this.parseImport());
      } else {
        const decl = this.parseTopLevelDecl();
        if (decl) {
          body.push(decl);
        }
      }
      this.ensureProgress(before);
    }
    const end = this.expect(TokenKind.RBrace);
    return this.withDocumentation<ModuleDeclNode>({
      kind: "ModuleDecl",
      name: nameToken.value || "<missing>",
      nameRange: nameToken.range,
      imports,
      body,
      tags: parsedTags.tags,
      tagRanges: parsedTags.ranges,
      range: combineRanges(start.range, end.range),
    }, documentation);
  }

  private parseImport(): ImportDeclNode {
    const documentation = this.documentationBefore(this.current().range.start.offset);
    const start = this.expect(TokenKind.KwImport);
    const items: ImportItemNode[] = [];
    const errorsBefore = this.diagnostics.length;
    const tree = this.parseImportTree([], [], items);
    if (this.diagnostics.length > errorsBefore) {
      // A malformed tree already has its error: skip only the rest of this import.
      while (!this.at(TokenKind.Semicolon, TokenKind.RBrace, TokenKind.Eof) && !this.isTopLevelDeclRecoveryStart()) {
        this.advance();
      }
    }
    let end = this.peek(-1);
    const semi = this.diagnostics.length > errorsBefore ? this.match(TokenKind.Semicolon) : this.consumeExpected(TokenKind.Semicolon);
    end = semi ?? end;
    return this.withDocumentation<ImportDeclNode>({
      kind: "ImportDecl",
      tree,
      items,
      range: combineRanges(start.range, end.range),
    }, documentation);
  }

  /** import-tree: path | path::* | path::{ import-list }, under the path of the enclosing lists. */
  private parseImportTree(prefix: string[], prefixRanges: VelaRange[], items: ImportItemNode[]): ImportTreeNode {
    const tree: ImportTreeNode = { kind: "ImportTree", segments: [], segmentRanges: [], range: this.current().range };
    const finish = (endRange: VelaRange): ImportTreeNode => {
      tree.range = combineRanges(tree.segmentRanges[0] ?? endRange, endRange);
      return tree;
    };
    while (true) {
      // `import foo::` followed by `Widget value;`: the name starts the next declaration. An item on the
      // line of its list's `{` or `,` is a segment, as the compiler reads it (`{geo Point;` misses a `}`).
      const previous = this.peek(-1);
      const listItem = (previous.kind === TokenKind.LBrace || previous.kind === TokenKind.Comma)
        && previous.range.end.line === this.current().range.start.line;
      const segment = !listItem && this.isTopLevelDeclRecoveryStart() ? undefined : this.matchPathSegment();
      if (!segment) {
        this.error(this.current(), "vela.parse.expectedImportSegment", "expected an import path segment", "write a folder, module or element name");
        return finish(this.peek(-1).range);
      }
      tree.segments.push(segment.value);
      tree.segmentRanges.push(segment.range);
      const path = [...prefix, ...tree.segments];
      const pathRanges = [...prefixRanges, ...tree.segmentRanges];
      if (!this.match(TokenKind.DoubleColon)) {
        items.push(importItem(path, pathRanges, false, segment.range, tree));
        return finish(segment.range);
      }
      if (this.at(TokenKind.Star)) {
        const star = this.advance();
        tree.globRange = star.range;
        items.push(importItem(path, pathRanges, true, star.range, tree));
        return finish(star.range);
      }
      if (this.at(TokenKind.LBrace)) {
        const close = this.parseImportList(tree, path, pathRanges, items);
        return finish(close);
      }
    }
  }

  /** import-list: { import-item (, import-item)* ,? } with import-item: import-tree | *. Returns its end. */
  private parseImportList(tree: ImportTreeNode, prefix: string[], prefixRanges: VelaRange[], items: ImportItemNode[]): VelaRange {
    const open = this.expect(TokenKind.LBrace);
    const list: ImportTreeNode[] = [];
    tree.list = list;
    do {
      if (this.at(TokenKind.Star)) {
        const star = this.advance();
        const glob: ImportTreeNode = { kind: "ImportTree", segments: [], segmentRanges: [], globRange: star.range, range: star.range };
        list.push(glob);
        items.push(importItem(prefix, prefixRanges, true, star.range, glob));
      } else if (this.atPathSegment()) {
        list.push(this.parseImportTree(prefix, prefixRanges, items));
      } else {
        this.error(this.current(), "vela.parse.expectedImportSegment", "expected an import path segment", "write a folder, module or element name, or '*'");
        break;
      }
    } while (this.match(TokenKind.Comma) && !this.at(TokenKind.RBrace));
    let end = this.peek(-1).range;
    if (this.at(TokenKind.RBrace)) {
      end = this.advance().range;
    } else {
      this.error(this.current(), "vela.parse.expectedToken", `expected '}', got ${this.tokenLabel(this.current())}`, "close the import list with '}'");
      // Keep the rest of the file: skip only what is left of this list.
      while (!this.at(TokenKind.RBrace, TokenKind.Semicolon, TokenKind.Eof) && !this.isTopLevelDeclRecoveryStart()) {
        this.advance();
      }
      if (this.at(TokenKind.RBrace)) {
        end = this.advance().range;
      }
    }
    tree.listRange = combineRanges(open.range, end);
    return end;
  }

  private atPathSegment(): boolean {
    return this.at(TokenKind.Identifier);
  }

  /** At `::` followed by a path segment. */
  private atPathSegmentAfterSeparator(): boolean {
    return this.at(TokenKind.DoubleColon) && this.peek(1).kind === TokenKind.Identifier;
  }

  /** A path segment: an identifier. */
  private matchPathSegment(): Token | undefined {
    return this.atPathSegment() ? this.advance() : undefined;
  }

  /** identifier (:: identifier)*, from `first` when the caller has consumed it. */
  private parsePath(first?: Token): PathSegments & { name: string; range: VelaRange } {
    const head = first ?? this.expect(TokenKind.Identifier);
    const segments = [head.value];
    const segmentRanges = [head.range];
    while (this.at(TokenKind.DoubleColon)) {
      const separator = this.current();
      if (!this.atPathSegmentAfterSeparator()) {
        // Like the compiler, the path ends before a `::` that no name follows: what comes next
        // reports `::` as unexpected. The empty segment marks the path as incomplete for the checker.
        segmentRanges.push(makeRange(this.uri, separator.range.start, separator.range.start));
        segments.push("");
        break;
      }
      this.advance();
      const segment = this.advance();
      segments.push(segment.value);
      segmentRanges.push(segment.range);
    }
    return {
      name: segments.join("::"),
      segments,
      segmentRanges,
      range: combineRanges(head.range, segmentRanges[segmentRanges.length - 1]!),
    };
  }

  private isTopLevelDeclRecoveryStart(): boolean {
    if (this.at(TokenKind.KwImport, TokenKind.KwModule, TokenKind.KwAlias, TokenKind.KwClass, TokenKind.KwType, TokenKind.KwPrimitive, TokenKind.TagOpen)) {
      return true;
    }
    return this.isTypeStart() && [TokenKind.Identifier, TokenKind.Lt].includes(this.peek(1).kind);
  }

  private parseTopLevelDecl(): DeclNode | undefined {
    const documentation = this.documentationBefore(this.current().range.start.offset);
    try {
      const parsedTags = this.at(TokenKind.TagOpen) ? this.parseTags() : NO_TAGS;
      if (this.at(TokenKind.KwModule)) {
        return this.parseModule(parsedTags, documentation);
      }
      let decl: DeclNode;
      if (this.at(TokenKind.KwAlias)) {
        decl = this.parseAlias();
      } else if (this.at(TokenKind.KwClass)) {
        decl = this.parseClass();
      } else if (this.at(TokenKind.KwType)) {
        decl = this.parseTypeDecl();
      } else if (this.at(TokenKind.KwPrimitive)) {
        decl = this.parsePrimitive();
      } else if (this.isTypeStart()) {
        decl = this.parseFuncOrVar();
      } else {
        this.error(this.current(), "vela.parse.unexpectedTopLevel", `unexpected token at module top level: ${this.tokenLabel(this.current())}`, "module bodies contain imports, nested modules, aliases, globals, functions, classes, and types");
        this.synchronize(DECL_SYNC);
        return undefined;
      }
      decl.tags = parsedTags.tags;
      decl.tagRanges = parsedTags.ranges;
      return this.withDocumentation(decl, documentation);
    } catch {
      this.synchronize(DECL_SYNC);
      return undefined;
    }
  }

  private parseTags(): ParsedTags {
    this.expect(TokenKind.TagOpen);
    const tags: string[] = [];
    const ranges: VelaRange[] = [];
    while (!this.at(TokenKind.TagClose, TokenKind.Eof)) {
      const tag = this.expect(TokenKind.Identifier);
      tags.push(tag.value);
      ranges.push(tag.range);
      if (!this.match(TokenKind.Comma)) {
        break;
      }
    }
    this.expect(TokenKind.TagClose);
    return { tags, ranges };
  }

  private parseAlias(): AliasDeclNode {
    const start = this.expect(TokenKind.KwAlias);
    const name = this.expect(TokenKind.Identifier);
    this.expect(TokenKind.Arrow, "expected '<-' in alias declaration");
    const targetType = this.parseTypeExpr();
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "AliasDecl",
      name: name.value,
      nameRange: name.range,
      targetType,
      tags: [],
      tagRanges: [],
      range: combineRanges(start.range, end.range),
    };
  }

  /** `: Parent` of a class or `type`: a type, an instance of a generic class too. */
  private parseParent(): NamedTypeNode | undefined {
    if (!this.match(TokenKind.Colon)) {
      return undefined;
    }
    const parent = this.parseTypeExpr();
    return parent.kind === "NamedType" ? parent : undefined;
  }

  /** `primitive Name<params>?;` */
  private parsePrimitive(): PrimitiveDeclNode {
    const start = this.expect(TokenKind.KwPrimitive);
    const name = this.expect(TokenKind.Identifier);
    const genericParams = this.at(TokenKind.Lt) ? this.parseGenericParams() : [];
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "PrimitiveDecl",
      name: name.value,
      nameRange: name.range,
      genericParams,
      tags: [],
      tagRanges: [],
      range: combineRanges(start.range, end.range),
    };
  }

  /** `< identifier (: qualified-name)? (, ...)* >` */
  private parseGenericParams(): GenericParamNode[] {
    this.expect(TokenKind.Lt);
    const params: GenericParamNode[] = [];
    do {
      const name = this.expect(TokenKind.Identifier);
      let bound: NamedTypeNode | undefined;
      if (this.match(TokenKind.Colon)) {
        const path = this.parsePath();
        bound = { kind: "NamedType", name: path.name, nameRange: path.range, segments: path.segments, segmentRanges: path.segmentRanges, args: [], range: path.range };
      }
      params.push({ kind: "GenericParam", name: name.value, nameRange: name.range, bound, range: combineRanges(name.range, bound?.range ?? name.range) });
    } while (this.match(TokenKind.Comma));
    this.expect(TokenKind.Gt);
    return params;
  }

  private parseClass(): ClassDeclNode {
    const start = this.expect(TokenKind.KwClass);
    const name = this.expect(TokenKind.Identifier);
    const cls: ClassDeclNode = {
      kind: "ClassDecl",
      name: name.value,
      nameRange: name.range,
      genericParams: this.at(TokenKind.Lt) ? this.parseGenericParams() : [],
      parent: undefined,
      fields: [],
      methods: [],
      tags: [],
      tagRanges: [],
      range: start.range,
    };
    cls.parent = this.parseParent();
    if (!this.consumeExpected(TokenKind.LBrace)) {
      cls.range = combineRanges(start.range, this.peek(-1).range);
      return cls;
    }
    while (!this.at(TokenKind.RBrace, TokenKind.Eof)) {
      const before = this.pos;
      this.parseClassMember(cls);
      this.ensureProgress(before);
    }
    const end = this.expect(TokenKind.RBrace);
    cls.range = combineRanges(start.range, end.range);
    return cls;
  }

  private parseClassMember(cls: ClassDeclNode): void {
    const documentation = this.documentationBefore(this.current().range.start.offset);
    const parsedTags = this.at(TokenKind.TagOpen) ? this.parseTags() : NO_TAGS;
    if (this.at(TokenKind.KwOnAlloc)) {
      if (cls.onAlloc) {
        this.error(this.current(), "vela.parse.duplicateOnAlloc", `class '${cls.name}' has duplicate OnAlloc`, "a class can define OnAlloc only once");
      }
      cls.onAlloc = this.withDocumentation(withTags(this.parseOnAlloc(), parsedTags), documentation);
      return;
    }
    if (this.at(TokenKind.KwOnFree)) {
      if (cls.onFree) {
        this.error(this.current(), "vela.parse.duplicateOnFree", `class '${cls.name}' has duplicate OnFree`, "a class can define OnFree only once");
      }
      cls.onFree = this.withDocumentation(withTags(this.parseOnFree(), parsedTags), documentation);
      return;
    }
    const memberStart = this.current();
    if (this.isTypeStart()) {
      const ty = this.parseTypeExpr();
      if (!this.at(TokenKind.Identifier)) {
        // Like the compiler: a type with no name after it is no member, and the error is at its start.
        this.error(memberStart, "vela.parse.unexpectedClassMember", `unexpected token in class body: ${pythonRepr(memberStart.value)}`, "class bodies can contain fields, methods, OnAlloc, and OnFree");
        this.synchronize(STMT_SYNC);
        return;
      }
      const name = this.advance();
      if (this.at(TokenKind.Lt)) {
        this.error(this.current(), "vela.parse.genericMethod", `method '${name.value}' cannot declare type parameters`,
          "make the class generic, or declare a generic module function");
        this.parseGenericParams();
      }
      if (this.at(TokenKind.LParen)) {
        cls.methods.push(this.withDocumentation(withTags(this.parseFunctionBody(ty, name), parsedTags), documentation));
      } else {
        let initializer: ExprNode | undefined;
        if (this.match(TokenKind.Assign)) {
          initializer = this.parseExpr();
        }
        const end = this.expect(TokenKind.Semicolon);
        cls.fields.push(this.withDocumentation<VarDeclNode>({
          kind: "VarDecl",
          typeExpr: ty,
          name: name.value,
          nameRange: name.range,
          initializer,
          tags: parsedTags.tags,
          tagRanges: parsedTags.ranges,
          range: combineRanges(ty.range, end.range),
        }, documentation));
      }
      return;
    }
    this.error(this.current(), "vela.parse.unexpectedClassMember", `unexpected token in class body: ${pythonRepr(this.current().value)}`, "class bodies can contain fields, methods, OnAlloc, and OnFree");
    this.synchronize(STMT_SYNC);
  }

  private parseOnAlloc(): FunctionDeclNode {
    const start = this.expect(TokenKind.KwOnAlloc);
    let params: ParamDeclNode[] = [];
    if (this.match(TokenKind.LParen)) {
      params = this.parseParamList();
      this.expect(TokenKind.RParen);
    } else {
      this.error(
        this.current(),
        "vela.parse.expectedOnAllocParameters",
        `expected ${this.kindLabel(TokenKind.LParen)}, got ${this.tokenLabel(this.current())}`,
        "OnAlloc declarations use OnAlloc(...) { ... }; write OnAlloc() for an empty initializer",
      );
    }
    const baseInit = this.at(TokenKind.Colon) ? this.parseBaseInit() : undefined;
    const body = this.parseBlockBody();
    return {
      kind: "FunctionDecl",
      name: "OnAlloc",
      nameRange: start.range,
      params,
      body: body.body,
      bodyBlock: body,
      isSkeleton: false,
      hasBody: true,
      variadic: false,
      genericParams: [],
      baseInit,
      tags: [],
      tagRanges: [],
      range: combineRanges(start.range, body.range),
    };
  }

  /** `: Parent(args)`, the arguments an OnAlloc passes to its parent's. */
  private parseBaseInit(): BaseInitNode | undefined {
    const colon = this.expect(TokenKind.Colon);
    const parentType = this.parseTypeExpr();
    if (parentType.kind !== "NamedType") {
      return undefined;
    }
    const open = this.expect(TokenKind.LParen);
    const args = this.parseArgList();
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "BaseInit",
      parentType,
      args,
      argsRange: combineRanges(open.range, end.range),
      range: combineRanges(colon.range, end.range),
    };
  }

  private parseOnFree(): FunctionDeclNode {
    const start = this.expect(TokenKind.KwOnFree);
    if (this.match(TokenKind.LParen)) {
      if (!this.at(TokenKind.RParen)) {
        this.error(
          this.current(),
          "vela.parse.unexpectedOnFreeParameters",
          `expected ${this.kindLabel(TokenKind.RParen)}, got ${this.tokenLabel(this.current())}`,
          "use OnFree() { ... } or OnFree { ... }",
        );
        while (!this.at(TokenKind.RParen, TokenKind.LBrace, TokenKind.RBrace, TokenKind.Eof)) {
          this.advance();
        }
      }
      if (this.at(TokenKind.RParen)) {
        this.advance();
      }
    }
    const body = this.parseBlockBody();
    return {
      kind: "FunctionDecl",
      name: "OnFree",
      nameRange: start.range,
      params: [],
      body: body.body,
      bodyBlock: body,
      isSkeleton: false,
      hasBody: true,
      variadic: false,
      genericParams: [],
      tags: [],
      tagRanges: [],
      range: combineRanges(start.range, body.range),
    };
  }

  private parseTypeDecl(): TypeDeclNode {
    const start = this.expect(TokenKind.KwType);
    const name = this.expect(TokenKind.Identifier);
    const decl: TypeDeclNode = {
      kind: "TypeDecl",
      name: name.value,
      nameRange: name.range,
      parent: this.parseParent(),
      methods: [],
      tags: [],
      tagRanges: [],
      range: start.range,
    };
    if (!this.consumeExpected(TokenKind.LBrace)) {
      decl.range = combineRanges(start.range, this.peek(-1).range);
      return decl;
    }
    while (!this.at(TokenKind.RBrace, TokenKind.Eof)) {
      const before = this.pos;
      decl.methods.push(this.parseSkeletonMethod());
      this.ensureProgress(before);
    }
    const end = this.expect(TokenKind.RBrace);
    decl.range = combineRanges(start.range, end.range);
    return decl;
  }

  private parseSkeletonMethod(): FunctionDeclNode {
    const documentation = this.documentationBefore(this.current().range.start.offset);
    const parsedTags = this.at(TokenKind.TagOpen) ? this.parseTags() : NO_TAGS;
    const skeletonToken = this.match(TokenKind.KwSkeleton);
    if (!skeletonToken) {
      this.error(
        this.current(),
        "vela.parse.expectedSkeleton",
        "expected 'skeleton' before type method declaration",
        "type declarations contain skeleton method signatures such as skeleton I16 Read();",
      );
    }
    const startRange = skeletonToken?.range ?? this.current().range;
    const ret = this.parseTypeExpr();
    const methodName = this.expect(TokenKind.Identifier);
    this.expect(TokenKind.LParen);
    const params = this.parseParamList();
    this.expect(TokenKind.RParen);
    let end = this.current();
    if (this.match(TokenKind.Semicolon)) {
      end = this.peek(-1);
    } else {
      this.error(
        this.current(),
        "vela.parse.expectedSkeletonTerminator",
        "expected ';' after skeleton method declaration",
        "type declarations contain method signatures only; move the implementation to a class",
      );
      if (this.at(TokenKind.LBrace)) {
        end = this.skipBalancedBlock();
      } else {
        this.synchronize(new Set([TokenKind.Semicolon, TokenKind.RBrace]));
        if (this.match(TokenKind.Semicolon)) {
          end = this.peek(-1);
        }
      }
    }
    return this.withDocumentation<FunctionDeclNode>({
      kind: "FunctionDecl",
      returnType: ret,
      name: methodName.value,
      nameRange: methodName.range,
      params,
      body: [],
      isSkeleton: true,
      hasBody: true,
      variadic: false,
      genericParams: [],
      tags: parsedTags.tags,
      tagRanges: parsedTags.ranges,
      range: combineRanges(startRange, end.range),
    }, documentation);
  }

  private isTypeStart(): boolean {
    return this.at(TokenKind.Identifier);
  }

  private parseFuncOrVar(): VarDeclNode | FunctionDeclNode {
    const ty = this.parseTypeExpr();
    const name = this.expect(TokenKind.Identifier);
    if (this.at(TokenKind.LParen, TokenKind.Lt)) {
      const genericParams = this.at(TokenKind.Lt) ? this.parseGenericParams() : [];
      const fn = this.parseFunctionBody(ty, name);
      fn.genericParams = genericParams;
      return fn;
    }
    let initializer: ExprNode | undefined;
    if (this.match(TokenKind.Assign)) {
      initializer = this.parseExpr();
    }
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "VarDecl",
      typeExpr: ty,
      name: name.value,
      nameRange: name.range,
      initializer,
      tags: [],
      tagRanges: [],
      range: combineRanges(ty.range, end.range),
    };
  }

  private parseFunctionBody(retType: TypeExprNode, nameToken: Token): FunctionDeclNode {
    this.expect(TokenKind.LParen);
    const variadic = this.match(TokenKind.Ellipsis) !== undefined;
    const params = variadic ? [] : this.parseParamList();
    this.expect(TokenKind.RParen);
    const fn: FunctionDeclNode = {
      kind: "FunctionDecl",
      returnType: retType,
      name: nameToken.value,
      nameRange: nameToken.range,
      params,
      body: [],
      isSkeleton: false,
      hasBody: true,
      variadic,
      genericParams: [],
      tags: [],
      tagRanges: [],
      range: retType.range,
    };
    if (this.match(TokenKind.Semicolon)) {
      fn.hasBody = false;
      fn.range = combineRanges(retType.range, this.peek(-1).range);
      return fn;
    }
    const body = this.parseBlockBody();
    fn.body = body.body;
    fn.bodyBlock = body;
    fn.range = combineRanges(retType.range, body.range);
    return fn;
  }

  private parseParamList(): ParamDeclNode[] {
    const params: ParamDeclNode[] = [];
    if (this.at(TokenKind.RParen, TokenKind.Eof)) {
      return params;
    }
    params.push(this.parseParam());
    while (this.match(TokenKind.Comma)) {
      if (this.at(TokenKind.RParen, TokenKind.Eof)) {
        // The compiler's verdict: a type was expected where the list closes.
        this.error(this.current(), "vela.parse.unexpectedTrailingComma", `expected type, got ${this.tokenLabel(this.current())}`,
          "remove the trailing comma or add another parameter");
        break;
      }
      params.push(this.parseParam());
    }
    return params;
  }

  private parseParam(): ParamDeclNode {
    const ty = this.parseTypeExpr();
    const name = this.expect(TokenKind.Identifier);
    return {
      kind: "ParamDecl",
      typeExpr: ty,
      name: name.value,
      nameRange: name.range,
      range: combineRanges(ty.range, name.range),
    };
  }

  /** qualified-name type-arguments? */
  private parseTypeExpr(): TypeExprNode {
    if (this.at(TokenKind.Identifier)) {
      const path = this.parsePath(this.advance());
      const args: TypeExprNode[] = [];
      let end = path.range;
      if (this.match(TokenKind.Lt)) {
        do {
          args.push(this.parseTypeExpr());
        } while (this.match(TokenKind.Comma));
        end = this.expect(TokenKind.Gt).range;
      }
      return {
        kind: "NamedType", name: path.name, nameRange: path.range, segments: path.segments, segmentRanges: path.segmentRanges, args,
        range: combineRanges(path.range, end),
      };
    }
    this.error(this.current(), "vela.parse.expectedType", `expected type, got ${this.tokenLabel(this.current())}`, "use a primitive type, class name, alias, or Ptr<T>");
    const token = this.advance();
    return {
      kind: "MissingType",
      name: "<missing>",
      range: token.range,
    } satisfies MissingTypeNode;
  }

  /**
   * `<types>` when the list closes with `>` followed by one of `followers`; else undefined.
   * This decides whether `<` opens type arguments or is a comparison, as in C#.
   */
  private tryParseTypeArgs(...followers: TokenKind[]): TypeExprNode[] | undefined {
    if (!this.at(TokenKind.Lt)) {
      return undefined;
    }
    const saved = this.pos;
    const savedDiagnostics = this.diagnostics.length;
    this.advance();
    const args: TypeExprNode[] = [];
    do {
      args.push(this.parseTypeExpr());
    } while (this.match(TokenKind.Comma));
    this.expect(TokenKind.Gt);
    if (this.diagnostics.length > savedDiagnostics || !this.at(...followers)) {
      this.pos = saved;
      this.diagnostics.length = savedDiagnostics;
      return undefined;
    }
    return args;
  }

  private parseBlockBody(): BlockStmtNode {
    const start = this.consumeExpected(TokenKind.LBrace);
    const body: StmtNode[] = [];
    if (!start) {
      const anchor = this.current().range.start;
      return {
        kind: "BlockStmt",
        body,
        range: makeRange(this.uri, anchor, anchor),
      };
    }
    while (!this.at(TokenKind.RBrace, TokenKind.Eof)) {
      const before = this.pos;
      body.push(this.parseStmt());
      this.ensureProgress(before);
    }
    const end = this.expect(TokenKind.RBrace);
    return {
      kind: "BlockStmt",
      body,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseStmt(): StmtNode {
    try {
      // The compiler parses `{` as a multi-dispatch target list: a nested block fails there, and is skipped whole.
      const blockFailure = this.at(TokenKind.LBrace) ? this.firstError(() => this.parseDispatchTargets()) : undefined;
      if (blockFailure) {
        const start = this.current();
        const end = this.skipBalancedBlock();
        this.diagnostics.push({
          ...blockFailure,
          code: "vela.parse.unexpectedBlockStatement",
          hint: "Vela uses braces for function, control-flow, ASM, and multi-dispatch bodies; standalone nested blocks are not supported by the compiler",
        });
        return {
          kind: "ExprStmt",
          expr: missingExpr(start.range),
          range: combineRanges(start.range, end.range),
        };
      }
      if (this.at(TokenKind.KwRet)) {
        return this.parseReturn();
      }
      if (this.at(TokenKind.KwIf)) {
        return this.parseIf();
      }
      if (this.at(TokenKind.KwFor)) {
        return this.parseFor();
      }
      if (this.at(TokenKind.KwWhile)) {
        return this.parseWhile();
      }
      if (this.at(TokenKind.KwAsm)) {
        return this.parseAsm();
      }
      if (this.isTypeStart() && this.isLocalVarDecl()) {
        return this.parseLocalVarDecl();
      }
      return this.parseExprOrAssign();
    } catch {
      const token = this.current();
      this.synchronize(STMT_SYNC);
      return {
        kind: "ExprStmt",
        expr: missingExpr(token.range),
        range: token.range,
      };
    }
  }

  /** The first error `parse` reports from the current token, which is then parsed again. */
  private firstError(parse: () => unknown): VelaDiagnostic | undefined {
    const saved = this.pos;
    const savedDiagnostics = this.diagnostics.length;
    try {
      parse();
      return this.diagnostics[savedDiagnostics];
    } finally {
      this.pos = saved;
      this.diagnostics.length = savedDiagnostics;
    }
  }

  private isLocalVarDecl(): boolean {
    const saved = this.pos;
    const savedDiagnostics = this.diagnostics.length;
    try {
      this.parseTypeExpr();
      const result = this.at(TokenKind.Identifier) && (this.peek(1).kind === TokenKind.Assign || this.peek(1).kind === TokenKind.Semicolon);
      return result;
    } finally {
      this.pos = saved;
      this.diagnostics.length = savedDiagnostics;
    }
  }

  private parseLocalVarDecl(): VarDeclNode {
    const ty = this.parseTypeExpr();
    const name = this.expect(TokenKind.Identifier);
    let initializer: ExprNode | undefined;
    if (this.match(TokenKind.Assign)) {
      initializer = this.parseExpr();
    }
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "VarDecl",
      typeExpr: ty,
      name: name.value,
      nameRange: name.range,
      initializer,
      tags: [],
      tagRanges: [],
      range: combineRanges(ty.range, end.range),
    };
  }

  private parseReturn(): ReturnStmtNode {
    const start = this.expect(TokenKind.KwRet);
    const value = this.at(TokenKind.Semicolon, TokenKind.Eof) ? undefined : this.parseExpr();
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "ReturnStmt",
      value,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseIf(): IfStmtNode {
    const start = this.expect(TokenKind.KwIf);
    this.expect(TokenKind.LParen);
    const condition = this.parseExpr();
    this.expect(TokenKind.RParen);
    const thenBody = this.parseBlockBody();
    let elseBody: StmtNode[] = [];
    let elseBlock: BlockStmtNode | undefined;
    let endRange = thenBody.range;
    if (this.match(TokenKind.KwElse)) {
      if (this.at(TokenKind.KwIf)) {
        const nested = this.parseIf();
        elseBody = [nested];
        endRange = nested.range;
      } else {
        const block = this.parseBlockBody();
        elseBlock = block;
        elseBody = block.body;
        endRange = block.range;
      }
    }
    return {
      kind: "IfStmt",
      condition,
      thenBlock: thenBody,
      thenBody: thenBody.body,
      elseBlock,
      elseBody,
      range: combineRanges(start.range, endRange),
    };
  }

  private parseFor(): ForStmtNode {
    const start = this.expect(TokenKind.KwFor);
    this.expect(TokenKind.LParen);
    let init: StmtNode | undefined;
    if (this.at(TokenKind.Semicolon)) {
      this.missingForPart("initializer");
      this.expect(TokenKind.Semicolon);
    } else {
      init = this.parseForInit();
    }
    let condition: ExprNode | undefined;
    if (this.at(TokenKind.Semicolon)) {
      this.missingForPart("condition");
    } else {
      condition = this.parseExpr();
    }
    this.expect(TokenKind.Semicolon);
    let update: StmtNode | undefined;
    if (this.at(TokenKind.RParen)) {
      this.missingForPart("update");
    } else {
      update = this.parseForUpdate();
    }
    this.expect(TokenKind.RParen);
    const body = this.parseBlockBody();
    return {
      kind: "ForStmt",
      init,
      condition,
      update,
      bodyBlock: body,
      body: body.body,
      range: combineRanges(start.range, body.range),
    };
  }

  private missingForPart(part: "initializer" | "condition" | "update"): void {
    this.error(
      this.current(),
      "vela.parse.expectedForPart",
      `expected ${part} in for loop`,
      "Vela for loops use for (initializer; condition; update) { ... }",
    );
  }

  private parseForInit(): StmtNode {
    if (this.isTypeStart() && this.isLocalVarDecl()) {
      return this.parseLocalVarDecl();
    }
    return this.parseExprOrAssign();
  }

  private parseForUpdate(): StmtNode {
    const expr = this.parseExpr();
    const op = ASSIGNMENT_OPS[this.current().kind];
    if (op) {
      const operator = this.advance();
      this.error(
        operator,
        "vela.parse.forUpdateAssignment",
        "for update must be an expression; assignment updates are not supported by Vela syntax",
        "use i++ or i--, or move the assignment into the loop body",
      );
      const value = this.parseExpr();
      return {
        kind: "Assignment",
        target: expr,
        value,
        op,
        range: combineRanges(expr.range, value.range),
      } satisfies AssignmentStmtNode;
    }
    return {
      kind: "ExprStmt",
      expr,
      range: expr.range,
    };
  }

  private parseWhile(): WhileStmtNode {
    const start = this.expect(TokenKind.KwWhile);
    this.expect(TokenKind.LParen);
    const condition = this.parseExpr();
    this.expect(TokenKind.RParen);
    const body = this.parseBlockBody();
    return {
      kind: "WhileStmt",
      condition,
      bodyBlock: body,
      body: body.body,
      range: combineRanges(start.range, body.range),
    };
  }

  private parseAsm(): AsmBlockNode {
    const start = this.expect(TokenKind.KwAsm);
    const bindings: AsmBindingNode[] = [];
    const inputs: AsmBindingNode[] = [];
    const outputs: AsmBindingNode[] = [];
    if (!this.consumeExpected(TokenKind.LParen)) {
      return {
        kind: "AsmBlock",
        bindings,
        inputs,
        outputs,
        body: [],
        bodyTokens: [],
        range: start.range,
      };
    }
    const bindingListHasClose = this.hasAsmBindingListClose();
    while (!this.at(TokenKind.RParen, TokenKind.LBrace, TokenKind.RBrace, TokenKind.Eof)) {
      if (!bindingListHasClose && this.isStatementRecoveryStart() && !this.isAsmBindingStart()) {
        break;
      }
      const before = this.pos;
      const parsedTags = this.at(TokenKind.TagOpen) ? this.parseTags() : this.missingAsmBindingTag();
      const reg = this.expect(TokenKind.Identifier);
      this.expect(TokenKind.Assign);
      const variable = this.expect(TokenKind.Identifier);
      const direction = parsedTags.tags.includes("out") ? "out" : "in";
      const binding: AsmBindingNode = {
        kind: "AsmBinding",
        direction,
        tags: parsedTags.tags,
        tagRanges: parsedTags.ranges,
        register: reg.value,
        registerRange: reg.range,
        variable: variable.value,
        variableRange: variable.range,
        range: combineRanges(parsedTags.ranges[0] ?? reg.range, variable.range),
      };
      bindings.push(binding);
      if (parsedTags.tags.includes("in")) {
        inputs.push({ ...binding, direction: "in" });
      }
      if (parsedTags.tags.includes("out")) {
        outputs.push({ ...binding, direction: "out" });
      }
      this.match(TokenKind.Semicolon);
      this.ensureProgress(before);
    }
    const close = this.consumeExpected(TokenKind.RParen);
    const bodyTokens: Token[][] = [];
    let end = close ?? this.peek(-1);
    if (this.consumeExpected(TokenKind.LBrace)) {
      let currentLine = -1;
      let currentTokens: Token[] = [];
      while (!this.at(TokenKind.RBrace, TokenKind.Eof)) {
        const token = this.advance();
        if (token.kind === TokenKind.TagOpen) {
          this.asmBodyTagError(token);
        }
        const line = token.range.start.line;
        if (currentLine !== -1 && line !== currentLine && currentTokens.length > 0) {
          bodyTokens.push(currentTokens);
          currentTokens = [];
        }
        currentLine = line;
        currentTokens.push(token);
      }
      if (currentTokens.length > 0) {
        bodyTokens.push(currentTokens);
      }
      end = this.expect(TokenKind.RBrace);
    }
    return {
      kind: "AsmBlock",
      bindings,
      inputs,
      outputs,
      body: bodyTokens.map((tokens) => tokens.map((token) => token.lexeme).join(" ")),
      bodyTokens,
      range: combineRanges(start.range, end.range),
    };
  }

  /** `_asm_body_tag_error`: the body is raw DE1, which has no `[[...]]` syntax; bindings belong in ASM(...). */
  private asmBodyTagError(tagOpen: Token): void {
    const name = this.current();
    if (name.kind === TokenKind.Identifier && (name.value === "in" || name.value === "out")) {
      this.error(
        tagOpen,
        "vela.parse.asmBodyTag",
        `ASM binding [[${name.value}]] must be declared inside ASM(...), not in the raw body`,
        `write ASM([[${name.value}]] R0 = x;) { ... }; the body is raw DE1 assembly`,
      );
      return;
    }
    this.error(
      tagOpen,
      "vela.parse.asmBodyTag",
      "tags are not valid inside the raw ASM body",
      "the body is raw DE1 assembly; tags belong to declarations and ASM(...) bindings",
    );
  }

  private hasAsmBindingListClose(): boolean {
    let nestedParens = 0;
    const terminator = this.tokens.slice(this.pos).find((token) => {
      const kind = token.kind;
      if (kind === TokenKind.LParen) {
        nestedParens += 1;
      } else if (kind === TokenKind.RParen) {
        if (nestedParens === 0) {
          return true;
        }
        nestedParens -= 1;
      }
      return nestedParens === 0 && (kind === TokenKind.LBrace || kind === TokenKind.RBrace || kind === TokenKind.Eof);
    });
    return terminator?.kind === TokenKind.RParen;
  }

  private isAsmBindingStart(): boolean {
    return (
      this.at(TokenKind.TagOpen) ||
      (this.at(TokenKind.Identifier) &&
        /^R[0-9]+$/u.test(this.current().value) &&
        this.peek(1).kind === TokenKind.Assign &&
        this.peek(2).kind === TokenKind.Identifier)
    );
  }

  private isStatementRecoveryStart(): boolean {
    if (
      this.at(
        TokenKind.Semicolon,
        TokenKind.KwRet,
        TokenKind.KwIf,
        TokenKind.KwFor,
        TokenKind.KwWhile,
        TokenKind.KwAsm,
      )
    ) {
      return true;
    }
    if (this.isTypeStart() && this.isLocalVarDecl()) {
      return true;
    }
    return this.at(
      TokenKind.IntLiteral,
      TokenKind.FloatLiteral,
      TokenKind.StringLiteral,
      TokenKind.CharLiteral,
      TokenKind.NullLiteral,
      TokenKind.TrueLiteral,
      TokenKind.FalseLiteral,
      TokenKind.Identifier,
      TokenKind.LParen,
      TokenKind.LBrace,
      TokenKind.Not,
      TokenKind.Minus,
      TokenKind.Star,
      TokenKind.Ampersand,
    );
  }

  private missingAsmBindingTag(): { tags: string[]; ranges: VelaRange[] } {
    this.error(
      this.current(),
      "vela.parse.expectedAsmBindingTag",
      "expected [[in]] or [[out]] before ASM binding",
      "ASM bindings use [[in]] R0 = value; or [[out]] R0 = value;",
    );
    return { tags: [], ranges: [] };
  }

  private parseExprOrAssign(): StmtNode {
    const expr = this.parseExpr();
    const op = ASSIGNMENT_OPS[this.current().kind];
    if (op) {
      this.advance();
      const value = this.parseExpr();
      const end = this.expect(TokenKind.Semicolon);
      return {
        kind: "Assignment",
        target: expr,
        value,
        op,
        range: combineRanges(expr.range, end.range),
      } satisfies AssignmentStmtNode;
    }
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "ExprStmt",
      expr,
      range: combineRanges(expr.range, end.range),
    } satisfies ExprStmtNode;
  }

  private parseExpr(): ExprNode {
    return this.parseOr();
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd();
    while (this.at(TokenKind.Or)) {
      left = this.parseBinary(left, this.advance(), this.parseAnd());
    }
    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseEquality();
    while (this.at(TokenKind.And)) {
      left = this.parseBinary(left, this.advance(), this.parseEquality());
    }
    return left;
  }

  private parseEquality(): ExprNode {
    let left = this.parseComparison();
    while (this.at(TokenKind.Eq, TokenKind.Neq)) {
      left = this.parseBinary(left, this.advance(), this.parseComparison());
    }
    return left;
  }

  private parseComparison(): ExprNode {
    let left = this.parseAdditive();
    while (this.at(TokenKind.Lt, TokenKind.Gt, TokenKind.Lte, TokenKind.Gte)) {
      left = this.parseBinary(left, this.advance(), this.parseAdditive());
    }
    return left;
  }

  private parseAdditive(): ExprNode {
    let left = this.parseMultiplicative();
    while (this.at(TokenKind.Plus, TokenKind.Minus)) {
      left = this.parseBinary(left, this.advance(), this.parseMultiplicative());
    }
    return left;
  }

  private parseMultiplicative(): ExprNode {
    let left = this.parseUnary();
    while (this.at(TokenKind.Star, TokenKind.Slash, TokenKind.Percent)) {
      left = this.parseBinary(left, this.advance(), this.parseUnary());
    }
    return left;
  }

  private parseBinary(left: ExprNode, operator: Token, right: ExprNode): BinaryExprNode {
    return {
      kind: "BinaryExpr",
      op: operator.lexeme,
      left,
      right,
      operatorRange: operator.range,
      range: combineRanges(left.range, right.range),
    };
  }

  private parseUnary(): ExprNode {
    if (this.at(TokenKind.Not, TokenKind.Minus)) {
      const operator = this.advance();
      const operand = this.parseUnary();
      return {
        kind: "UnaryExpr",
        op: operator.lexeme,
        operand,
        operatorRange: operator.range,
        range: combineRanges(operator.range, operand.range),
      } satisfies UnaryExprNode;
    }
    if (this.at(TokenKind.Star)) {
      const operator = this.advance();
      const operand = this.parseUnary();
      return {
        kind: "DerefExpr",
        operand,
        operatorRange: operator.range,
        range: combineRanges(operator.range, operand.range),
      };
    }
    if (this.at(TokenKind.Ampersand)) {
      const operator = this.advance();
      const operand = this.parseUnary();
      return {
        kind: "AddressOfExpr",
        operand,
        operatorRange: operator.range,
        range: combineRanges(operator.range, operand.range),
      };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): ExprNode {
    let expr = this.parsePrimary();
    while (true) {
      if (this.match(TokenKind.Dot)) {
        const name = this.expect(TokenKind.Identifier);
        const open = this.match(TokenKind.LParen);
        if (open) {
          const args = this.parseArgList();
          const end = this.expect(TokenKind.RParen);
          expr = {
            kind: "MethodCallExpr",
            obj: expr,
            method: name.value,
            methodRange: name.range,
            args,
            argsRange: combineRanges(open.range, end.range),
            range: combineRanges(expr.range, end.range),
          } satisfies MethodCallExprNode;
        } else {
          expr = {
            kind: "FieldAccessExpr",
            obj: expr,
            fieldName: name.value,
            fieldRange: name.range,
            range: combineRanges(expr.range, name.range),
          } satisfies FieldAccessExprNode;
        }
        continue;
      }
      if (this.match(TokenKind.LBracket)) {
        const index = this.parseExpr();
        const end = this.expect(TokenKind.RBracket);
        expr = {
          kind: "IndexExpr",
          obj: expr,
          index,
          range: combineRanges(expr.range, end.range),
        } satisfies IndexExprNode;
        continue;
      }
      if (this.at(TokenKind.PlusPlus, TokenKind.MinusMinus)) {
        const operator = this.advance();
        expr = {
          kind: "UnaryExpr",
          op: operator.kind === TokenKind.PlusPlus ? "post++" : "post--",
          operand: expr,
          operatorRange: operator.range,
          range: combineRanges(expr.range, operator.range),
        } satisfies UnaryExprNode;
        continue;
      }
      break;
    }
    return expr;
  }

  private parsePrimary(): ExprNode {
    const token = this.current();
    if (this.at(TokenKind.IntLiteral)) {
      this.advance();
      return {
        kind: "IntLiteral",
        value: parseIntegerToken(token.value),
        range: token.range,
      } satisfies IntLiteralNode;
    }
    if (this.at(TokenKind.FloatLiteral)) {
      this.advance();
      return {
        kind: "FloatLiteral",
        value: Number(token.value.replaceAll("_", "")),
        range: token.range,
      } satisfies FloatLiteralNode;
    }
    if (this.at(TokenKind.StringLiteral)) {
      this.advance();
      return {
        kind: "StringLiteral",
        value: token.value,
        range: token.range,
      } satisfies StringLiteralNode;
    }
    if (this.at(TokenKind.CharLiteral)) {
      this.advance();
      return {
        kind: "CharLiteral",
        value: token.value,
        range: token.range,
      } satisfies CharLiteralNode;
    }
    if (this.at(TokenKind.TrueLiteral, TokenKind.FalseLiteral)) {
      this.advance();
      return {
        kind: "BoolLiteral",
        value: token.kind === TokenKind.TrueLiteral,
        range: token.range,
      } satisfies BoolLiteralNode;
    }
    if (this.at(TokenKind.NullLiteral)) {
      this.advance();
      return {
        kind: "NullLiteral",
        range: token.range,
      } satisfies NullLiteralNode;
    }
    if (this.at(TokenKind.LBrace)) {
      return this.parseMultiDispatch();
    }
    // A name or a path whose segments may carry type arguments.
    if (this.at(TokenKind.Identifier)) {
      return this.parseNameOrCall();
    }
    if (this.match(TokenKind.LParen)) {
      const expr = this.parseExpr();
      this.expect(TokenKind.RParen);
      return expr;
    }
    this.error(token, "vela.parse.unexpectedExpression", `unexpected token in expression: ${this.tokenLabel(token)}`, "expected a literal, identifier, function call, or parenthesized expression");
    this.advance();
    return missingExpr(token.range);
  }

  /**
   * `a::B<T>::c<U>(args)`: a path whose segments may carry type arguments. `<` after a segment
   * opens type arguments only when a type list closed by `>` follows and is itself followed by
   * `(` or `::`; otherwise it compares.
   */
  private parseNameOrCall(): ExprNode {
    const first = this.advance();
    const segments = [first.value];
    const segmentRanges = [first.range];
    const segmentArgs = new Map<number, TypeExprNode[]>();
    for (;;) {
      const args = this.tryParseTypeArgs(TokenKind.LParen, TokenKind.DoubleColon);
      if (args) {
        segmentArgs.set(segments.length - 1, args);
      }
      if (this.at(TokenKind.DoubleColon)) {
        if (!this.atPathSegmentAfterSeparator()) {
          // The path ends before a `::` that no name follows; the empty segment marks it incomplete.
          const separator = this.current();
          segments.push("");
          segmentRanges.push(makeRange(this.uri, separator.range.start, separator.range.start));
          break;
        }
        this.advance();
        const segment = this.advance();
        segments.push(segment.value);
        segmentRanges.push(segment.range);
        continue;
      }
      break;
    }
    const nameRange = combineRanges(first.range, segmentRanges.at(-1)!);
    const callee: IdentifierExprNode = {
      kind: "IdentifierExpr",
      name: segments.join("::"),
      nameRange,
      segments,
      segmentRanges,
      segmentArgs,
      range: nameRange,
    };
    const open = this.match(TokenKind.LParen);
    if (!open) {
      return callee;
    }
    const typeArgs = segmentArgs.get(segments.length - 1) ?? [];
    segmentArgs.delete(segments.length - 1);
    const args = this.parseArgList();
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "CallExpr",
      callee,
      typeArgs,
      args,
      argsRange: combineRanges(open.range, end.range),
      range: combineRanges(first.range, end.range),
    } satisfies CallExprNode;
  }

  private parseMultiDispatch(): MultiDispatchExprNode {
    const { start, targets } = this.parseDispatchTargets();
    const method = this.expect(TokenKind.Identifier);
    const open = this.expect(TokenKind.LParen);
    const args = this.parseArgList();
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "MultiDispatchExpr",
      targets,
      method: method.value,
      methodRange: method.range,
      args,
      argsRange: combineRanges(open.range, end.range),
      range: combineRanges(start.range, end.range),
    };
  }

  /** `{a, b}.` of a multi-dispatch: the target list, a trailing comma allowed, and the dot. */
  private parseDispatchTargets(): { start: Token; targets: ExprNode[] } {
    const start = this.expect(TokenKind.LBrace);
    const targets: ExprNode[] = [];
    while (!this.at(TokenKind.RBrace, TokenKind.Eof)) {
      targets.push(this.parseExpr());
      if (!this.match(TokenKind.Comma)) {
        break;
      }
    }
    this.expect(TokenKind.RBrace);
    this.expect(TokenKind.Dot);
    return { start, targets };
  }

  /** Arguments: positional `expr` or named `name: expr`, in source order. */
  private parseArgList(): ArgumentNode[] {
    const args: ArgumentNode[] = [];
    if (this.at(TokenKind.RParen, TokenKind.Eof)) {
      return args;
    }
    args.push(this.parseArgument());
    while (this.match(TokenKind.Comma)) {
      if (this.at(TokenKind.RParen, TokenKind.Eof)) {
        // The compiler's verdict: an expression was expected where the list closes.
        this.error(this.current(), "vela.parse.unexpectedTrailingComma", `unexpected token in expression: ${this.tokenLabel(this.current())}`,
          "remove the trailing comma or add another argument");
        break;
      }
      args.push(this.parseArgument());
    }
    return args;
  }

  private parseArgument(): ArgumentNode {
    if (this.at(TokenKind.Identifier) && this.peek(1).kind === TokenKind.Colon) {
      const name = this.advance();
      this.advance();
      const value = this.parseExpr();
      return { kind: "Argument", name: name.value, nameRange: name.range, value, range: combineRanges(name.range, value.range) };
    }
    const value = this.parseExpr();
    return { kind: "Argument", value, range: value.range };
  }

  private skipBalancedBlock(): Token {
    const start = this.expect(TokenKind.LBrace);
    let end = start;
    let depth = 1;
    while (!this.at(TokenKind.Eof) && depth > 0) {
      const token = this.advance();
      end = token;
      if (token.kind === TokenKind.LBrace) {
        depth += 1;
      } else if (token.kind === TokenKind.RBrace) {
        depth -= 1;
      }
    }
    return end;
  }

  private synchronize(sync: Set<TokenKind>): void {
    while (!this.at(TokenKind.Eof) && !sync.has(this.current().kind)) {
      this.advance();
    }
    if (this.at(TokenKind.Semicolon)) {
      this.advance();
    }
  }
}

export function parseVela(
  text: string,
  uri: string,
  tokens: Token[],
  diagnostics: VelaDiagnostic[],
  allTokens: Token[] = tokens,
): ParseResult {
  const parser = new Parser(tokens, diagnostics, uri, text, allTokens);
  const result = parser.parse();
  return { ...result, text };
}

function importItem(path: string[], pathRanges: VelaRange[], glob: boolean, end: VelaRange, tree: ImportTreeNode): ImportItemNode {
  return {
    kind: "ImportItem",
    path,
    pathRanges,
    glob,
    tree,
    range: combineRanges(tree.segmentRanges[0] ?? end, end),
  };
}

function withTags(node: FunctionDeclNode, parsedTags: ParsedTags): FunctionDeclNode {
  node.tags = parsedTags.tags;
  node.tagRanges = parsedTags.ranges;
  return node;
}

/** The spelling Python's `repr` gives a string: the compiler quotes source text this way in messages. */
function pythonRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`).replaceAll("\n", "\\n");
  return `${quote}${escaped}${quote}`;
}

function missingExpr(range: VelaRange): MissingExprNode {
  return {
    kind: "MissingExpr",
    range,
  };
}

function combineRanges(start: VelaRange, end: VelaRange): VelaRange {
  return makeRange(start.uri, start.start, end.end);
}

function parseIntegerToken(value: string): number {
  const normalized = value.replaceAll("_", "");
  if (normalized.startsWith("0x") || normalized.startsWith("0X")) {
    return Number.parseInt(normalized.slice(2), 16);
  }
  if (normalized.startsWith("0b") || normalized.startsWith("0B")) {
    return Number.parseInt(normalized.slice(2), 2);
  }
  return Number.parseInt(normalized, 10);
}
