import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  AliasDeclNode,
  AsmBindingNode,
  AsmBlockNode,
  AssignmentStmtNode,
  BinaryExprNode,
  BlockStmtNode,
  CallExprNode,
  CastExprNode,
  CharLiteralNode,
  ClassDeclNode,
  DeclNode,
  ExprNode,
  ExprStmtNode,
  FieldAccessExprNode,
  FloatLiteralNode,
  ForStmtNode,
  FreeStmtNode,
  FunctionDeclNode,
  IdentifierExprNode,
  IfStmtNode,
  ImportDeclNode,
  IndexExprNode,
  InitExprNode,
  IntLiteralNode,
  MallocExprNode,
  MethodCallExprNode,
  MissingExprNode,
  MissingTypeNode,
  ModuleDeclNode,
  MultiDispatchExprNode,
  NamedTypeNode,
  NullLiteralNode,
  ParamDeclNode,
  ParseResult,
  PrintStmtNode,
  ProgramNode,
  PtrTypeNode,
  ReturnStmtNode,
  SizeOfExprNode,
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

const DECL_SYNC = new Set<TokenKind>([
  TokenKind.KwImport,
  TokenKind.KwAlias,
  TokenKind.KwClass,
  TokenKind.KwType,
  TokenKind.TagOpen,
  TokenKind.TyU0,
  TokenKind.TyU8,
  TokenKind.TyI8,
  TokenKind.TyU16,
  TokenKind.TyI16,
  TokenKind.TyF16,
  TokenKind.TyPtr,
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
  TokenKind.BiFree,
  TokenKind.BiPrint,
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
      if (this.at(TokenKind.KwModule)) {
        modules.push(this.parseModule());
      } else {
        this.error(this.current(), "vela.parse.expectedModule", "expected 'module' declaration", "a Vela source file starts with module name { ... }");
        const body: DeclNode[] = [];
        while (!this.at(TokenKind.Eof)) {
          const decl = this.parseTopLevelDecl();
          if (decl) {
            body.push(decl);
          } else {
            this.advance();
          }
        }
        modules.push({
          kind: "ModuleDecl",
          name: "<global>",
          nameRange: this.current().range,
          imports: body.filter((node): node is ImportDeclNode => node.kind === "ImportDecl"),
          body: body.filter((node) => node.kind !== "ImportDecl"),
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
    if (this.at(TokenKind.Identifier, TokenKind.NullLiteral)) {
      return this.advance();
    }
    return this.expect(TokenKind.Identifier, message);
  }

  private error(token: Token, code: string, message: string, hint?: string): void {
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
      [TokenKind.Identifier]: "identifier",
      [TokenKind.KwModule]: "'module'",
      [TokenKind.Eof]: "end of file",
    };
    return labels[kind] ?? kind;
  }

  private tokenLabel(token: Token): string {
    return token.kind === TokenKind.Eof ? "end of file" : `${token.kind} ${JSON.stringify(token.lexeme)}`;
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
    if (kind === TokenKind.Identifier) {
      return "insert a valid name here";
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

  private parseModule(): ModuleDeclNode {
    const documentation = this.documentationBefore(this.current().range.start.offset);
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
      range: combineRanges(start.range, end.range),
    }, documentation);
  }

  private parseImport(): ImportDeclNode {
    const documentation = this.documentationBefore(this.current().range.start.offset);
    const start = this.expect(TokenKind.KwImport);
    const packageSegments: string[] = [];
    const packageRanges: VelaRange[] = [];
    const first = this.expectName("expected import package segment");
    packageSegments.push(first.value);
    packageRanges.push(first.range);
    this.expect(TokenKind.DoubleColon, "expected '::' in import path");
    while (!this.at(TokenKind.LBrace, TokenKind.Semicolon, TokenKind.RBrace, TokenKind.Eof) && !this.isTopLevelDeclRecoveryStart()) {
      const before = this.pos;
      const segment = this.expectName("expected import package segment");
      packageSegments.push(segment.value);
      packageRanges.push(segment.range);
      this.expect(TokenKind.DoubleColon, "expected '::' before import list");
      this.ensureProgress(before);
    }
    const modules: string[] = [];
    const moduleRanges: VelaRange[] = [];
    let wildcard = false;
    let end = this.peek(-1);
    if (!this.consumeExpected(TokenKind.LBrace)) {
      const semi = this.match(TokenKind.Semicolon);
      end = semi ?? end;
    } else {
      if (this.match(TokenKind.Star)) {
        wildcard = true;
        modules.push("*");
        end = this.peek(-1);
        moduleRanges.push(end.range);
      } else {
        while (!this.at(TokenKind.RBrace, TokenKind.Eof) && !this.isTopLevelDeclRecoveryStart()) {
          const moduleToken = this.expectName("expected imported module name");
          modules.push(moduleToken.value);
          moduleRanges.push(moduleToken.range);
          end = moduleToken;
          if (!this.match(TokenKind.Comma)) {
            break;
          }
          end = this.peek(-1);
        }
      }
      const close = this.consumeExpected(TokenKind.RBrace);
      end = close ?? end;
      const semi = this.consumeExpected(TokenKind.Semicolon);
      end = semi ?? end;
    }
    return this.withDocumentation<ImportDeclNode>({
      kind: "ImportDecl",
      package: packageSegments,
      packageRanges,
      modules,
      moduleRanges,
      wildcard,
      range: combineRanges(start.range, end.range),
    }, documentation);
  }

  private isTopLevelDeclRecoveryStart(): boolean {
    if (this.at(TokenKind.KwImport, TokenKind.KwAlias, TokenKind.KwClass, TokenKind.KwType, TokenKind.TagOpen)) {
      return true;
    }
    if (!this.isTypeStart()) {
      return false;
    }
    return !this.at(TokenKind.Identifier) || this.peek(1).kind === TokenKind.Identifier;
  }

  private parseTopLevelDecl(): DeclNode | undefined {
    const documentation = this.documentationBefore(this.current().range.start.offset);
    try {
      if (this.at(TokenKind.KwAlias)) {
        return this.withDocumentation(this.parseAlias(), documentation);
      }
      if (this.at(TokenKind.KwClass)) {
        return this.withDocumentation(this.parseClass(), documentation);
      }
      if (this.at(TokenKind.KwType)) {
        return this.withDocumentation(this.parseTypeDecl(), documentation);
      }
      if (this.at(TokenKind.TagOpen)) {
        const parsed = this.parseTags();
        return this.withDocumentation(this.parseVarDeclWithTags(parsed.tags, parsed.ranges), documentation);
      }
      if (this.isTypeStart()) {
        return this.withDocumentation(this.parseFuncOrVar(), documentation);
      }
      this.error(this.current(), "vela.parse.unexpectedTopLevel", `unexpected token at module top level: ${this.tokenLabel(this.current())}`, "module bodies contain imports, aliases, globals, functions, classes, and types");
      this.synchronize(DECL_SYNC);
      return undefined;
    } catch {
      this.synchronize(DECL_SYNC);
      return undefined;
    }
  }

  private parseTags(): { tags: string[]; ranges: VelaRange[] } {
    this.expect(TokenKind.TagOpen);
    const tags: string[] = [];
    const ranges: VelaRange[] = [];
    while (!this.at(TokenKind.TagClose, TokenKind.Eof)) {
      const tag = this.expect(TokenKind.Identifier, "expected tag name");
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
    const name = this.expect(TokenKind.Identifier, "expected alias name");
    this.expect(TokenKind.Arrow, "expected '<-' in alias declaration");
    const targetType = this.parseTypeExpr();
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "AliasDecl",
      name: name.value,
      nameRange: name.range,
      targetType,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseClass(): ClassDeclNode {
    const start = this.expect(TokenKind.KwClass);
    const name = this.expect(TokenKind.Identifier, "expected class name");
    let parent: string | undefined;
    let parentRange: VelaRange | undefined;
    if (this.match(TokenKind.Colon)) {
      const parentToken = this.expect(TokenKind.Identifier, "expected parent class or type name");
      parent = parentToken.value;
      parentRange = parentToken.range;
    }
    const cls: ClassDeclNode = {
      kind: "ClassDecl",
      name: name.value,
      nameRange: name.range,
      parent,
      parentRange,
      fields: [],
      methods: [],
      range: start.range,
    };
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
    const parsedTags = this.at(TokenKind.TagOpen) ? this.parseTags() : { tags: [], ranges: [] };
    if (this.at(TokenKind.KwOnAlloc)) {
      if (cls.onAlloc) {
        this.error(this.current(), "vela.parse.duplicateOnAlloc", `class '${cls.name}' has duplicate OnAlloc`, "a class can define OnAlloc only once");
      }
      cls.onAlloc = this.withDocumentation(this.parseOnAlloc(), documentation);
      return;
    }
    if (this.at(TokenKind.KwOnFree)) {
      if (cls.onFree) {
        this.error(this.current(), "vela.parse.duplicateOnFree", `class '${cls.name}' has duplicate OnFree`, "a class can define OnFree only once");
      }
      cls.onFree = this.withDocumentation(this.parseOnFree(), documentation);
      return;
    }
    if (this.isTypeStart()) {
      const ty = this.parseTypeExpr();
      const name = this.expect(TokenKind.Identifier, "expected field or method name");
      if (this.at(TokenKind.LParen)) {
        cls.methods.push(this.withDocumentation(this.parseFunctionBody(ty, name), documentation));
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
    this.error(this.current(), "vela.parse.unexpectedClassMember", `unexpected token in class body: ${this.tokenLabel(this.current())}`, "class bodies contain fields, methods, OnAlloc, and OnFree");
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
        "expected parameter list after OnAlloc",
        "OnAlloc declarations use OnAlloc(...) { ... }; write OnAlloc() for an empty initializer",
      );
    }
    const body = this.parseBlockBody();
    return {
      kind: "FunctionDecl",
      returnType: namedType("U0", start.range),
      name: "OnAlloc",
      nameRange: start.range,
      params,
      body: body.body,
      bodyBlock: body,
      isSkeleton: false,
      range: combineRanges(start.range, body.range),
    };
  }

  private parseOnFree(): FunctionDeclNode {
    const start = this.expect(TokenKind.KwOnFree);
    if (this.match(TokenKind.LParen)) {
      if (!this.at(TokenKind.RParen)) {
        this.error(
          this.current(),
          "vela.parse.unexpectedOnFreeParameters",
          "OnFree does not accept parameters",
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
      returnType: namedType("U0", start.range),
      name: "OnFree",
      nameRange: start.range,
      params: [],
      body: body.body,
      bodyBlock: body,
      isSkeleton: false,
      range: combineRanges(start.range, body.range),
    };
  }

  private parseTypeDecl(): TypeDeclNode {
    const start = this.expect(TokenKind.KwType);
    const name = this.expect(TokenKind.Identifier, "expected type name");
    let parent: string | undefined;
    let parentRange: VelaRange | undefined;
    if (this.match(TokenKind.Colon)) {
      const parentToken = this.expect(TokenKind.Identifier, "expected parent type name");
      parent = parentToken.value;
      parentRange = parentToken.range;
    }
    const methods: FunctionDeclNode[] = [];
    if (!this.consumeExpected(TokenKind.LBrace)) {
      return {
        kind: "TypeDecl",
        name: name.value,
        nameRange: name.range,
        parent,
        parentRange,
        methods,
        range: combineRanges(start.range, this.peek(-1).range),
      };
    }
    while (!this.at(TokenKind.RBrace, TokenKind.Eof)) {
      const before = this.pos;
      methods.push(this.parseSkeletonMethod());
      this.ensureProgress(before);
    }
    const end = this.expect(TokenKind.RBrace);
    return {
      kind: "TypeDecl",
      name: name.value,
      nameRange: name.range,
      parent,
      parentRange,
      methods,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseSkeletonMethod(): FunctionDeclNode {
    const documentation = this.documentationBefore(this.current().range.start.offset);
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
    const methodName = this.expect(TokenKind.Identifier, "expected skeleton method name");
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
      range: combineRanges(startRange, end.range),
    }, documentation);
  }

  private isTypeStart(): boolean {
    return this.at(
      TokenKind.TyU0,
      TokenKind.TyU8,
      TokenKind.TyI8,
      TokenKind.TyU16,
      TokenKind.TyI16,
      TokenKind.TyF16,
      TokenKind.TyPtr,
      TokenKind.Identifier,
    );
  }

  private parseFuncOrVar(): VarDeclNode | FunctionDeclNode {
    const ty = this.parseTypeExpr();
    const name = this.expect(TokenKind.Identifier, "expected declaration name");
    if (this.at(TokenKind.LParen)) {
      return this.parseFunctionBody(ty, name);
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

  private parseVarDeclWithTags(tags: string[], tagRanges: VelaRange[]): VarDeclNode {
    const ty = this.parseTypeExpr();
    const name = this.expect(TokenKind.Identifier, "expected variable name");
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
      tags,
      tagRanges,
      range: combineRanges(ty.range, end.range),
    };
  }

  private parseFunctionBody(retType: TypeExprNode, nameToken: Token): FunctionDeclNode {
    this.expect(TokenKind.LParen);
    const params = this.parseParamList();
    this.expect(TokenKind.RParen);
    if (this.match(TokenKind.Semicolon)) {
      const end = this.peek(-1);
      return {
        kind: "FunctionDecl",
        returnType: retType,
        name: nameToken.value,
        nameRange: nameToken.range,
        params,
        body: [],
        isSkeleton: true,
        range: combineRanges(retType.range, end.range),
      };
    }
    const body = this.parseBlockBody();
    return {
      kind: "FunctionDecl",
      returnType: retType,
      name: nameToken.value,
      nameRange: nameToken.range,
      params,
      body: body.body,
      bodyBlock: body,
      isSkeleton: false,
      range: combineRanges(retType.range, body.range),
    };
  }

  private parseParamList(): ParamDeclNode[] {
    const params: ParamDeclNode[] = [];
    if (this.at(TokenKind.RParen, TokenKind.Eof)) {
      return params;
    }
    params.push(this.parseParam());
    while (this.match(TokenKind.Comma)) {
      if (this.at(TokenKind.RParen, TokenKind.Eof)) {
        this.error(
          this.peek(-1),
          "vela.parse.unexpectedTrailingComma",
          "unexpected trailing comma in parameter list",
          "remove the comma or add another parameter",
        );
        break;
      }
      params.push(this.parseParam());
    }
    return params;
  }

  private parseParam(): ParamDeclNode {
    const ty = this.parseTypeExpr();
    const name = this.expect(TokenKind.Identifier, "expected parameter name");
    return {
      kind: "ParamDecl",
      typeExpr: ty,
      name: name.value,
      nameRange: name.range,
      range: combineRanges(ty.range, name.range),
    };
  }

  private parseTypeExpr(): TypeExprNode {
    const start = this.current();
    if (this.match(TokenKind.TyPtr)) {
      this.expect(TokenKind.Lt, "expected '<' after Ptr");
      const inner = this.parseTypeExpr();
      const end = this.expect(TokenKind.Gt, "expected '>' to close Ptr<T>");
      return {
        kind: "PtrType",
        inner,
        range: combineRanges(start.range, end.range),
      } satisfies PtrTypeNode;
    }
    const primitiveNames: Partial<Record<TokenKind, string>> = {
      [TokenKind.TyU0]: "U0",
      [TokenKind.TyU8]: "U8",
      [TokenKind.TyI8]: "I8",
      [TokenKind.TyU16]: "U16",
      [TokenKind.TyI16]: "I16",
      [TokenKind.TyF16]: "F16",
    };
    if (this.at(TokenKind.Identifier) || primitiveNames[this.current().kind]) {
      const token = this.advance();
      return namedType(primitiveNames[token.kind] ?? token.value, token.range);
    }
    this.error(this.current(), "vela.parse.expectedType", `expected type, got ${this.tokenLabel(this.current())}`, "use a primitive type, class name, alias, type declaration, or Ptr<T>");
    const token = this.advance();
    return {
      kind: "MissingType",
      name: "<missing>",
      range: token.range,
    } satisfies MissingTypeNode;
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
      if (this.at(TokenKind.LBrace) && !this.isMultiDispatchStatementStart()) {
        const start = this.current();
        // The compiler parses `{` as a multi-dispatch target list and fails on the token after it.
        const culprit = this.peek(1).kind === TokenKind.Eof ? start : this.peek(1);
        const end = this.skipBalancedBlock();
        this.error(
          culprit,
          "vela.parse.unexpectedBlockStatement",
          "unexpected block statement",
          "Vela uses braces for function, control-flow, ASM, and multi-dispatch bodies; standalone nested blocks are not supported by the compiler",
        );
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
      if (this.at(TokenKind.BiFree)) {
        return this.parseFreeStmt();
      }
      if (this.at(TokenKind.BiPrint)) {
        return this.parsePrintStmt();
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

  private isMultiDispatchStatementStart(): boolean {
    let braceDepth = 0;
    for (let offset = 0; this.pos + offset < this.tokens.length; offset++) {
      const token = this.peek(offset);
      if (token.kind === TokenKind.Eof) {
        return false;
      }
      if (token.kind === TokenKind.LBrace) {
        braceDepth += 1;
        continue;
      }
      if (token.kind === TokenKind.RBrace) {
        braceDepth -= 1;
        if (braceDepth === 0) {
          return this.peek(offset + 1).kind === TokenKind.Dot;
        }
        if (braceDepth < 0) {
          return false;
        }
      }
    }
    return false;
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
    const name = this.expect(TokenKind.Identifier, "expected local variable name");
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

  private parseFreeStmt(): FreeStmtNode {
    const start = this.expect(TokenKind.BiFree);
    this.expect(TokenKind.LParen);
    const expr = this.parseExpr();
    this.expect(TokenKind.RParen);
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "FreeStmt",
      expr,
      range: combineRanges(start.range, end.range),
    };
  }

  private parsePrintStmt(): PrintStmtNode {
    const start = this.expect(TokenKind.BiPrint);
    this.expect(TokenKind.LParen);
    const value = this.parseExpr();
    let fmt: ExprNode | undefined;
    if (this.match(TokenKind.Comma)) {
      fmt = this.parseExpr();
    }
    this.expect(TokenKind.RParen);
    const end = this.expect(TokenKind.Semicolon);
    return {
      kind: "PrintStmt",
      value,
      fmt,
      range: combineRanges(start.range, end.range),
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
      const reg = this.expect(TokenKind.Identifier, "expected ASM register");
      this.expect(TokenKind.Assign);
      const variable = this.expect(TokenKind.Identifier, "expected ASM binding variable");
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
        TokenKind.BiFree,
        TokenKind.BiPrint,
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
      TokenKind.Identifier,
      TokenKind.LParen,
      TokenKind.LBrace,
      TokenKind.BiInit,
      TokenKind.BiMalloc,
      TokenKind.BiSizeOf,
      TokenKind.BiCast,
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
        const name = this.expect(TokenKind.Identifier, "expected field or method name after '.'");
        if (this.match(TokenKind.LParen)) {
          const args = this.parseArgList();
          const end = this.expect(TokenKind.RParen);
          expr = {
            kind: "MethodCallExpr",
            obj: expr,
            method: name.value,
            methodRange: name.range,
            args,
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
    if (this.at(TokenKind.BiInit)) {
      return this.parseInitExpr();
    }
    if (this.at(TokenKind.BiMalloc)) {
      return this.parseMallocExpr();
    }
    if (this.at(TokenKind.BiSizeOf)) {
      return this.parseSizeOfExpr();
    }
    if (this.at(TokenKind.BiCast)) {
      return this.parseCastExpr();
    }
    if (this.at(TokenKind.Identifier)) {
      const name = this.advance();
      const id: IdentifierExprNode = {
        kind: "IdentifierExpr",
        name: name.value,
        nameRange: name.range,
        range: name.range,
      };
      if (this.match(TokenKind.LParen)) {
        const args = this.parseArgList();
        const end = this.expect(TokenKind.RParen);
        return {
          kind: "CallExpr",
          callee: id,
          args,
          range: combineRanges(id.range, end.range),
        } satisfies CallExprNode;
      }
      return id;
    }
    if (this.match(TokenKind.LParen)) {
      const expr = this.parseExpr();
      this.expect(TokenKind.RParen);
      return expr;
    }
    this.error(token, "vela.parse.unexpectedExpression", `unexpected token in expression: ${this.tokenLabel(token)}`, "expected a literal, identifier, call, built-in, or parenthesized expression");
    this.advance();
    return missingExpr(token.range);
  }

  private parseInitExpr(): InitExprNode {
    const start = this.expect(TokenKind.BiInit);
    this.expect(TokenKind.Lt);
    const className = this.expect(TokenKind.Identifier, "expected class name in Init<T>");
    this.expect(TokenKind.Gt);
    this.expect(TokenKind.LParen);
    const kwargs: InitExprNode["kwargs"] = [];
    while (!this.at(TokenKind.RParen, TokenKind.Eof)) {
      const key = this.expect(TokenKind.Identifier, "expected Init<T> argument name");
      this.expect(TokenKind.Colon);
      const value = this.parseExpr();
      kwargs.push({ name: key.value, nameRange: key.range, value });
      if (!this.match(TokenKind.Comma)) {
        break;
      }
    }
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "InitExpr",
      className: className.value,
      classNameRange: className.range,
      kwargs,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseMallocExpr(): MallocExprNode {
    const start = this.expect(TokenKind.BiMalloc);
    this.expect(TokenKind.LParen);
    const size = this.parseExpr();
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "MallocExpr",
      size,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseSizeOfExpr(): SizeOfExprNode {
    const start = this.expect(TokenKind.BiSizeOf);
    this.expect(TokenKind.LParen);
    const targetType = this.parseTypeExpr();
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "SizeOfExpr",
      targetType,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseCastExpr(): CastExprNode {
    const start = this.expect(TokenKind.BiCast);
    this.expect(TokenKind.Lt);
    const targetType = this.parseTypeExpr();
    this.expect(TokenKind.Gt);
    this.expect(TokenKind.LParen);
    const operand = this.parseExpr();
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "CastExpr",
      targetType,
      operand,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseMultiDispatch(): MultiDispatchExprNode {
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
    const method = this.expect(TokenKind.Identifier, "expected multi-dispatch method name");
    this.expect(TokenKind.LParen);
    const args = this.parseArgList();
    const end = this.expect(TokenKind.RParen);
    return {
      kind: "MultiDispatchExpr",
      targets,
      method: method.value,
      methodRange: method.range,
      args,
      range: combineRanges(start.range, end.range),
    };
  }

  private parseArgList(): ExprNode[] {
    const args: ExprNode[] = [];
    if (this.at(TokenKind.RParen, TokenKind.Eof)) {
      return args;
    }
    args.push(this.parseExpr());
    while (this.match(TokenKind.Comma)) {
      if (this.at(TokenKind.RParen, TokenKind.Eof)) {
        this.error(
          this.peek(-1),
          "vela.parse.unexpectedTrailingComma",
          "unexpected trailing comma in argument list",
          "remove the comma or add another argument",
        );
        break;
      }
      args.push(this.parseExpr());
    }
    return args;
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

function namedType(name: string, range: VelaRange): NamedTypeNode {
  return {
    kind: "NamedType",
    name,
    nameRange: range,
    range,
  };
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
