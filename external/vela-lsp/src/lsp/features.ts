import {
  CallHierarchyIncomingCall,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CodeAction,
  CodeActionKind,
  CompletionItem,
  CompletionItemKind,
  Diagnostic,
  DiagnosticSeverity,
  DocumentHighlight,
  DocumentHighlightKind,
  DocumentLink,
  DocumentSymbol,
  FoldingRange,
  FoldingRangeKind,
  FormattingOptions,
  Hover,
  InlayHint,
  InlayHintKind,
  InsertTextFormat,
  Location,
  MarkupContent,
  Moniker,
  MonikerKind,
  PrepareRenameResult,
  Range,
  RenameParams,
  SelectionRange,
  SemanticTokenModifiers,
  SemanticTokenTypes,
  SemanticTokens,
  SemanticTokensBuilder,
  SignatureHelp,
  SymbolInformation,
  SymbolKind,
  TextDocumentEdit,
  TextEdit,
  TypeHierarchyItem,
  WorkspaceSymbol,
  WorkspaceEdit,
} from "vscode-languageserver/node";
import {
  ASM_REGISTER_NAMES,
  ASM_TAG_NAMES,
  AddressOfExprNode,
  AliasDeclNode,
  AssignmentStmtNode,
  AsmBlockNode,
  AsmBindingNode,
  BUILTIN_NAMES,
  KEYWORD_NAMES,
  MODULE_TAG_NAMES,
  PRIMITIVE_NAMES,
  TAG_NAMES,
  BaseNode,
  BlockStmtNode,
  BinaryExprNode,
  CallExprNode,
  ClassDeclNode,
  CastExprNode,
  DeclNode,
  DerefExprNode,
  ExprNode,
  ExprStmtNode,
  FieldAccessExprNode,
  ForStmtNode,
  FreeStmtNode,
  FunctionDeclNode,
  IfStmtNode,
  ImportDeclNode,
  InitExprNode,
  IndexExprNode,
  MallocExprNode,
  MethodCallExprNode,
  ModuleDeclNode,
  MultiDispatchExprNode,
  ParamDeclNode,
  ParseResult,
  PrintStmtNode,
  PtrTypeNode,
  ReturnStmtNode,
  SizeOfExprNode,
  StmtNode,
  Token,
  TokenKind,
  TypeDeclNode,
  TypeExprNode,
  UnaryExprNode,
  VarDeclNode,
  VelaRange,
  VelaSymbol,
  VelaType,
  WhileStmtNode,
  containsOffset,
  containsOffsetAtCaret,
  lspPosition,
  lspPositionToOffset,
  lspRange,
  offsetToVelaPosition,
  rangeLength,
  sourceTypeToString,
  typeToString,
} from "../vela/model.js";
import { classMemberKey, FileState, WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { documentationMarkdown } from "./documentation.js";
import { moduleNeedsCanonicalBool } from "../vela/booleanSemantics.js";

export const semanticTokenTypes = [
  SemanticTokenTypes.namespace,
  SemanticTokenTypes.class,
  SemanticTokenTypes.interface,
  SemanticTokenTypes.type,
  SemanticTokenTypes.function,
  SemanticTokenTypes.method,
  SemanticTokenTypes.property,
  SemanticTokenTypes.variable,
  SemanticTokenTypes.parameter,
  SemanticTokenTypes.keyword,
  SemanticTokenTypes.operator,
  SemanticTokenTypes.number,
  SemanticTokenTypes.string,
  SemanticTokenTypes.comment,
  SemanticTokenTypes.macro,
  SemanticTokenTypes.enumMember,
];

export const semanticTokenModifiers = [
  SemanticTokenModifiers.declaration,
  SemanticTokenModifiers.definition,
  SemanticTokenModifiers.readonly,
  SemanticTokenModifiers.static,
  SemanticTokenModifiers.defaultLibrary,
];

const RESERVED_LITERAL_NAMES = ["null"] as const;
export const BUILTIN_VIRTUAL_URI = "vela-builtin:/builtins.vl";

function isLifecycleName(name: string): name is "OnAlloc" | "OnFree" {
  return name === "OnAlloc" || name === "OnFree";
}

const BUILTIN_DEFINITION_SIGNATURES: Record<string, string> = {
  Malloc: "Malloc(integer-size) -> Ptr<U0>",
  Free: "Free(Ptr<T> value) -> U0",
  Init: "Init<Class>(name: value, ...) -> Ptr<Class>",
  SizeOf: "SizeOf(Type) -> U16",
  Cast: "Cast<T>(expr) -> T",
  Print: "Print(value) -> U0",
};

export function builtinVirtualText(): string {
  return [
    "// Vela built-in definitions",
    ...BUILTIN_NAMES.map((name) => `// ${BUILTIN_DEFINITION_SIGNATURES[name] ?? name}`),
    "",
  ].join("\n");
}

export function completions(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): CompletionItem[] {
  const lookups = new RequestLookups();
  const state = index.get(uri);
  if (!state) {
    return [];
  }
  const offset = lspPositionToOffset(state.text, position);
  const importDecl = findImportAt(state.parse, offset);
  if (importDecl) {
    return finalizeCompletions(importCompletions(index, state.parse.allTokens, importDecl, offset));
  }
  const initExpr = innermostNodeAt<InitExprNode>(state.parse.program, offset, "InitExpr");
  if (initExpr && offset > initExpr.classNameRange.end.offset) {
    const context = initNamedArgContext(state.parse.allTokens, initExpr, offset);
    if (context) {
      return finalizeCompletions(initNamedArgCompletions(index, state, initExpr, context.activeName, lookups));
    }
  }
  if (insideTag(state.parse.allTokens, offset)) {
    const asmBlock = innermostNodeAt<AsmBlockNode>(state.parse.program, offset, "AsmBlock");
    const asmBody = asmBlock ? asmBodyFor(state.parse.allTokens, asmBlock) : undefined;
    // The ASM body is raw DE1 assembly: tags belong only to the ASM(...) binding list.
    if (asmBody && offset >= asmBody.start && offset <= asmBody.end) {
      return [];
    }
    const inAsm = asmBlock !== undefined;
    const inClass = nodesAtOffset(state.parse.program, offset).some((node) => node.kind === "ClassDecl");
    return finalizeCompletions((inAsm ? ASM_TAG_NAMES : inClass ? TAG_NAMES : MODULE_TAG_NAMES).map((label) => tagCompletion(label, inAsm)));
  }
  const memberDotOffset = memberCompletionDotOffset(state.parse.allTokens, offset);
  if (memberDotOffset !== undefined) {
    return finalizeCompletions(memberCompletions(index, state, memberDotOffset, lookups));
  }
  if (nodesAtOffset(state.parse.program, offset).some((node) => node.kind === "AsmBlock")) {
    return finalizeCompletions([
      ...ASM_REGISTER_NAMES.map(asmRegisterCompletion),
      ...visibleValueCompletions(index, state, offset, lookups),
    ]);
  }
  if (isParentTypeCompletionContext(state, offset)) {
    return finalizeCompletions(typeContextCompletions(index, state, offset, lookups));
  }
  const scope = completionScopeAtOffset(state, offset);
  const declarationScope = scope === "module" || scope === "class" || scope === "type" || scope === "signature";
  const items: CompletionItem[] = [
    ...classBodyCompletions(index, state, offset, lookups),
    ...keywordsForCompletionScope(scope).map(keywordCompletion),
    ...(scope === "document" ? [] : PRIMITIVE_NAMES.map(primitiveCompletion)),
    ...(scope === "statement" ? BUILTIN_NAMES.map(builtinCompletion) : []),
    ...(scope === "statement"
      ? visibleSymbolCompletions(index, state, offset, lookups)
      : declarationScope
        ? visibleTypeSymbolCompletions(index, state, offset, lookups)
        : []),
  ];
  return finalizeCompletions(items);
}

export function hover(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): Hover | null {
  const lookups = new RequestLookups();
  const state = index.get(uri);
  const offset = state ? lspPositionToOffset(state.text, position) : undefined;
  if (state) {
    const importTarget = importTargetsAtOffset(index, state, offset!);
    if (importTarget && importTarget.targets.length > 0) {
      return {
        contents: documentationMarkdown(importTargetMarkdown(importTarget.targets)),
        range: lspRange(importTarget.range),
      };
    }
  }
  const token = state && offset !== undefined ? navigationTokenAtOffset(state.parse.allTokens, offset) : index.tokenAt(uri, position);
  if (!token) {
    return null;
  }
  if (BUILTIN_NAMES.includes(token.value as (typeof BUILTIN_NAMES)[number])) {
    return { contents: documentationMarkdown(builtinMarkdown(token.value)), range: lspRange(token.range) };
  }
  const asmHover = state ? asmHoverForToken(state, token) : undefined;
  if (asmHover) {
    return { contents: documentationMarkdown(asmHover), range: lspRange(token.range) };
  }
  if (isSymbolHoverToken(token)) {
    const symbols = symbolsAtPosition(index, uri, position);
    if (symbols.length > 0) {
      return { contents: documentationMarkdown(symbolHoverMarkdown(index, symbols, lookups)), range: lspRange(token.range) };
    }
  }
  const expressionType = state ? expressionTypeAtOffset(state, offset ?? token.range.start.offset) : undefined;
  if (expressionType) {
    return { contents: documentationMarkdown(`\`${typeToString(expressionType.type)}\``), range: lspRange(expressionType.range) };
  }
  if (token.kind === TokenKind.IntLiteral || token.kind === TokenKind.FloatLiteral || token.kind === TokenKind.CharLiteral || token.kind === TokenKind.StringLiteral) {
    return { contents: documentationMarkdown(`\`${literalType(token)}\``), range: lspRange(token.range) };
  }
  return null;
}

export function signatureHelp(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): SignatureHelp | null {
  const lookups = new RequestLookups();
  const state = index.get(uri);
  if (!state) {
    return null;
  }
  const offset = lspPositionToOffset(state.text, position);
  const call = nearestCall(state.parse.program, state.parse.allTokens, offset);
  if (call) {
    const signature = signatureForCall(index, state, call.node, lookups);
    if (signature) {
      return {
        signatures: [signature.info],
        activeSignature: 0,
        activeParameter: activeParameterForCall(call.node, signature.params, state.parse.allTokens, call.openParenOffset, offset),
      };
    }
  }
  const declaration = nearestSignatureDeclaration(state.parse.program, state.parse.allTokens, offset);
  const signature = declaration ? signatureForDeclaration(declaration.node) : undefined;
  return declaration
    ? {
        signatures: [signature!.info],
        activeSignature: 0,
        activeParameter: boundedActiveParameter(signature!.params, state.parse.allTokens, declaration.openParenOffset, offset),
      }
    : null;
}

export function definition(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): Location[] {
  const state = index.get(uri);
  const offset = state ? lspPositionToOffset(state.text, position) : undefined;
  if (state) {
    const importTarget = importTargetsAtOffset(index, state, offset!);
    if (importTarget && importTarget.targets.length > 0) {
      return importTarget.targets.map((target) => Location.create(navigationUri(index, target.uri), lspRange(target.parse.program.modules[0]?.nameRange ?? target.parse.program.range)));
    }
    const token = navigationTokenAtOffset(state.parse.allTokens, offset!);
    if (token && BUILTIN_NAMES.includes(token.value as (typeof BUILTIN_NAMES)[number])) {
      const location = builtinDefinitionLocation(token.value);
      return location ? [location] : [];
    }
  }
  const symbols = symbolsAtPosition(index, uri, position);
  return symbols.map((symbol) => symbolLocation(index, symbol));
}

function navigationUri(index: WorkspaceIndex, uri: string): string {
  return index.stdlibVirtualUriForUri(uri) ?? uri;
}

function symbolLocation(index: WorkspaceIndex, symbol: VelaSymbol): Location {
  return Location.create(navigationUri(index, symbol.uri), lspRange(symbol.selectionRange));
}

export function declaration(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): Location[] {
  const lookups = new RequestLookups();
  const declarations = uniqueLocations(symbolsAtPosition(index, uri, position).flatMap((symbol) => declarationTargets(index, symbol, lookups)));
  return declarations.length > 0 ? declarations : definition(index, uri, position);
}

export function typeDefinition(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): Location[] {
  const lookups = new RequestLookups();
  const symbol = symbolsAtPosition(index, uri, position)[0];
  if (symbol) {
    const declaredType = declaredTypeSymbol(index, uri, symbol, position, lookups);
    if (declaredType) {
      return [symbolLocation(index, declaredType)];
    }
    const typeName = symbol.type.kind === "ptr" && symbol.type.inner.kind === "class"
      ? symbol.type.inner.name
      : symbol.type.kind === "class" || symbol.type.kind === "interface"
        ? symbol.type.name
        : undefined;
    if (!typeName) {
      return [];
    }
    const typeSymbol = typeSymbolByName(index, uri, typeName, position, lookups);
    return typeSymbol ? [symbolLocation(index, typeSymbol)] : [];
  }
  const state = index.get(uri);
  const offset = state ? lspPositionToOffset(state.text, position) : undefined;
  const token = state && offset !== undefined ? navigationTokenAtOffset(state.parse.allTokens, offset) : index.tokenAt(uri, position);
  if (token?.kind === TokenKind.Identifier) {
    const tokenTypeSymbol = typeSymbolByName(index, uri, token.value, position, lookups);
    if (tokenTypeSymbol) {
      return [symbolLocation(index, tokenTypeSymbol)];
    }
  }
  return [];
}

export function implementation(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): Location[] {
  const lookups = new RequestLookups();
  const typeMethod = typeMethodAtPosition(index, uri, position);
  if (typeMethod) {
    return index
      .allSymbols()
      .filter((candidate) => candidate.kind === "class" && parentIsSymbol(index, candidate, typeMethod.typeSymbol, lookups))
      .flatMap((cls) => methodSymbolsForClassSymbol(index, cls, lookups).filter((candidate) => candidate.name === typeMethod.method.name))
      .map((candidate) => symbolLocation(index, candidate));
  }
  const symbol = symbolsAtPosition(index, uri, position)[0];
  if (!symbol || !["class", "type"].includes(symbol.kind)) {
    return [];
  }
  return index
    .allSymbols()
    .filter((candidate) => candidate.kind === "class" && parentIsSymbol(index, candidate, symbol, lookups))
    .map((candidate) => symbolLocation(index, candidate));
}

function declaredTypeSymbol(index: WorkspaceIndex, uri: string, symbol: VelaSymbol, position: { line: number; character: number } | undefined, lookups: RequestLookups): VelaSymbol | undefined {
  if (["alias", "class", "type"].includes(symbol.kind)) {
    return symbol;
  }
  const typeName = typeExprReferenceName(typeExprForSymbol(symbol));
  return typeName ? typeSymbolByName(index, uri, typeName, position, lookups) : undefined;
}

function typeExprForSymbol(symbol: VelaSymbol): TypeExprNode | undefined {
  const decl = symbol.decl;
  if (!decl) {
    return undefined;
  }
  if (decl.kind === "VarDecl" || decl.kind === "ParamDecl") {
    return decl.typeExpr;
  }
  if (decl.kind === "FunctionDecl") {
    return decl.returnType;
  }
  if (decl.kind === "AliasDecl") {
    return decl.targetType;
  }
  return undefined;
}

function typeExprReferenceName(typeExpr: TypeExprNode | undefined): string | undefined {
  if (!typeExpr) {
    return undefined;
  }
  if (typeExpr.kind === "PtrType") {
    return typeExprReferenceName(typeExpr.inner);
  }
  return typeExpr.kind === "NamedType" && !PRIMITIVE_NAMES.includes(typeExpr.name as (typeof PRIMITIVE_NAMES)[number]) ? typeExpr.name : undefined;
}

function typeSymbolByName(index: WorkspaceIndex, uri: string, name: string, position: { line: number; character: number } | undefined, lookups: RequestLookups): VelaSymbol | undefined {
  const state = index.get(uri);
  if (state && position) {
    const module = moduleAtOffset(state, lspPositionToOffset(state.text, position));
    return visibleTopLevelSymbolByName(index, state, module, name, new Set(["alias", "class", "type"]), lookups);
  }
  return index.visibleSymbols(uri).find((symbol) => ["alias", "class", "type"].includes(symbol.kind) && symbol.name === name)
    ?? index.allSymbols().find((symbol) => ["alias", "class", "type"].includes(symbol.kind) && symbol.name === name);
}

function typeMethodAtPosition(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): { type: TypeDeclNode; typeSymbol: VelaSymbol; method: FunctionDeclNode } | undefined {
  const state = index.get(uri);
  if (!state) {
    return undefined;
  }
  const offset = lspPositionToOffset(state.text, position);
  const probeOffset = navigationProbeOffset(state, offset);
  for (const node of allNodes(state.parse.program).filter((candidate): candidate is TypeDeclNode => candidate.kind === "TypeDecl")) {
    const method = node.methods.find((candidate) => containsOffset(candidate.nameRange, probeOffset));
    const typeSymbol = method
      ? state.analysis.symbols.find((symbol) =>
        symbol.kind === "type"
        && symbol.uri === state.uri
        && symbol.selectionRange.start.offset === node.nameRange.start.offset
        && symbol.selectionRange.end.offset === node.nameRange.end.offset)
      : undefined;
    if (method && typeSymbol) {
      return { type: node, typeSymbol, method };
    }
  }
  return undefined;
}

function declarationTargets(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): Location[] {
  if (symbol.kind !== "method" || !symbol.className) {
    return [];
  }
  const owner = classSymbolForMemberSymbol(index, symbol);
  const parent = owner ? parentSymbolFor(index, owner, lookups) : undefined;
  if (!parent) {
    return [];
  }
  if (parent.kind === "type" && parent.decl?.kind === "TypeDecl") {
    const method = parent.decl.methods.find((candidate) => candidate.name === symbol.name);
    return method ? [Location.create(navigationUri(index, parent.uri), lspRange(method.nameRange))] : [];
  }
  if (parent.kind === "class") {
    const method = methodSymbolInHierarchy(index, parent, symbol.name, lookups);
    return method ? [symbolLocation(index, method)] : [];
  }
  return [];
}

function methodSymbolInHierarchy(index: WorkspaceIndex, classSymbol: VelaSymbol, methodName: string, lookups: RequestLookups): VelaSymbol | undefined {
  for (const cls of classHierarchySymbolsForSymbol(index, classSymbol, lookups)) {
    const method = index.allSymbols().find((symbol) => symbol.kind === "method" && symbol.className === cls.name && symbol.uri === cls.uri && symbol.moduleName === cls.moduleName && symbol.name === methodName);
    if (method) {
      return method;
    }
  }
  return undefined;
}

function uniqueLocations(locations: Location[]): Location[] {
  const seen = new Set<string>();
  return locations.filter((location) => {
    const key = `${location.uri}:${location.range.start.line}:${location.range.start.character}:${location.range.end.line}:${location.range.end.character}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

export function references(index: WorkspaceIndex, uri: string, position: { line: number; character: number }, includeDeclaration: boolean): Location[] {
  const lookups = new RequestLookups();
  const locations = symbolsAtPosition(index, uri, position)
    .flatMap((symbol) => referenceSymbolsForSymbol(index, symbol, lookups))
    .flatMap((symbol) => index.referencesFor(symbol.id, includeDeclaration))
    .map((ref) => Location.create(navigationUri(index, ref.uri), lspRange(ref.range)));
  const seen = new Set<string>();
  return locations.filter((location) => {
    const key = `${location.uri}:${location.range.start.line}:${location.range.start.character}:${location.range.end.line}:${location.range.end.character}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function symbolsAtPosition(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): VelaSymbol[] {
  const state = index.get(uri);
  if (!state) {
    const symbol = index.findSymbolAt(uri, position);
    return symbol ? [symbol] : [];
  }
  const offset = lspPositionToOffset(state.text, position);
  const probeOffset = navigationProbeOffset(state, offset);
  const symbols = new Map<string, VelaSymbol>();
  for (const ref of state.analysis.references.filter((item) => item.uri === state.uri && containsOffset(item.range, probeOffset))) {
    const symbol = index.symbolById(ref.symbolId);
    if (symbol) {
      symbols.set(symbol.id, symbol);
    }
  }
  if (symbols.size > 0) {
    return [...symbols.values()];
  }
  const probePosition = lspPosition(offsetToVelaPosition(state.text, probeOffset));
  const symbol = index.findSymbolAt(uri, probePosition);
  return symbol ? [symbol] : [];
}

export function highlights(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): DocumentHighlight[] {
  const lookups = new RequestLookups();
  const state = index.get(uri);
  const currentUri = state?.uri ?? uri;
  const candidates = symbolsAtPosition(index, uri, position)
    .flatMap((symbol) => referenceSymbolsForSymbol(index, symbol, lookups))
    .flatMap((symbol) => index.referencesFor(symbol.id, true))
    .filter((ref) => ref.uri === currentUri)
    .map((ref) => DocumentHighlight.create(lspRange(ref.range), ref.write ? DocumentHighlightKind.Write : DocumentHighlightKind.Read));
  const byRange = new Map<string, DocumentHighlight>();
  for (const highlight of candidates) {
    const key = `${highlight.range.start.line}:${highlight.range.start.character}:${highlight.range.end.line}:${highlight.range.end.character}`;
    const existing = byRange.get(key);
    if (!existing || highlight.kind === DocumentHighlightKind.Write) {
      byRange.set(key, highlight);
    }
  }
  return [...byRange.values()];
}

export function documentSymbols(state: FileState): DocumentSymbol[] {
  return state.parse.program.modules.map(moduleSymbol);
}

export function workspaceSymbols(index: WorkspaceIndex, query: string, cancelled: () => boolean = () => false): SymbolInformation[] {
  return matchingWorkspaceSymbols(index, query, cancelled)
    .map((symbol) => SymbolInformation.create(symbol.name, lspSymbolKind(symbol.kind), lspRange(symbol.selectionRange), navigationUri(index, symbol.uri), workspaceSymbolContainer(symbol)));
}

export function resolvableWorkspaceSymbols(index: WorkspaceIndex, query: string, cancelled: () => boolean = () => false): WorkspaceSymbol[] {
  return matchingWorkspaceSymbols(index, query, cancelled)
    .map((symbol) => workspaceSymbolFor(index, symbol, false));
}

export async function workspaceSymbolsCooperative(
  index: WorkspaceIndex,
  query: string,
  resolvable: boolean,
  cancelled: () => boolean,
): Promise<SymbolInformation[] | WorkspaceSymbol[]> {
  const symbols = await matchingWorkspaceSymbolsCooperative(index, query, cancelled);
  if (cancelled()) {
    return [];
  }
  const result: (SymbolInformation | WorkspaceSymbol)[] = [];
  for (let offset = 0; offset < symbols.length; offset += 256) {
    if (!await continueWorkspaceSymbolTurn(cancelled)) {
      return [];
    }
    for (const symbol of symbols.slice(offset, offset + 256)) {
      result.push(resolvable
        ? workspaceSymbolFor(index, symbol, false)
        : SymbolInformation.create(symbol.name, lspSymbolKind(symbol.kind), lspRange(symbol.selectionRange), navigationUri(index, symbol.uri), workspaceSymbolContainer(symbol)));
    }
  }
  return result as SymbolInformation[] | WorkspaceSymbol[];
}

export function resolveWorkspaceSymbol(index: WorkspaceIndex, item: WorkspaceSymbol): WorkspaceSymbol {
  const data = workspaceSymbolData(item);
  const symbol = data?.symbolId
    ? index.symbolById(data.symbolId)
    : workspaceSymbolFallback(index, item);
  if (!symbol) {
    return item;
  }
  const resolved = workspaceSymbolFor(index, symbol, true);
  return { ...resolved, data: item.data ?? resolved.data };
}

function matchingWorkspaceSymbols(index: WorkspaceIndex, query: string, cancelled: () => boolean): VelaSymbol[] {
  const lowered = query.trim().toLowerCase();
  const matches: VelaSymbol[] = [];
  for (const symbol of index.allSymbols()) {
    if (cancelled()) {
      return [];
    }
    if ((!lowered || symbol.name.toLowerCase().includes(lowered)) && !["local", "param"].includes(symbol.kind)) {
      matches.push(symbol);
    }
  }
  return matches.sort((left, right) =>
      workspaceSymbolRank(left, lowered) - workspaceSymbolRank(right, lowered)
      || Number(Boolean(left.defaultLibrary)) - Number(Boolean(right.defaultLibrary))
      || left.name.localeCompare(right.name)
      || (left.className ?? left.moduleName ?? "").localeCompare(right.className ?? right.moduleName ?? "")
      || left.uri.localeCompare(right.uri));
}

async function matchingWorkspaceSymbolsCooperative(index: WorkspaceIndex, query: string, cancelled: () => boolean): Promise<VelaSymbol[]> {
  const lowered = query.trim().toLowerCase();
  const symbols = index.allSymbols();
  const matches: VelaSymbol[] = [];
  for (let offset = 0; offset < symbols.length; offset += 256) {
    if (!await continueWorkspaceSymbolTurn(cancelled)) {
      return [];
    }
    for (const symbol of symbols.slice(offset, offset + 256)) {
      if ((!lowered || symbol.name.toLowerCase().includes(lowered)) && !["local", "param"].includes(symbol.kind)) {
        matches.push(symbol);
      }
    }
  }
  if (cancelled()) {
    return [];
  }
  return matches.sort((left, right) =>
    workspaceSymbolRank(left, lowered) - workspaceSymbolRank(right, lowered)
    || Number(Boolean(left.defaultLibrary)) - Number(Boolean(right.defaultLibrary))
    || left.name.localeCompare(right.name)
    || (left.className ?? left.moduleName ?? "").localeCompare(right.className ?? right.moduleName ?? "")
    || left.uri.localeCompare(right.uri));
}

function continueWorkspaceSymbolTurn(cancelled: () => boolean): Promise<boolean> {
  if (cancelled()) {
    return Promise.resolve(false);
  }
  return new Promise((resolvePromise) => setImmediate(() => resolvePromise(!cancelled())));
}

function workspaceSymbolRank(symbol: VelaSymbol, loweredQuery: string): number {
  if (!loweredQuery) {
    return 0;
  }
  const loweredName = symbol.name.toLowerCase();
  if (loweredName === loweredQuery) {
    return 0;
  }
  return loweredName.startsWith(loweredQuery) ? 1 : 2;
}

function workspaceSymbolFor(index: WorkspaceIndex, symbol: VelaSymbol, resolved: boolean): WorkspaceSymbol {
  const uri = navigationUri(index, symbol.uri);
  return {
    name: symbol.name,
    kind: lspSymbolKind(symbol.kind),
    containerName: workspaceSymbolContainer(symbol),
    location: resolved ? Location.create(uri, lspRange(symbol.selectionRange)) : { uri },
    data: { symbolId: symbol.id },
  };
}

function workspaceSymbolContainer(symbol: VelaSymbol): string | undefined {
  return symbol.className ?? symbol.moduleName;
}

function workspaceSymbolData(item: WorkspaceSymbol): { symbolId?: string } | undefined {
  const data = item.data as { symbolId?: unknown } | undefined;
  return typeof data?.symbolId === "string" ? { symbolId: data.symbolId } : undefined;
}

function workspaceSymbolFallback(index: WorkspaceIndex, item: WorkspaceSymbol): VelaSymbol | undefined {
  const uri = typeof item.location?.uri === "string" ? index.canonicalUri(item.location.uri) : undefined;
  return index.allSymbols().find((symbol) =>
    symbol.name === item.name
    && lspSymbolKind(symbol.kind) === item.kind
    && (!uri || symbol.uri === uri)
    && (!item.containerName || workspaceSymbolContainer(symbol) === item.containerName));
}

export function documentLinks(index: WorkspaceIndex, state: FileState): DocumentLink[] {
  const links: DocumentLink[] = [];
  for (const module of state.parse.program.modules) {
    for (const imp of module.imports) {
      for (let i = 0; i < imp.modules.length; i++) {
        const moduleName = imp.modules[i];
        if (!moduleName) {
          continue;
        }
        const range = imp.moduleRanges[i] ?? imp.range;
        const targets = moduleName === "*" ? index.filesForImport(imp) : [index.moduleForImport(imp, moduleName)].filter((target): target is FileState => !!target);
        for (const target of targets.sort((a, b) => a.path.localeCompare(b.path))) {
          const targetUri = index.stdlibVirtualUriForUri(target.uri) ?? target.uri;
          links.push({
            range: lspRange(range),
            data: {
              targetUri,
              sourceUri: target.uri,
              tooltip: documentLinkTooltip(target, moduleName),
            },
          });
        }
      }
    }
  }
  return links;
}

export function resolveDocumentLink(index: WorkspaceIndex, link: DocumentLink): DocumentLink {
  const data = link.data as { targetUri?: string; sourceUri?: string; tooltip?: string } | undefined;
  if (!data?.targetUri) {
    return link;
  }
  const target = index.get(data.sourceUri ?? data.targetUri);
  return {
    ...link,
    target: data.targetUri,
    tooltip: data.tooltip ?? (target ? documentLinkTooltip(target, "import") : undefined),
  };
}

export interface FileRenameEditInput {
  oldUri: string;
  newUri: string;
}

export interface FileDeleteEditInput {
  uri: string;
}

export function fileRenameImportEdit(index: WorkspaceIndex, files: FileRenameEditInput[]): WorkspaceEdit | null {
  const changes: Record<string, TextEdit[]> = {};
  const importRenames: { oldImport: { package: string[]; moduleName: string }; newImport: { package: string[]; moduleName: string } }[] = [];
  for (const file of files) {
    const oldImport = index.importPathForUri(file.oldUri);
    const newImport = index.importPathForUri(file.newUri);
    if (!oldImport || !newImport || (sameStringArray(oldImport.package, newImport.package) && oldImport.moduleName === newImport.moduleName)) {
      continue;
    }
    importRenames.push({ oldImport, newImport });
    const renamedState = index.get(file.oldUri);
    if (renamedState && !renamedState.defaultLibrary) {
      const edits = moduleDeclarationRenameEditsForState(renamedState, oldImport.moduleName, newImport.moduleName);
      if (edits.length > 0) {
        changes[renamedState.uri] = [...(changes[renamedState.uri] ?? []), ...edits];
      }
    }
  }
  for (const state of index.allFiles()) {
    if (state.defaultLibrary) {
      continue;
    }
    const edits = importRenameEditsForState(state, importRenames);
    if (edits.length > 0) {
      changes[state.uri] = [...(changes[state.uri] ?? []), ...edits];
    }
  }
  return Object.keys(changes).length > 0 ? { changes } : null;
}

export function fileDeleteImportEdit(index: WorkspaceIndex, files: FileDeleteEditInput[]): WorkspaceEdit | null {
  const deletedImports = files
    .map((file) => index.importPathForUri(file.uri))
    .filter((item): item is { package: string[]; moduleName: string } => !!item);
  if (deletedImports.length === 0) {
    return null;
  }
  const deletedUris = new Set(files.map((file) => file.uri));
  const changes: Record<string, TextEdit[]> = {};
  for (const state of index.allFiles()) {
    if (state.defaultLibrary || deletedUris.has(state.uri)) {
      continue;
    }
    const edits = importDeleteEditsForState(state, deletedImports);
    if (edits.length > 0) {
      changes[state.uri] = edits;
    }
  }
  return Object.keys(changes).length > 0 ? { changes } : null;
}

export function moniker(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): Moniker[] {
  return symbolsAtPosition(index, uri, position)
    .map(monikerForSymbol);
}

function monikerForSymbol(symbol: VelaSymbol): Moniker {
  const local = symbol.kind === "local" || symbol.kind === "param";
  return {
    scheme: "vela",
    identifier: symbol.id,
    unique: local ? "document" : "global",
    kind: local ? MonikerKind.local : MonikerKind.$export,
  };
}

export function semanticTokens(state: FileState, range?: Range): SemanticTokens {
  const builder = new SemanticTokensBuilder();
  const startOffset = range ? lspPositionToOffset(state.text, range.start) : 0;
  const endOffset = range ? lspPositionToOffset(state.text, range.end) : Number.MAX_SAFE_INTEGER;
  const segments: SemanticTokenSegment[] = [];
  const ctx = tokenClassContext(state);
  for (const token of state.parse.allTokens) {
    if (token.kind === TokenKind.Eof) {
      continue;
    }
    const tokenType = semanticTypeForToken(ctx, token);
    if (!tokenType) {
      continue;
    }
    const tokenTypeIndex = semanticTokenTypes.indexOf(tokenType);
    if (tokenTypeIndex < 0) {
      continue;
    }
    const modifiers = semanticModifiersForToken(ctx, token);
    for (const segment of semanticSegmentsForToken(state.text, token)) {
      const clipped = clipSemanticTokenSegment(state.text, segment, startOffset, endOffset);
      if (clipped) {
        segments.push({ ...clipped, tokenType: tokenTypeIndex, modifiers });
      }
    }
  }
  segments.sort((left, right) => left.line - right.line || left.character - right.character || left.length - right.length);
  for (const segment of segments) {
    builder.push(segment.line, segment.character, segment.length, segment.tokenType, segment.modifiers);
  }
  return builder.build();
}

interface SemanticTokenSegment {
  line: number;
  character: number;
  length: number;
  startOffset: number;
  tokenType: number;
  modifiers: number;
}

function semanticSegmentsForToken(text: string, token: Token): Omit<SemanticTokenSegment, "tokenType" | "modifiers">[] {
  const startOffset = Math.max(0, Math.min(text.length, token.range.start.offset));
  const endOffset = Math.max(startOffset, Math.min(text.length, token.range.end.offset));
  const segments: Omit<SemanticTokenSegment, "tokenType" | "modifiers">[] = [];
  let cursor = startOffset;
  while (cursor < endOffset) {
    let lineEnd = cursor;
    while (lineEnd < endOffset && text[lineEnd] !== "\r" && text[lineEnd] !== "\n") {
      lineEnd += 1;
    }
    if (lineEnd > cursor) {
      const position = offsetToVelaPosition(text, cursor);
      segments.push({
        line: position.line - 1,
        character: position.column - 1,
        length: lineEnd - cursor,
        startOffset: cursor,
      });
    }
    if (lineEnd >= endOffset) {
      break;
    }
    cursor = text[lineEnd] === "\r" && text[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1;
  }
  return segments;
}

function clipSemanticTokenSegment(
  text: string,
  segment: Omit<SemanticTokenSegment, "tokenType" | "modifiers">,
  rangeStartOffset: number,
  rangeEndOffset: number,
): Omit<SemanticTokenSegment, "tokenType" | "modifiers"> | undefined {
  const clippedStart = Math.max(segment.startOffset, rangeStartOffset);
  const clippedEnd = Math.min(segment.startOffset + segment.length, rangeEndOffset);
  if (clippedStart >= clippedEnd) {
    return undefined;
  }
  const position = offsetToVelaPosition(text, clippedStart);
  return {
    line: position.line - 1,
    character: position.column - 1,
    length: clippedEnd - clippedStart,
    startOffset: clippedStart,
  };
}

export function formatting(state: FileState, range?: Range, options?: FormattingOptions): TextEdit[] {
  if (state.parse.diagnostics.some((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)) {
    return [];
  }
  const nodes = allNodes(state.parse.program);
  const preservedRanges = nodes.filter((node): node is AsmBlockNode => node.kind === "AsmBlock").map((node) => node.range);
  const prefixOffsets = prefixOperatorOffsets(nodes);
  const indentUnit = formattingIndentUnit(options);
  if (!range) {
    const eol = sourceEol(state.text);
    const formatted = normalizeEol(formatTokens(state.text, state.parse.allTokens, preservedRanges, prefixOffsets, 0, indentUnit), eol);
    const fullRange = fullDocumentRange(state.text);
    return formatted === state.text ? [] : [TextEdit.replace(fullRange, formatted)];
  }
  const edit = rangeFormattingEdit(state.text, state.parse.allTokens, range, preservedRanges, prefixOffsets, indentUnit);
  return edit ? [edit] : [];
}

export function codeActions(index: WorkspaceIndex, state: FileState, diagnostics: Diagnostic[]): CodeAction[] {
  const lookups = new RequestLookups();
  const actions: CodeAction[] = [];
  const organize = organizeImportsAction(state);
  if (organize) {
    actions.push(organize);
  }
  actions.push(...importRefactorActions(index, state));
  actions.push(...unusedImportActions(index, state));
  actions.push(...overrideMethodActions(index, state, lookups));
  actions.push(...fieldTagActions(state));
  for (const diagnostic of diagnostics) {
    const message = diagnosticMessage(diagnostic.message);
    if (diagnostic.code === "vela.sem.unknownIdentifier") {
      const name = extractQuotedName(message);
      if (name) {
        actions.push(...missingImportActions(index, state, name, diagnostic));
        if (/function/.test(message)) {
          actions.push(createFunctionAction(state, name, diagnostic.range, diagnostic));
        }
      }
    }
    if (diagnostic.code === "vela.sem.unknownType") {
      const name = extractQuotedName(message);
      if (name) {
        actions.push(...missingImportActions(index, state, name, diagnostic));
        actions.push(createAliasAction(state, name, diagnostic));
        actions.push(createClassAction(state, name, diagnostic));
        actions.push(createTypeAction(state, name, diagnostic));
      }
    }
    if (diagnostic.code === "vela.sem.unknownParent") {
      const name = /unknown class or type '([^']+)'/.exec(message)?.[1];
      if (name) {
        actions.push(...missingImportActions(index, state, name, diagnostic));
        actions.push(createClassAction(state, name, diagnostic));
        actions.push(createTypeAction(state, name, diagnostic));
      }
    }
    const renameAction = renameConflictingDeclarationAction(index, state, diagnostic, lookups);
    if (renameAction) {
      actions.push(renameAction);
    }
    if (diagnostic.code === "vela.sem.printArity") {
      const action = removePrintFormatAction(state, diagnostic);
      if (action) {
        actions.push(action);
      }
    }
    if (diagnostic.code === "vela.sem.initArgName") {
      actions.push(...fixInitArgumentActions(index, state, diagnostic, lookups));
    }
    if (diagnostic.code === "vela.sem.missingSkeleton") {
      const action = implementSkeletonAction(index, state, diagnostic, lookups);
      if (action) {
        actions.push(action);
      }
    }
    if (diagnostic.code === "vela.sem.missingReturn" || diagnostic.code === "vela.sem.returnMissingValue") {
      actions.push(...missingReturnActions(state, diagnostic));
    }
    const castAction = castExpressionAction(state, diagnostic);
    if (castAction) {
      actions.push(castAction);
    }
    const boxedAction = boxedPrimitiveMethodAction(index, state, diagnostic, lookups);
    if (boxedAction) {
      actions.push(boxedAction);
    }
    const conditionAction = integerConditionAction(state, diagnostic);
    if (conditionAction) {
      actions.push(conditionAction);
    }
  }
  return actions;
}

export function prepareRename(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): PrepareRenameResult | null {
  const lookups = new RequestLookups();
  const symbol = singleSymbolAtPosition(index, uri, position);
  if (!symbol || symbol.kind === "builtin" || symbol.kind === "module" || symbol.defaultLibrary) {
    return null;
  }
  if (symbol.generated && !isGeneratedAccessorMethod(index, symbol)) {
    return null;
  }
  if (!renameFamilyEditable(index, symbol, lookups)) {
    return null;
  }
  return { range: renameRangeAtPosition(index, uri, position, symbol), placeholder: symbol.name };
}

export function rename(index: WorkspaceIndex, params: RenameParams): WorkspaceEdit {
  const lookups = new RequestLookups();
  if (!validIdentifier(params.newName)) {
    return {};
  }
  const symbol = singleSymbolAtPosition(index, params.textDocument.uri, params.position);
  if (!symbol || symbol.kind === "module" || symbol.defaultLibrary) {
    return {};
  }
  if (symbol.generated) {
    return generatedAccessorRenameEdit(index, symbol, params.newName, lookups) ?? {};
  }
  if (symbol.kind === "builtin") {
    return {};
  }
  if (!renameFamilyEditable(index, symbol, lookups) || !canRenameTo(index, symbol, params.newName, lookups)) {
    return {};
  }
  const taggedFieldEdit = taggedFieldRenameEdit(index, symbol, params.newName);
  if (taggedFieldEdit) {
    return taggedFieldEdit;
  }
  const changes: Record<string, TextEdit[]> = {};
  const seen = new Set<string>();
  for (const target of renameSymbolsForSymbol(index, symbol, lookups)) {
    for (const ref of index.referencesFor(target.id, true)) {
      const key = `${ref.uri}:${ref.range.start.offset}:${ref.range.end.offset}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      changes[ref.uri] ??= [];
      changes[ref.uri]!.push(TextEdit.replace(lspRange(ref.range), params.newName));
    }
  }
  return { changes };
}

function singleSymbolAtPosition(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): VelaSymbol | undefined {
  const symbols = symbolsAtPosition(index, uri, position);
  return symbols.length === 1 ? symbols[0] : undefined;
}

function renameRangeAtPosition(index: WorkspaceIndex, uri: string, position: { line: number; character: number }, symbol: VelaSymbol): Range {
  const state = index.get(uri);
  const offset = state ? lspPositionToOffset(state.text, position) : undefined;
  const probeOffset = state && offset !== undefined ? navigationProbeOffset(state, offset) : undefined;
  const ref = state && offset !== undefined
    ? state.analysis.references.find((item) => item.uri === state.uri && item.symbolId === symbol.id && containsOffset(item.range, probeOffset!))
    : undefined;
  return lspRange(ref?.range ?? symbol.selectionRange);
}

function referenceSymbolsForSymbol(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): VelaSymbol[] {
  return renameSymbolsForSymbol(index, symbol, lookups);
}

/**
 * Inlay hints positioned in `range` (the whole file when omitted). Only the AST nodes that intersect the range are
 * visited, so a request for the visible lines costs what those lines contain.
 */
export function inlayHints(index: WorkspaceIndex, state: FileState, range?: Range): InlayHint[] {
  const settings = index.settingsSnapshot().inlayHints;
  const hints: InlayHint[] = [];
  const lookups = new RequestLookups();
  const startOffset = range ? lspPositionToOffset(state.text, range.start) : 0;
  const endOffset = range ? lspPositionToOffset(state.text, range.end) : state.text.length;
  const intersects = (candidate: VelaRange) => candidate.start.offset <= endOffset && candidate.end.offset >= startOffset;
  const nodes = range ? allNodes(state.parse.program, (node) => intersects(node.range)) : allNodes(state.parse.program);
  if (settings.parameterNames) {
    for (const item of nodes.filter((node): node is CallExprNode | MethodCallExprNode => node.kind === "CallExpr" || node.kind === "MethodCallExpr")) {
      const signature = signatureForCall(index, state, item, lookups);
      if (!signature) {
        continue;
      }
      item.args.forEach((arg, index) => {
        const param = signature.params[index];
        if (param && !argumentAlreadyNamed(item, param.name)) {
          hints.push(InlayHint.create(lspRange(arg.range).start, `${param.name}:`, InlayHintKind.Parameter));
        }
      });
    }
    for (const item of nodes.filter((node): node is InitExprNode => node.kind === "InitExpr")) {
      const signature = signatureForCall(index, state, item, lookups);
      if (!signature) {
        continue;
      }
      const namedParameters = new Set(signature.params.map((param) => param.name));
      const claimedParameters = new Set(item.kwargs.filter((arg) => namedParameters.has(arg.name)).map((arg) => arg.name));
      item.kwargs.forEach((arg, index) => {
        if (namedParameters.has(arg.name)) {
          return;
        }
        const positional = signature.params[index];
        const param = positional && !claimedParameters.has(positional.name)
          ? positional
          : signature.params.find((candidate) => !claimedParameters.has(candidate.name));
        if (param) {
          claimedParameters.add(param.name);
          hints.push(InlayHint.create(lspRange(arg.value.range).start, `${param.name}:`, InlayHintKind.Parameter));
        }
      });
    }
    for (const item of nodes) {
      if (item.kind === "MallocExpr") {
        hints.push(InlayHint.create(lspRange((item as MallocExprNode).size.range).start, "size:", InlayHintKind.Parameter));
      } else if (item.kind === "SizeOfExpr") {
        hints.push(InlayHint.create(lspRange((item as SizeOfExprNode).targetType.range).start, "type:", InlayHintKind.Parameter));
      } else if (item.kind === "CastExpr") {
        hints.push(InlayHint.create(lspRange((item as CastExprNode).operand.range).start, "expr:", InlayHintKind.Parameter));
      } else if (item.kind === "FreeStmt") {
        hints.push(InlayHint.create(lspRange((item as FreeStmtNode).expr.range).start, "value:", InlayHintKind.Parameter));
      } else if (item.kind === "PrintStmt") {
        hints.push(InlayHint.create(lspRange((item as PrintStmtNode).value.range).start, "value:", InlayHintKind.Parameter));
      }
    }
  }
  if (settings.inferredTypes) {
    const usefulRanges = usefulInferredTypeRanges(nodes);
    for (const item of state.analysis.expressionTypes.filter((candidate) =>
      candidate.range.uri === state.uri && usefulRanges.has(velaRangeKey(candidate.range)))) {
      if (!isUsefulInlayType(item.type)) {
        continue;
      }
      hints.push(InlayHint.create(lspRange(item.range).end, `: ${typeToString(item.type)}`, InlayHintKind.Type));
    }
  }
  if (settings.layout) {
    for (const symbol of state.analysis.symbols.filter((symbol) => symbol.uri === state.uri && intersects(symbol.selectionRange))) {
      if (symbol.kind === "class" && symbol.type.kind === "class") {
        hints.push(InlayHint.create(lspRange(symbol.selectionRange).end, ` size ${symbol.type.size}`, InlayHintKind.Type));
      }
      if (symbol.kind === "field" && symbol.type && symbol.decl?.kind === "VarDecl") {
        const owner = state.analysis.symbols.find((candidate) =>
          candidate.kind === "class"
          && candidate.uri === symbol.uri
          && candidate.moduleName === symbol.moduleName
          && candidate.name === symbol.className);
        const field = owner?.type.kind === "class" ? owner.type.fields.find((candidate) => candidate.name === symbol.name) : undefined;
        if (field?.offset !== undefined) {
          hints.push(InlayHint.create(lspRange(symbol.selectionRange).end, ` @${field.offset}`, InlayHintKind.Type));
        }
      }
      if (symbol.kind === "method" && symbol.className) {
        const owner = state.analysis.symbols.find((candidate) =>
          candidate.kind === "class"
          && candidate.uri === symbol.uri
          && candidate.moduleName === symbol.moduleName
          && candidate.name === symbol.className);
        const slot = owner?.type.kind === "class" ? owner.type.vtable[symbol.name] : undefined;
        if (slot !== undefined) {
          hints.push(InlayHint.create(lspRange(symbol.selectionRange).end, ` vslot ${slot}`, InlayHintKind.Type));
        }
      }
    }
  }
  return range ? hints.filter((hint) => positionInRange(hint.position, range)) : hints;
}

/** `position` in the half-open `range` the client asked hints for. */
function positionInRange(position: { line: number; character: number }, range: Range): boolean {
  if (position.line < range.start.line || position.line > range.end.line) {
    return false;
  }
  if (position.line === range.start.line && position.character < range.start.character) {
    return false;
  }
  return !(position.line === range.end.line && position.character >= range.end.character);
}

function isUsefulInlayType(type: VelaType | undefined): boolean {
  if (!type || type.kind === "unknown" || type.kind === "void") {
    return false;
  }
  return type.kind !== "ptr" || type.inner.kind !== "unknown";
}

function usefulInferredTypeRanges(nodes: BaseNode[]): Set<string> {
  const ranges = new Set<string>();
  for (const node of nodes) {
    if (node.kind === "VarDecl" && (node as VarDeclNode).initializer) {
      ranges.add(velaRangeKey((node as VarDeclNode).initializer!.range));
    }
  }
  return ranges;
}

function velaRangeKey(range: VelaRange): string {
  return `${range.uri}:${range.start.offset}:${range.end.offset}`;
}

export function foldingRanges(state: FileState): FoldingRange[] {
  const ranges: FoldingRange[] = [];
  for (const node of allNodes(state.parse.program)) {
    if (["ModuleDecl", "ClassDecl", "TypeDecl", "FunctionDecl", "BlockStmt", "AsmBlock"].includes(node.kind) && node.range.end.line > node.range.start.line) {
      ranges.push(FoldingRange.create(node.range.start.line - 1, node.range.end.line - 1, node.range.start.column - 1, node.range.end.column - 1, node.kind === "AsmBlock" ? FoldingRangeKind.Region : undefined));
    }
  }
  for (const module of state.parse.program.modules) {
    if (module.imports.length > 1) {
      ranges.push(FoldingRange.create(module.imports[0]!.range.start.line - 1, module.imports.at(-1)!.range.end.line - 1, undefined, undefined, FoldingRangeKind.Imports));
    }
  }
  ranges.push(...commentFoldingRanges(state));
  return ranges;
}

function commentFoldingRanges(state: FileState): FoldingRange[] {
  const ranges: FoldingRange[] = [];
  const comments = state.parse.allTokens
    .filter((token) => token.kind === TokenKind.Comment)
    .sort((left, right) => left.range.start.offset - right.range.start.offset);
  let groupStart: Token | undefined;
  let previous: Token | undefined;
  for (const token of comments) {
    if (!groupStart) {
      groupStart = token;
      previous = token;
      continue;
    }
    if (previous && token.range.start.line === previous.range.start.line + 1) {
      previous = token;
      continue;
    }
    if (previous && previous.range.start.line > groupStart.range.start.line) {
      ranges.push(FoldingRange.create(groupStart.range.start.line - 1, previous.range.start.line - 1, undefined, undefined, FoldingRangeKind.Comment));
    }
    groupStart = token;
    previous = token;
  }
  if (groupStart && previous && previous.range.start.line > groupStart.range.start.line) {
    ranges.push(FoldingRange.create(groupStart.range.start.line - 1, previous.range.start.line - 1, undefined, undefined, FoldingRangeKind.Comment));
  }
  return ranges;
}

export function selectionRanges(state: FileState, positions: { line: number; character: number }[]): SelectionRange[] {
  return positions.map((position) => {
    const offset = lspPositionToOffset(state.text, position);
    const token = state.parse.allTokens.find((item) => containsOffset(item.range, offset));
    const ranges = distinctRanges([
      ...(token ? [lspRange(token.range)] : []),
      ...nodesAtOffset(state.parse.program, offset)
        .filter((node) => node.kind !== "Program")
        .sort((a, b) => (a.range.end.offset - a.range.start.offset) - (b.range.end.offset - b.range.start.offset))
        .map((node) => lspRange(node.range)),
    ]);
    return ranges.reduceRight<SelectionRange | undefined>((parent, range) => SelectionRange.create(range, parent), undefined) ?? SelectionRange.create(emptySelectionRange(state.text, position));
  });
}

function distinctRanges(ranges: Range[]): Range[] {
  const seen = new Set<string>();
  return ranges.filter((range) => {
    const key = `${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function emptySelectionRange(text: string, position: { line: number; character: number }): Range {
  const lines = text.split(/\r?\n/u);
  const line = Math.max(0, Math.min(position.line, Math.max(0, lines.length - 1)));
  const character = Math.max(0, Math.min(position.character, lines[line]?.length ?? 0));
  return Range.create(line, character, line, character);
}

export function prepareCallHierarchy(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): CallHierarchyItem[] {
  return symbolsAtPosition(index, uri, position)
    .filter((symbol) => ["function", "method"].includes(symbol.kind))
    .map((symbol) => callHierarchyItem(index, symbol));
}

export function incomingCalls(index: WorkspaceIndex, item: CallHierarchyItem): CallHierarchyIncomingCall[] {
  const symbol = symbolForCallHierarchyItem(index, item);
  if (!symbol) {
    return [];
  }
  const incoming = new Map<string, { from: VelaSymbol; ranges: Range[] }>();
  for (const state of index.allFiles()) {
    for (const edge of state.analysis.callEdges.filter((edge) => edge.range.uri === state.uri && edge.to.id === symbol.id)) {
      const key = edge.from.id;
      const existing = incoming.get(key) ?? { from: edge.from, ranges: [] };
      existing.ranges.push(lspRange(edge.range));
      incoming.set(key, existing);
    }
  }
  return [...incoming.values()].map((entry) => ({
    from: callHierarchyItem(index, entry.from),
    fromRanges: entry.ranges,
  }));
}

export function outgoingCalls(index: WorkspaceIndex, item: CallHierarchyItem): CallHierarchyOutgoingCall[] {
  const symbol = symbolForCallHierarchyItem(index, item);
  if (!symbol) {
    return [];
  }
  const outgoing = new Map<string, { to: VelaSymbol; ranges: Range[] }>();
  for (const state of index.allFiles()) {
    for (const edge of state.analysis.callEdges.filter((edge) => edge.range.uri === state.uri && edge.from.id === symbol.id)) {
      const existing = outgoing.get(edge.to.id) ?? { to: edge.to, ranges: [] };
      existing.ranges.push(lspRange(edge.range));
      outgoing.set(edge.to.id, existing);
    }
  }
  return [...outgoing.values()].map((entry) => ({
    to: callHierarchyItem(index, entry.to),
    fromRanges: entry.ranges,
  }));
}

function symbolForCallHierarchyItem(index: WorkspaceIndex, item: CallHierarchyItem): VelaSymbol | undefined {
  const byId = item.data !== undefined ? index.symbolById(String(item.data)) : undefined;
  const canonicalUri = index.canonicalUri(item.uri);
  return byId ?? index.allSymbols().find((candidate) => candidate.uri === canonicalUri && candidate.name === item.name);
}

export function prepareTypeHierarchy(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): TypeHierarchyItem[] {
  const symbol = symbolsAtPosition(index, uri, position)[0];
  if (!symbol || !["class", "type"].includes(symbol.kind)) {
    return [];
  }
  return [typeHierarchyItem(index, symbol)];
}

export function supertypes(index: WorkspaceIndex, item: TypeHierarchyItem): TypeHierarchyItem[] {
  const lookups = new RequestLookups();
  const symbol = index.symbolById(String(item.data));
  if (!symbol || !["class", "type"].includes(symbol.kind)) {
    return [];
  }
  const parent = parentSymbolFor(index, symbol, lookups);
  return parent ? [typeHierarchyItem(index, parent)] : [];
}

export function subtypes(index: WorkspaceIndex, item: TypeHierarchyItem): TypeHierarchyItem[] {
  const lookups = new RequestLookups();
  const symbol = index.symbolById(String(item.data));
  if (!symbol) {
    return [];
  }
  return index.allSymbols()
    .filter((candidate) => candidate.kind === "class" && parentIsSymbol(index, candidate, symbol, lookups))
    .map((candidate) => typeHierarchyItem(index, candidate));
}

type CompletionScope = "document" | "module" | "class" | "type" | "signature" | "statement";

function completionScopeAtOffset(state: FileState, offset: number): CompletionScope {
  const fn = functionAtOffset(state, offset);
  if (fn) {
    return fn.bodyBlock && containsOffset(fn.bodyBlock.range, offset)
      ? "statement"
      : "signature";
  }
  if (classAtOffset(state, offset)) {
    return "class";
  }
  if (allNodes(state.parse.program).some((node) => node.kind === "TypeDecl" && containsOffset(node.range, offset))) {
    return "type";
  }
  if (state.parse.program.modules.some((module) => containsOffset(module.range, offset))) {
    return "module";
  }
  return "document";
}

function keywordsForCompletionScope(scope: CompletionScope): (typeof KEYWORD_NAMES)[number][] {
  switch (scope) {
    case "document":
      return ["module"];
    case "module":
      return ["import", "alias", "class", "type"];
    case "class":
      return ["OnAlloc", "OnFree"];
    case "type":
      return ["skeleton"];
    case "signature":
      return [];
    case "statement":
      return ["if", "else", "for", "while", "ret", "ASM"];
  }
}

function isParentTypeCompletionContext(state: FileState, offset: number): boolean {
  let active = tokenBefore(state.parse.allTokens, offset);
  if (active?.kind === TokenKind.Identifier) {
    active = tokenBefore(state.parse.allTokens, active.range.start.offset);
  }
  if (active?.kind !== TokenKind.Colon) {
    return false;
  }
  const declarationName = tokenBefore(state.parse.allTokens, active.range.start.offset);
  const declarationKeyword = declarationName
    ? tokenBefore(state.parse.allTokens, declarationName.range.start.offset)
    : undefined;
  return declarationName?.kind === TokenKind.Identifier
    && (declarationKeyword?.kind === TokenKind.KwClass || declarationKeyword?.kind === TokenKind.KwType);
}

function typeContextCompletions(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): CompletionItem[] {
  return completionVisibleSymbols(index, state, offset, false, lookups)
    .filter((symbol) => symbol.kind === "class" || symbol.kind === "type")
    .map((symbol) => visibleSymbolCompletion(index, state, offset, symbol));
}

function keywordCompletion(label: string): CompletionItem {
  const snippets: Record<string, string> = {
    module: "module ${1:name} {\n    $0\n}",
    class: "class ${1:Name} {\n    $0\n}",
    type: "type ${1:Name} {\n    skeleton ${2:I16} ${3:Method}($0);\n}",
    if: "if (${1:condition}) {\n    $0\n}",
    for: "for (${1:I16 i = 0}; ${2:i < n}; ${3:i++}) {\n    $0\n}",
    while: "while (${1:condition}) {\n    $0\n}",
    ASM: "ASM(\n    [[in]] R0 = ${1:value};\n) {\n    $0\n}",
    OnAlloc: "OnAlloc($1) {\n    $0\n}",
    OnFree: "OnFree() {\n    $0\n}",
    ret: "ret $0;",
  };
  return {
    label,
    kind: CompletionItemKind.Keyword,
    insertText: snippets[label] ?? label,
    insertTextFormat: snippets[label] ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
    sortText: `0_${label}`,
  };
}

function primitiveCompletion(label: string): CompletionItem {
  if (label === "Ptr") {
    return {
      label,
      kind: CompletionItemKind.TypeParameter,
      detail: "Vela pointer type",
      insertText: "Ptr<${1:I16}>",
      insertTextFormat: InsertTextFormat.Snippet,
      sortText: "1_Ptr",
    };
  }
  return {
    label,
    kind: CompletionItemKind.TypeParameter,
    detail: "Vela primitive type",
    sortText: `1_${label}`,
    commitCharacters: [" ", ",", ")", "]", ";"],
  };
}

function builtinCompletion(label: string): CompletionItem {
  const detail: Record<string, string> = {
    Malloc: "Ptr<U0> Malloc(integer-size)",
    Free: "Free(pointer-expression)",
    Init: "Init<Class>(name: value, ...)",
    SizeOf: "U16 SizeOf(Type)",
    Cast: "Cast<T>(expr)",
    Print: "Print(value)",
  };
  const snippets: Record<string, string> = {
    Malloc: "Malloc(${1:size})",
    Free: "Free(${1:pointer})",
    Init: "Init<${1:Class}>(${2:name}: ${3:value})",
    SizeOf: "SizeOf(${1:I16})",
    Cast: "Cast<${1:I16}>(${2:expr})",
    Print: "Print(${1:value})",
  };
  return {
    label,
    kind: CompletionItemKind.Function,
    detail: detail[label],
    documentation: documentationMarkdown(builtinMarkdown(label)),
    sortText: `1_${label}`,
    insertText: snippets[label],
    insertTextFormat: InsertTextFormat.Snippet,
  };
}

function tagCompletion(label: string, asm: boolean): CompletionItem {
  const docs: Record<string, string> = {
    static: "Declares an immutable module-level object with static lifetime.",
    get: "Generates a getter method for the field.",
    set: "Generates a setter method for the field.",
    visible: "Marks the field as visible metadata without generating methods.",
    in: "Binds a visible Vela value as an ASM input register.",
    out: "Binds a visible Vela variable or field as an ASM output register.",
  };
  return {
    label,
    kind: CompletionItemKind.EnumMember,
    detail: asm ? "ASM binding tag" : "Vela field tag",
    documentation: docs[label] === undefined ? undefined : documentationMarkdown(docs[label]),
    sortText: `0_${label}`,
    commitCharacters: ["]", ","],
  };
}

function asmRegisterCompletion(label: string): CompletionItem {
  return {
    label,
    kind: CompletionItemKind.EnumMember,
    detail: "ASM register",
    documentation: documentationMarkdown("General-purpose CPU register usable in ASM bindings."),
    sortText: `0_${label.padStart(2, "0")}`,
    commitCharacters: [" ", "=", ";"],
  };
}

function visibleSymbolCompletions(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): CompletionItem[] {
  return completionVisibleSymbols(index, state, offset, false, lookups)
    .map((symbol) => visibleSymbolCompletion(index, state, offset, symbol));
}

function visibleTypeSymbolCompletions(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): CompletionItem[] {
  return completionVisibleSymbols(index, state, offset, false, lookups)
    .filter((symbol) => symbol.kind === "alias" || symbol.kind === "class" || symbol.kind === "type")
    .map((symbol) => visibleSymbolCompletion(index, state, offset, symbol));
}

function visibleSymbolCompletion(index: WorkspaceIndex, state: FileState, offset: number, symbol: VelaSymbol): CompletionItem {
  const item: CompletionItem = {
    label: symbol.name,
    kind: completionKind(symbol.kind),
    detail: symbolDetail(symbol),
    documentation: symbol.documentation === undefined ? undefined : documentationMarkdown(symbol.documentation),
    sortText: `${symbol.defaultLibrary ? "4" : "2"}_${symbol.name}`,
    commitCharacters: symbolCompletionCommitCharacters(symbol.kind),
    ...callCompletionInsert(symbol, state.text, offset),
  };
  if (symbol.defaultLibrary) {
    const importDecl = index.stdlibImportForSymbol(symbol.name);
    const importEdit = importDecl ? importEditIfMissing(state, importDecl, moduleAtOffset(state, offset)) : undefined;
    if (importEdit) {
      item.additionalTextEdits = [importEdit];
    }
  }
  return item;
}

function visibleValueCompletions(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): CompletionItem[] {
  return completionVisibleSymbols(index, state, offset, true, lookups).map((symbol) => ({
    label: symbol.name,
    kind: completionKind(symbol.kind),
    detail: symbolDetail(symbol),
    documentation: symbol.documentation === undefined ? undefined : documentationMarkdown(symbol.documentation),
    sortText: `${symbol.kind === "field" ? "2" : "1"}_${symbol.name}`,
    commitCharacters: symbolCompletionCommitCharacters(symbol.kind),
    ...callCompletionInsert(symbol, state.text, offset),
  }));
}

function completionVisibleSymbols(index: WorkspaceIndex, state: FileState, offset: number, valuesOnly: boolean, lookups: RequestLookups): VelaSymbol[] {
  const currentFn = functionAtOffset(state, offset);
  const currentClass = classAtOffset(state, offset);
  const currentModule = moduleAtOffset(state, offset);
  const visibleTopLevelIds = topLevelSymbolIdsVisibleFromModule(index, state, currentModule);
  const currentClassSymbol = currentClass ? classSymbolVisibleAtOffset(index, state, currentClass.name, offset, lookups) : undefined;
  const currentClassHierarchy = currentClassSymbol
    ? new Set(classHierarchySymbolsForSymbol(index, currentClassSymbol, lookups).map(classSymbolKey))
    : new Set<string>();
  const candidates: VelaSymbol[] = [];
  const seen = new Set<string>();
  for (const symbol of index.visibleSymbols(state.uri)) {
    if (seen.has(symbol.id) || !isCompletionVisibleSymbol(symbol, state, offset, currentFn, currentClass, currentClassHierarchy, visibleTopLevelIds, valuesOnly)) {
      continue;
    }
    seen.add(symbol.id);
    candidates.push(symbol);
  }
  candidates.sort((left, right) => completionShadowRank(left) - completionShadowRank(right)
    || localScopeSpan(state, left) - localScopeSpan(state, right)
    || right.selectionRange.start.offset - left.selectionRange.start.offset);
  const result: VelaSymbol[] = [];
  const visibleValueNames = new Set<string>();
  for (const symbol of candidates) {
    if (["local", "param", "field", "global"].includes(symbol.kind)) {
      if (visibleValueNames.has(symbol.name)) {
        continue;
      }
      visibleValueNames.add(symbol.name);
    }
    result.push(symbol);
  }
  return result;
}

function isCompletionVisibleSymbol(
  symbol: VelaSymbol,
  state: FileState,
  offset: number,
  currentFn: FunctionDeclNode | undefined,
  currentClass: ClassDeclNode | undefined,
  currentClassHierarchy: Set<string>,
  visibleTopLevelIds: Set<string>,
  valuesOnly: boolean,
): boolean {
  if (symbol.kind === "global") {
    return visibleTopLevelIds.has(symbol.id) || Boolean(symbol.defaultLibrary);
  }
  if (symbol.kind === "local" || symbol.kind === "param") {
    if (symbol.generated && symbol.name === "self") {
      return !!currentFn && !!currentClass && symbol.className === currentClass.name;
    }
    if (!currentFn || !containsOffset(currentFn.range, symbol.selectionRange.start.offset) || symbol.selectionRange.start.offset > offset) {
      return false;
    }
    return symbol.kind === "param" || localScopeContainsOffset(state, symbol, offset);
  }
  if (symbol.kind === "field") {
    return !!currentClass && !!symbol.className && currentClassHierarchy.has(symbolOwnerClassKey(symbol));
  }
  if (valuesOnly) {
    return false;
  }
  return ["alias", "class", "type", "function"].includes(symbol.kind)
    && (visibleTopLevelIds.has(symbol.id) || Boolean(symbol.defaultLibrary));
}

function completionShadowRank(symbol: VelaSymbol): number {
  return symbol.kind === "local" ? 0
    : symbol.kind === "param" ? 1
      : symbol.kind === "field" ? 2
        : symbol.kind === "global" ? 3
          : 4;
}

function localScopeContainsOffset(state: FileState, symbol: VelaSymbol, offset: number): boolean {
  const range = localScopeRange(state, symbol);
  return !!range && containsOffset(range, offset);
}

function localScopeSpan(state: FileState, symbol: VelaSymbol): number {
  const range = symbol.kind === "local" ? localScopeRange(state, symbol) : undefined;
  return range ? range.end.offset - range.start.offset : Number.MAX_SAFE_INTEGER;
}

function localScopeRange(state: FileState, symbol: VelaSymbol): VelaRange | undefined {
  const declarationOffset = symbol.selectionRange.start.offset;
  const blockRanges = allNodes(state.parse.program)
    .filter((node): node is BlockStmtNode => node.kind === "BlockStmt" && containsOffset(node.range, declarationOffset))
    .map((node) => node.range);
  const forRanges = allNodes(state.parse.program)
    .filter((node): node is ForStmtNode => node.kind === "ForStmt")
    .filter((node) => !!node.init && containsOffset(node.init.range, declarationOffset))
    .map((node) => node.range);
  const functionRange = functionAtOffset(state, declarationOffset)?.range;
  return [...blockRanges, ...forRanges, ...(functionRange ? [functionRange] : [])]
    .sort((left, right) => rangeLength(left) - rangeLength(right))[0];
}

function topLevelSymbolIdsVisibleFromModule(index: WorkspaceIndex, state: FileState, module: ModuleDeclNode | undefined): Set<string> {
  const visible = new Set<string>();
  if (!module) {
    return visible;
  }
  for (const symbol of state.analysis.symbols) {
    if (symbol.uri === state.uri && symbol.moduleName === module.name && isTopLevelSymbol(symbol)) {
      visible.add(symbol.id);
    }
  }
  for (const imp of module.imports) {
    const targets = imp.wildcard || imp.modules.includes("*")
      ? index.filesForImport(imp)
      : imp.modules.flatMap((moduleName) => {
        const target = index.moduleForImport(imp, moduleName);
        return target ? [target] : [];
      });
    for (const target of targets) {
      const importedModuleName = target.parse.program.modules[0]?.name;
      for (const symbol of target.analysis.symbols) {
        if (symbol.uri === target.uri && symbol.moduleName === importedModuleName && isTopLevelSymbol(symbol)) {
          visible.add(symbol.id);
        }
      }
    }
  }
  if (moduleNeedsCanonicalBool(module)) {
    const canonical = state.analysis.symbols.find((symbol) => symbol.kind === "class" && symbol.type.kind === "class" && symbol.type.canonicalBool);
    if (canonical) {
      for (const symbol of state.analysis.symbols) {
        if (symbol.uri === canonical.uri && symbol.moduleName === canonical.moduleName && isTopLevelSymbol(symbol)) visible.add(symbol.id);
      }
    }
  }
  return visible;
}

function visibleTopLevelSymbolByName(
  index: WorkspaceIndex,
  state: FileState,
  module: ModuleDeclNode | undefined,
  name: string,
  kinds: Set<string>,
  lookups: RequestLookups,
): VelaSymbol | undefined {
  let byName = lookups.visibleByModule.get(module);
  if (!byName) {
    const ids = topLevelSymbolIdsVisibleFromModule(index, state, module);
    byName = new Map();
    for (const symbol of index.allSymbols()) {
      if (ids.has(symbol.id)) {
        byName.set(symbol.name, [...(byName.get(symbol.name) ?? []), symbol]);
      }
    }
    lookups.visibleByModule.set(module, byName);
  }
  return byName.get(name)?.find((symbol) => kinds.has(symbol.kind));
}

/**
 * Symbol lookups memoized for one LSP request. Every request builds one and passes it down, so each module's visible
 * symbols, each class's methods and each parent class are computed once per request; the workspace cannot change
 * while a request runs.
 */
class RequestLookups {
  /** Top-level symbols visible from each module, keyed by name in index order. */
  readonly visibleByModule = new Map<ModuleDeclNode | undefined, Map<string, VelaSymbol[]>>();
  /** `methodSymbolsForClassSymbol` of each class symbol id. */
  readonly methodsByClass = new Map<string, readonly VelaSymbol[]>();
  /** `parentSymbolFor` of each symbol id. */
  readonly parentBySymbol = new Map<string, VelaSymbol | undefined>();
  private readonly classesByTypeOfFile = new Map<FileState, Map<VelaType, VelaSymbol>>();

  /** First class symbol of each resolved class type in the file's analysis. */
  classSymbolsByType(state: FileState): Map<VelaType, VelaSymbol> {
    let byType = this.classesByTypeOfFile.get(state);
    if (!byType) {
      byType = new Map();
      for (const symbol of state.analysis.symbols) {
        if (symbol.kind === "class" && !byType.has(symbol.type)) {
          byType.set(symbol.type, symbol);
        }
      }
      this.classesByTypeOfFile.set(state, byType);
    }
    return byType;
  }
}

function visibleClassSymbolForInit(index: WorkspaceIndex, state: FileState, initExpr: InitExprNode, lookups: RequestLookups): VelaSymbol | undefined {
  return visibleTopLevelSymbolByName(index, state, moduleAtOffset(state, initExpr.range.start.offset), initExpr.className, new Set(["class"]), lookups);
}

function visibleOnAllocSymbolForInit(index: WorkspaceIndex, state: FileState, initExpr: InitExprNode, lookups: RequestLookups): VelaSymbol | undefined {
  const cls = visibleClassSymbolForInit(index, state, initExpr, lookups);
  return cls ? directLifecycleSymbolForClassSymbol(index, cls, "OnAlloc") : undefined;
}

function classBodyCompletions(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): CompletionItem[] {
  const cls = classBodyAtOffset(state, offset);
  if (!cls?.parent) {
    return [];
  }
  const parent = visibleTopLevelSymbolByName(index, state, moduleAtOffset(state, offset), cls.parent, new Set(["class", "type"]), lookups);
  const implemented = new Set([
    ...cls.methods.map((method) => method.name),
    ...(cls.onAlloc ? [cls.onAlloc.name] : []),
    ...(cls.onFree ? [cls.onFree.name] : []),
  ]);
  if (parent?.kind === "type" && parent.decl?.kind === "TypeDecl") {
    return parent.decl.methods
      .filter((method) => !implemented.has(method.name))
      .map((method) => ({
        label: method.name,
        kind: CompletionItemKind.Method,
        detail: `Implement skeleton ${methodSignatureFromDecl(method)}`,
        insertText: methodSnippetFromDecl(method, state.analysis.symbols.find((symbol) => symbol.decl === method)?.type),
        insertTextFormat: InsertTextFormat.Snippet,
        sortText: `0_skeleton_${method.name}`,
      }));
  }
  if (parent?.kind === "class") {
    return methodSymbolsForClassSymbol(index, parent, lookups)
      .filter((method) => !implemented.has(method.name) && method.name !== "OnAlloc" && method.name !== "OnFree")
      .map((method) => ({
        label: method.name,
        kind: CompletionItemKind.Method,
        detail: `Override ${symbolDetail(method)}`,
        insertText: methodSnippetFromSymbol(method),
        insertTextFormat: InsertTextFormat.Snippet,
        sortText: `0_override_${method.name}`,
      }));
  }
  return [];
}

function classBodyAtOffset(state: FileState, offset: number): ClassDeclNode | undefined {
  const cls = classAtOffset(state, offset);
  if (!cls || offset <= cls.nameRange.end.offset) {
    return undefined;
  }
  const insideMethod = allNodes(cls).some((node) => node.kind === "FunctionDecl" && containsOffset(node.range, offset));
  return insideMethod ? undefined : cls;
}

function classAtOffset(state: FileState, offset: number): ClassDeclNode | undefined {
  return allNodes(state.parse.program)
    .filter((node): node is ClassDeclNode => node.kind === "ClassDecl" && containsOffset(node.range, offset))
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
}

function memberCompletions(index: WorkspaceIndex, state: FileState, dotOffset: number, lookups: RequestLookups): CompletionItem[] {
  const receiverType = memberReceiverTypeAtDot(index, state, dotOffset);
  const actual = receiverType?.kind === "ptr" ? receiverType.inner : receiverType;
  if (!actual || actual.kind !== "class") {
    return [];
  }
  const classSymbol = classSymbolForResolvedType(index, state, actual, dotOffset, lookups);
  const fields = actual.fields.map((field) => {
    const symbol = classSymbol ? fieldSymbolForClassSymbol(index, classSymbol, field.name, lookups) : undefined;
    return {
      label: field.name,
      kind: CompletionItemKind.Field,
      detail: symbol ? symbolDetail(symbol) : sourceTypeToString(field.type, field.declaredType),
      documentation: symbol?.documentation === undefined ? undefined : documentationMarkdown(symbol.documentation),
      sortText: `1_${field.name}`,
      commitCharacters: [".", ",", ";", ")", "]"],
    };
  });
  const methods = (classSymbol ? methodSymbolsForClassSymbol(index, classSymbol, lookups) : methodSymbolsForClass(index, actual.name, lookups))
    .map((method) => ({ label: method.name, kind: CompletionItemKind.Method, detail: symbolDetail(method), documentation: method.documentation === undefined ? undefined : documentationMarkdown(method.documentation), sortText: `2_${method.name}`, ...callCompletionInsert(method, state.text, dotOffset + 1) }));
  return [...fields, ...methods];
}

function memberCompletionDotOffset(tokens: Token[], offset: number): number | undefined {
  const token = tokenBefore(tokens, offset);
  if (token?.kind === TokenKind.Dot) {
    return token.range.start.offset;
  }
  if (token?.kind !== TokenKind.Identifier) {
    return undefined;
  }
  const beforeIdentifier = tokenBefore(tokens, token.range.start.offset);
  return beforeIdentifier?.kind === TokenKind.Dot ? beforeIdentifier.range.start.offset : undefined;
}

function memberReceiverTypeAtDot(index: WorkspaceIndex, state: FileState, dotOffset: number): VelaType | undefined {
  const memberAccess = allNodes(state.parse.program)
    .filter((node): node is FieldAccessExprNode | MethodCallExprNode => node.kind === "FieldAccessExpr" || node.kind === "MethodCallExpr")
    .filter((node) => node.obj.range.end.offset <= dotOffset && containsOffset(node.range, dotOffset))
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
  if (memberAccess?.obj.inferredType) {
    return memberAccess.obj.inferredType;
  }
  const objectToken = [...state.parse.allTokens].reverse().find((token) => token.range.end.offset <= dotOffset && token.kind === TokenKind.Identifier);
  if (!objectToken) {
    return undefined;
  }
  const [symbol] = symbolsAtPosition(index, state.uri, lspPosition(objectToken.range.start));
  return symbol && ["local", "param", "global", "field"].includes(symbol.kind) ? symbol.type : undefined;
}

function methodSymbolsForClass(index: WorkspaceIndex, className: string, lookups: RequestLookups): readonly VelaSymbol[] {
  const cls = classSymbolForName(index, className);
  return cls ? methodSymbolsForClassSymbol(index, cls, lookups) : [];
}

function classMembers(index: WorkspaceIndex, classSymbol: VelaSymbol): VelaSymbol[] {
  return index.symbolLookup().membersByClass.get(classMemberKey(classSymbol.uri, classSymbol.moduleName, classSymbol.name)) ?? [];
}

function methodSymbolsForClassSymbol(index: WorkspaceIndex, classSymbol: VelaSymbol, lookups: RequestLookups): readonly VelaSymbol[] {
  const cached = lookups.methodsByClass.get(classSymbol.id);
  if (cached) {
    return cached;
  }
  const methods = new Map<string, VelaSymbol>();
  for (const cls of classHierarchySymbolsForSymbol(index, classSymbol, lookups)) {
    for (const method of classMembers(index, cls)) {
      if (method.kind !== "method" || isLifecycleName(method.name)) {
        continue;
      }
      const overloadKey = symbolCallableKey(method);
      if (!methods.has(overloadKey)) {
        methods.set(overloadKey, method);
      }
    }
  }
  const result = [...methods.values()];
  lookups.methodsByClass.set(classSymbol.id, result);
  return result;
}

function directLifecycleSymbolForClassSymbol(
  index: WorkspaceIndex,
  classSymbol: VelaSymbol,
  lifecycleName: "OnAlloc" | "OnFree",
): VelaSymbol | undefined {
  return classMembers(index, classSymbol).find((symbol) => symbol.kind === "method" && symbol.name === lifecycleName);
}

function fieldSymbolForClassSymbol(index: WorkspaceIndex, classSymbol: VelaSymbol, fieldName: string, lookups: RequestLookups): VelaSymbol | undefined {
  for (const cls of classHierarchySymbolsForSymbol(index, classSymbol, lookups)) {
    const field = classMembers(index, cls).find((symbol) => symbol.kind === "field" && symbol.name === fieldName);
    if (field) {
      return field;
    }
  }
  return undefined;
}

function classHierarchySymbols(index: WorkspaceIndex, className: string, lookups: RequestLookups): VelaSymbol[] {
  const cls = classSymbolForName(index, className);
  return cls ? classHierarchySymbolsForSymbol(index, cls, lookups) : [];
}

function classHierarchySymbolsForSymbol(index: WorkspaceIndex, classSymbol: VelaSymbol, lookups: RequestLookups): VelaSymbol[] {
  const result: VelaSymbol[] = [];
  const seen = new Set<string>();
  let current: VelaSymbol | undefined = classSymbol;
  while (current && !seen.has(current.id)) {
    result.push(current);
    seen.add(current.id);
    const parent = parentSymbolFor(index, current, lookups);
    current = parent?.kind === "class" ? parent : undefined;
  }
  return result;
}

function parentSymbolFor(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): VelaSymbol | undefined {
  if (!lookups.parentBySymbol.has(symbol.id)) {
    lookups.parentBySymbol.set(symbol.id, resolveParentSymbol(index, symbol, lookups));
  }
  return lookups.parentBySymbol.get(symbol.id);
}

function resolveParentSymbol(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): VelaSymbol | undefined {
  const parentName = parentNameFor(symbol);
  if (!parentName) {
    return undefined;
  }
  const state = index.get(symbol.uri);
  if (state) {
    const module = moduleAtOffset(state, symbol.selectionRange.start.offset);
    const visibleParent = visibleTopLevelSymbolByName(index, state, module, parentName, new Set(["class", "type"]), lookups);
    if (visibleParent) {
      return visibleParent;
    }
  }
  return index.symbolLookup().byName.get(parentName)?.find((candidate) => ["class", "type"].includes(candidate.kind));
}

function parentIsSymbol(index: WorkspaceIndex, child: VelaSymbol, parent: VelaSymbol, lookups: RequestLookups): boolean {
  return parentSymbolFor(index, child, lookups)?.id === parent.id;
}

function parentNameFor(symbol: VelaSymbol): string | undefined {
  if (symbol.type.kind === "class") {
    return symbol.type.parent;
  }
  if (symbol.decl?.kind === "TypeDecl") {
    return symbol.decl.parent;
  }
  return undefined;
}

function classSymbolForName(index: WorkspaceIndex, className: string): VelaSymbol | undefined {
  return index.symbolLookup().byName.get(className)?.find((symbol) => symbol.kind === "class");
}

function classSymbolVisibleAtOffset(index: WorkspaceIndex, state: FileState, className: string, offset: number, lookups: RequestLookups): VelaSymbol | undefined {
  return visibleTopLevelSymbolByName(index, state, moduleAtOffset(state, offset), className, new Set(["class"]), lookups);
}

function classSymbolKey(symbol: VelaSymbol): string {
  return `${symbol.uri}:${symbol.moduleName ?? ""}:${symbol.name}`;
}

function symbolOwnerClassKey(symbol: VelaSymbol): string {
  return `${symbol.uri}:${symbol.moduleName ?? ""}:${symbol.className ?? symbol.name}`;
}

function initNamedArgContext(tokens: Token[], initExpr: InitExprNode, offset: number): { activeName?: string } | undefined {
  const activeArg = initExpr.kwargs.find((arg) =>
    arg.nameRange.start.offset <= offset && offset <= arg.nameRange.end.offset);
  if (activeArg) {
    return { activeName: activeArg.name };
  }
  const previous = tokenBefore(tokens, offset);
  if (!previous || previous.range.start.offset < initExpr.range.start.offset || previous.range.start.offset > initExpr.range.end.offset) {
    return undefined;
  }
  if (previous.kind === TokenKind.LParen || previous.kind === TokenKind.Comma) {
    return {};
  }
  return undefined;
}

function initNamedArgCompletions(index: WorkspaceIndex, state: FileState, initExpr: InitExprNode, activeName: string | undefined, lookups: RequestLookups): CompletionItem[] {
  const onAlloc = visibleOnAllocSymbolForInit(index, state, initExpr, lookups);
  const used = new Set(initExpr.kwargs.map((arg) => arg.name));
  return (onAlloc?.params ?? [])
    .filter((param) => !used.has(param.name) || param.name === activeName)
    .map((param, order) => ({
      label: param.name,
      kind: CompletionItemKind.Property,
      detail: `${sourceTypeToString(param.type, param.declaredType)} ${param.name}`,
      insertText: `${param.name}: $0`,
      insertTextFormat: InsertTextFormat.Snippet,
      sortText: `0_${order}_${param.name}`,
    }));
}

function importCompletions(index: WorkspaceIndex, tokens: Token[], imp: ImportDeclNode, offset: number): CompletionItem[] {
  const context = importCompletionContext(tokens, imp, offset);
  const prefix = context === "module" ? imp.package : importPackagePrefixAtOffset(imp, offset);
  const items: CompletionItem[] = index.importPackageSegments(prefix, context === "module" ? "module" : "directory").map((label) => ({
    label,
    kind: CompletionItemKind.Module,
    detail: context === "module" ? "Vela import module" : "Vela import package segment",
    documentation: documentationMarkdown(context === "module"
      ? "Module file available from the workspace or bundled stdlib."
      : "Package segment available from the workspace or bundled stdlib."),
    sortText: `1_${label}`,
    commitCharacters: context === "module" ? [",", "}"] : [":"],
  }));
  if (context === "module") {
    items.unshift({
      label: "*",
      kind: CompletionItemKind.Module,
      detail: "Wildcard import all modules in package",
      commitCharacters: ["}"],
      sortText: "0_*",
    });
  }
  return items;
}

function importCompletionContext(tokens: Token[], imp: ImportDeclNode, offset: number): "package" | "module" {
  const importTokens = tokens.filter((token) =>
    token.kind !== TokenKind.Comment
    && token.range.start.offset >= imp.range.start.offset
    && token.range.end.offset <= imp.range.end.offset);
  const listOpen = importTokens.find((token) => token.kind === TokenKind.LBrace);
  const listClose = importTokens.find((token) => token.kind === TokenKind.RBrace && (!listOpen || token.range.start.offset > listOpen.range.start.offset));
  return listOpen && offset >= listOpen.range.end.offset && (!listClose || offset <= listClose.range.start.offset)
    ? "module"
    : "package";
}

function importPackagePrefixAtOffset(imp: ImportDeclNode, offset: number): string[] {
  for (let index = 0; index < imp.packageRanges.length; index++) {
    const range = imp.packageRanges[index]!;
    if (offset <= range.end.offset) {
      return imp.package.slice(0, index);
    }
  }
  return imp.package;
}

function finalizeCompletions(items: CompletionItem[]): CompletionItem[] {
  const result = dedupeCompletions(items).map((item) => ({
    ...item,
    filterText: item.filterText ?? item.label,
    sortText: item.sortText ?? `${completionSortRank(item.kind)}_${item.label}`,
  }));
  const overloadGroups = new Map<string, CompletionItem[]>();
  for (const item of result) {
    const key = `${item.label}\0${item.kind ?? ""}`;
    const group = overloadGroups.get(key) ?? [];
    group.push(item);
    overloadGroups.set(key, group);
  }
  for (const group of overloadGroups.values()) {
    if (group.length < 2 || !group.every((item) => item.kind === CompletionItemKind.Function || item.kind === CompletionItemKind.Method)) {
      continue;
    }
    const ordered = [...group].sort((left, right) => completionIdentity(left).localeCompare(completionIdentity(right)));
    ordered.forEach((item, index) => {
      item.sortText = `${item.sortText}_${String(index).padStart(3, "0")}`;
    });
  }
  return result;
}

function dedupeCompletions(items: CompletionItem[]): CompletionItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = completionIdentity(item);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function completionIdentity(item: CompletionItem): string {
  return [
    item.label,
    item.kind ?? "",
    item.detail ?? "",
    item.insertText ?? "",
    item.insertTextFormat ?? "",
  ].join("\0");
}

function completionSortRank(kind: CompletionItemKind | undefined): string {
  if (kind === CompletionItemKind.Keyword || kind === CompletionItemKind.Snippet) return "0";
  if (kind === CompletionItemKind.Class || kind === CompletionItemKind.Interface || kind === CompletionItemKind.TypeParameter) return "1";
  if (kind === CompletionItemKind.Field || kind === CompletionItemKind.Property || kind === CompletionItemKind.Variable) return "2";
  if (kind === CompletionItemKind.Function || kind === CompletionItemKind.Method) return "3";
  return "4";
}

function symbolCallableKey(symbol: VelaSymbol): string {
  return `${symbol.name}(${symbol.params?.map((param) => typeToString(param.type)).join(",") ?? ""})->${typeToString(symbol.returnType ?? symbol.type)}`;
}

function completionKind(kind: string): CompletionItemKind {
  switch (kind) {
    case "class":
      return CompletionItemKind.Class;
    case "type":
      return CompletionItemKind.Interface;
    case "function":
    case "method":
      return CompletionItemKind.Function;
    case "field":
      return CompletionItemKind.Field;
    case "alias":
      return CompletionItemKind.TypeParameter;
    case "param":
      return CompletionItemKind.Variable;
    default:
      return CompletionItemKind.Variable;
  }
}

/**
 * Functions and methods complete as a call snippet with one placeholder per parameter,
 * like the builtins. When the call's parentheses already follow the completed name
 * (`obj.Me|thod(x)`), only the name is inserted so editing a call never doubles them.
 * Callables carry no commit characters: committing with `(` would type a second one.
 */
function callCompletionInsert(symbol: VelaSymbol, text: string, offset: number): Pick<CompletionItem, "insertText" | "insertTextFormat"> {
  if ((symbol.kind !== "function" && symbol.kind !== "method") || /^\w*\s*\(/.test(text.slice(offset))) {
    return {};
  }
  const params = (symbol.params ?? []).map((param, index) => `\${${index + 1}:${param.name}}`).join(", ");
  return { insertText: `${symbol.name}(${params})`, insertTextFormat: InsertTextFormat.Snippet };
}

function symbolCompletionCommitCharacters(kind: string): string[] | undefined {
  if (kind === "field" || kind === "local" || kind === "param" || kind === "global") {
    return [".", ",", ";", ")", "]"];
  }
  if (kind === "class" || kind === "type" || kind === "alias") {
    return [" ", ",", ")", "]", ";"];
  }
  return undefined;
}

function symbolDetail(symbol: VelaSymbol): string {
  if (symbol.staticObject) return `[[static]] ${sourceTypeToString(symbol.type, symbol.declaredType)} ${symbol.name}`;
  if (symbol.kind === "function" || symbol.kind === "method") {
    return `${sourceTypeToString(symbol.returnType ?? symbol.type, symbol.declaredType)} ${symbol.name}(${symbol.params?.map((param) => `${sourceTypeToString(param.type, param.declaredType)} ${param.name}`).join(", ") ?? ""})`;
  }
  return `${symbol.kind} ${symbol.name}: ${sourceTypeToString(symbol.type, symbol.declaredType)}`;
}

/** Hover Markdown; the code fence names the registered language id `vela` so clients highlight it. */
function symbolMarkdown(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): string {
  const docs = symbol.documentation ? `\n\n${symbol.documentation}` : "";
  if (symbol.kind === "class" && symbol.type.kind === "class") {
    const parent = symbol.type.parent ? ` : ${symbol.type.parent}` : "";
    const lines = [`class ${symbol.name}${parent} // size ${symbol.type.size}`];
    for (const field of symbol.type.fields) {
      const offset = field.offset === undefined ? "" : ` // offset ${field.offset}`;
      lines.push(`field ${sourceTypeToString(field.type, field.declaredType)} ${field.name}${offset}`);
    }
    for (const method of methodSymbolsForClassSymbol(index, symbol, lookups)) {
      const slot = symbol.type.vtable[method.name];
      const slotText = slot === undefined ? "" : ` // vtable slot ${slot}`;
      lines.push(`${symbolDetail(method)}${slotText}`);
    }
    return `\`\`\`vela\n${lines.join("\n")}\n\`\`\`${docs}`;
  }
  if (symbol.kind === "function" || symbol.kind === "method") {
    return `\`\`\`vela\n${symbolDetail(symbol)}\n\`\`\`${docs}`;
  }
  return `\`\`\`vela\n${symbolDetail(symbol)}\n\`\`\`${docs}`;
}

function symbolHoverMarkdown(index: WorkspaceIndex, symbols: VelaSymbol[], lookups: RequestLookups): string {
  return symbols.map((symbol) => {
    const owner = symbols.length > 1 && symbol.className ? `**${symbol.className}.${symbol.name}**\n\n` : "";
    return `${owner}${symbolMarkdown(index, symbol, lookups)}`;
  }).join("\n\n---\n\n");
}

function isSymbolHoverToken(token: Token): boolean {
  return token.kind === TokenKind.Identifier || token.kind === TokenKind.KwOnAlloc || token.kind === TokenKind.KwOnFree;
}

function expressionTypeAtOffset(state: FileState, offset: number): { range: VelaRange; type: VelaType } | undefined {
  return state.analysis.expressionTypes
    .filter((item) => item.range.uri === state.uri && containsOffset(item.range, offset))
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
}

function builtinMarkdown(name: string): string {
  const docs: Record<string, string> = {
    Malloc: "Allocates a byte count and returns `Ptr<U0>`.",
    Free: "Frees a pointer. Class pointers call `OnFree` where applicable. `Free(null)` is valid.",
    Init: "Allocates a class object and calls its `OnAlloc` with named arguments in parameter order.",
    SizeOf: "Returns the static byte size of a Vela type as `U16`.",
    Cast: "Performs explicit integer/pointer casts; casts to or from `F16` are rejected by the backend.",
    Print: "Emits the current one-argument runtime print syscall.",
  };
  return docs[name] ?? name;
}

function asmHoverForToken(state: FileState, token: Token): string | undefined {
  const ctx = tokenClassContext(state);
  if (isAsmRegisterToken(ctx, token)) {
    return `\`${token.value}\`\n\nASM register. Vela validates binding registers as \`R0\`..\`R9\`; assembly body registers are tokenized for navigation and highlighting.`;
  }
  if (isAsmLabelDefinitionToken(ctx, token)) {
    return `\`${token.value}:\`\n\nASM label definition local to this inline assembly block.`;
  }
  if (isAsmBranchTargetToken(ctx, token)) {
    return `\`${token.value}\`\n\nASM branch target label reference.`;
  }
  if (isAsmInstructionToken(ctx, token)) {
    return `\`${token.value}\`\n\nASM instruction mnemonic. The language server highlights inline assembly but leaves instruction semantics to the assembler/backend.`;
  }
  return undefined;
}

function literalType(token: Token): string {
  if (token.kind === TokenKind.FloatLiteral) {
    return "F16";
  }
  if (token.kind === TokenKind.CharLiteral) {
    return "U8";
  }
  if (token.kind === TokenKind.StringLiteral) {
    return "Ptr<U8>";
  }
  return "I16 | U16";
}

function lspSymbolKind(kind: string): SymbolKind {
  switch (kind) {
    case "module":
      return SymbolKind.Module;
    case "class":
      return SymbolKind.Class;
    case "type":
      return SymbolKind.Interface;
    case "function":
      return SymbolKind.Function;
    case "method":
      return SymbolKind.Method;
    case "field":
      return SymbolKind.Field;
    case "alias":
      return SymbolKind.TypeParameter;
    case "param":
      return SymbolKind.Variable;
    default:
      return SymbolKind.Variable;
  }
}

function moduleSymbol(module: ModuleDeclNode): DocumentSymbol {
  return {
    name: module.name,
    kind: SymbolKind.Module,
    range: lspRange(module.range),
    selectionRange: lspRange(module.nameRange),
    children: module.body.map(declSymbol),
  };
}

function declSymbol(node: DeclNode): DocumentSymbol {
  if (node.kind === "ClassDecl") {
    return {
      name: node.name,
      kind: SymbolKind.Class,
      range: lspRange(node.range),
      selectionRange: lspRange(node.nameRange),
      children: [...node.fields.map((field) => ({
        name: field.name,
        kind: SymbolKind.Field,
        range: lspRange(field.range),
        selectionRange: lspRange(field.nameRange),
      })), ...node.methods.map((method) => functionSymbol(method, SymbolKind.Method)), ...(node.onAlloc ? [functionSymbol(node.onAlloc, SymbolKind.Method)] : []), ...(node.onFree ? [functionSymbol(node.onFree, SymbolKind.Method)] : [])],
    };
  }
  if (node.kind === "TypeDecl") {
    return {
      name: node.name,
      kind: SymbolKind.Interface,
      range: lspRange(node.range),
      selectionRange: lspRange(node.nameRange),
      children: node.methods.map((method) => functionSymbol(method, SymbolKind.Method)),
    };
  }
  if (node.kind === "FunctionDecl") {
    return functionSymbol(node);
  }
  return {
    name: "name" in node ? node.name : node.kind,
    kind: node.kind === "AliasDecl" ? SymbolKind.TypeParameter : SymbolKind.Variable,
    range: lspRange(node.range),
    selectionRange: "nameRange" in node ? lspRange(node.nameRange) : lspRange(node.range),
  };
}

function functionSymbol(fn: FunctionDeclNode, kind: SymbolKind = fn.isSkeleton ? SymbolKind.Interface : SymbolKind.Function): DocumentSymbol {
  const children = [
    ...fn.params.map((param) => ({ order: param.range.start.offset, symbol: paramSymbol(param) })),
    ...localVarSymbols(fn).map((local) => ({ order: local.range.start.offset, symbol: varSymbol(local) })),
  ]
    .sort((left, right) => left.order - right.order)
    .map((item) => item.symbol);
  return {
    name: fn.name,
    kind,
    range: lspRange(fn.range),
    selectionRange: lspRange(fn.nameRange),
    children,
  };
}

function paramSymbol(param: FunctionDeclNode["params"][number]): DocumentSymbol {
  return {
    name: param.name,
    kind: SymbolKind.Variable,
    range: lspRange(param.range),
    selectionRange: lspRange(param.nameRange),
  };
}

function varSymbol(node: VarDeclNode): DocumentSymbol {
  return {
    name: node.name,
    kind: SymbolKind.Variable,
    range: lspRange(node.range),
    selectionRange: lspRange(node.nameRange),
  };
}

function localVarSymbols(fn: FunctionDeclNode): VarDeclNode[] {
  return allNodes(fn).filter((node): node is VarDeclNode => node.kind === "VarDecl");
}

interface AsmBody {
  start: number;
  end: number;
  /** Non-comment tokens inside the body braces, in source order. */
  tokens: Token[];
}

/** Per-request file facts for token classification, so each token is classified in O(1). */
interface TokenClassContext {
  state: FileState;
  symbolByToken: Map<Token, VelaSymbol | undefined>;
  importPathTokens: Map<Token, boolean>;
  asmRegisterBindingTokens: Set<Token>;
  asmBodyByToken: Map<Token, { body: AsmBody; position: number }>;
  tagNameTokens: Set<Token>;
  initArgumentTokens: Set<Token>;
}

function tokenClassContext(state: FileState): TokenClassContext {
  const tokens = state.parse.allTokens;
  // Tokens whose start lies in [start, end), matching containsOffset.
  const tokensStartingIn = (range: VelaRange): Token[] => {
    const result: Token[] = [];
    for (let index = tokenIndexAtOrAfter(tokens, range.start.offset); index < tokens.length && tokens[index]!.range.start.offset < range.end.offset; index++) {
      result.push(tokens[index]!);
    }
    return result;
  };

  // Declarations win over references; within each, the first match in analysis order wins.
  const symbolByToken = new Map<Token, VelaSymbol | undefined>();
  for (const symbol of state.analysis.symbols) {
    if (symbol.uri !== state.uri) continue;
    for (const token of tokensStartingIn(symbol.selectionRange)) {
      if (!symbolByToken.has(token)) symbolByToken.set(token, symbol);
    }
  }
  const firstSymbolById = new Map<string, VelaSymbol>();
  for (const symbol of state.analysis.symbols) {
    if (!firstSymbolById.has(symbol.id)) firstSymbolById.set(symbol.id, symbol);
  }
  for (const ref of state.analysis.references) {
    if (ref.uri !== state.uri) continue;
    for (const token of tokensStartingIn(ref.range)) {
      if (!symbolByToken.has(token)) symbolByToken.set(token, firstSymbolById.get(ref.symbolId));
    }
  }

  const importPathTokens = new Map<Token, boolean>();
  const asmRegisterBindingTokens = new Set<Token>();
  const asmBodyByToken = new Map<Token, { body: AsmBody; position: number }>();
  const tagNameTokens = new Set<Token>();
  const initArgumentTokens = new Set<Token>();
  const markTags = (ranges: VelaRange[]) => {
    for (const range of ranges) {
      for (const token of tokensStartingIn(range)) {
        if (isKnownTagName(token.value)) tagNameTokens.add(token);
      }
    }
  };
  for (const node of allNodes(state.parse.program)) {
    if (node.kind === "ImportDecl") {
      const imp = node as ImportDeclNode;
      for (const range of [...imp.packageRanges, ...imp.moduleRanges]) {
        for (const token of tokensStartingIn(range)) {
          const stdlib = imp.package[0] === "stdlib" && containsOffset(imp.range, token.range.start.offset);
          importPathTokens.set(token, (importPathTokens.get(token) ?? false) || stdlib);
        }
      }
    } else if (node.kind === "VarDecl") {
      markTags((node as VarDeclNode).tagRanges);
    } else if (node.kind === "AsmBinding") {
      const binding = node as AsmBindingNode;
      markTags(binding.tagRanges);
      for (const token of tokensStartingIn(binding.registerRange)) {
        if (ASM_REGISTER_NAMES.includes(token.value as (typeof ASM_REGISTER_NAMES)[number])) asmRegisterBindingTokens.add(token);
      }
    } else if (node.kind === "InitExpr") {
      for (const arg of (node as InitExprNode).kwargs) {
        tokensStartingIn(arg.nameRange).forEach((token) => initArgumentTokens.add(token));
      }
    } else if (node.kind === "AsmBlock") {
      const body = asmBodyFor(tokens, node as AsmBlockNode);
      if (!body) continue;
      body.tokens.forEach((token, position) => asmBodyByToken.set(token, { body, position }));
    }
  }
  return { state, symbolByToken, importPathTokens, asmRegisterBindingTokens, asmBodyByToken, tagNameTokens, initArgumentTokens };
}

function asmBodyFor(tokens: Token[], block: AsmBlockNode): AsmBody | undefined {
  let open: Token | undefined;
  let close: Token | undefined;
  for (let index = tokenIndexAtOrAfter(tokens, block.range.start.offset); index < tokens.length && tokens[index]!.range.start.offset < block.range.end.offset; index++) {
    const token = tokens[index]!;
    if (token.range.end.offset > block.range.end.offset) continue;
    if (!open && token.kind === TokenKind.LBrace) open = token;
    if (token.kind === TokenKind.RBrace) close = token;
  }
  if (!open || !close || open.range.end.offset > close.range.start.offset) {
    return undefined;
  }
  const start = open.range.end.offset;
  const end = close.range.start.offset;
  const bodyTokens: Token[] = [];
  for (let index = tokenIndexAtOrAfter(tokens, start); index < tokens.length && tokens[index]!.range.end.offset <= end; index++) {
    const token = tokens[index]!;
    if (token.kind !== TokenKind.Eof && token.kind !== TokenKind.Comment) bodyTokens.push(token);
  }
  return { start, end, tokens: bodyTokens };
}

/** Index of the first token starting at or after `offset`; tokens are in source order. */
function tokenIndexAtOrAfter(tokens: Token[], offset: number): number {
  let low = 0;
  let high = tokens.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (tokens[middle]!.range.start.offset < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function isKnownTagName(value: string): boolean {
  return TAG_NAMES.includes(value as (typeof TAG_NAMES)[number])
    || MODULE_TAG_NAMES.includes(value as (typeof MODULE_TAG_NAMES)[number])
    || ASM_TAG_NAMES.includes(value as (typeof ASM_TAG_NAMES)[number]);
}

/**
 * Semantic types only for tokens whose meaning the TextMate grammar cannot know.
 * Comments, literals, keywords, operators, `null` and `self` keep the grammar's finer scopes.
 */
function semanticTypeForToken(ctx: TokenClassContext, token: Token): SemanticTokenTypes | undefined {
  if (token.kind.toString().startsWith("TY_")) {
    return SemanticTokenTypes.type;
  }
  if (token.kind.toString().startsWith("BI_")) {
    return SemanticTokenTypes.macro;
  }
  if (token.kind !== TokenKind.Identifier) {
    return undefined;
  }
  if (ctx.tagNameTokens.has(token)) {
    return SemanticTokenTypes.enumMember;
  }
  if (isAsmRegisterToken(ctx, token)) {
    return SemanticTokenTypes.enumMember;
  }
  if (isAsmImmediateToken(ctx, token)) {
    return SemanticTokenTypes.number;
  }
  if (isAsmLabelToken(ctx, token)) {
    return SemanticTokenTypes.function;
  }
  if (isAsmInstructionToken(ctx, token)) {
    return SemanticTokenTypes.macro;
  }
  if (ctx.importPathTokens.has(token)) {
    return SemanticTokenTypes.namespace;
  }
  const symbol = ctx.symbolByToken.get(token);
  if (symbol?.generated && symbol.kind === "param" && symbol.name === "self") {
    return undefined;
  }
  if (symbol?.kind === "module") return SemanticTokenTypes.namespace;
  if (symbol?.kind === "alias") return SemanticTokenTypes.type;
  if (symbol?.kind === "class") return SemanticTokenTypes.class;
  if (symbol?.kind === "type") return SemanticTokenTypes.interface;
  if (symbol?.kind === "function") return SemanticTokenTypes.function;
  if (symbol?.kind === "method") return SemanticTokenTypes.method;
  if (symbol?.kind === "field") return SemanticTokenTypes.property;
  if (symbol?.kind === "param") return SemanticTokenTypes.parameter;
  if (!symbol && ctx.initArgumentTokens.has(token)) return SemanticTokenTypes.parameter;
  return SemanticTokenTypes.variable;
}

function semanticModifiersForToken(ctx: TokenClassContext, token: Token): number {
  let mask = 0;
  const symbol = ctx.symbolByToken.get(token);
  if (symbol) {
    if (containsOffset(symbol.selectionRange, token.range.start.offset)) {
      mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.declaration);
      mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.definition);
    }
    if (symbol.defaultLibrary) {
      mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.defaultLibrary);
      mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.readonly);
    }
    if (symbol.staticObject) mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.readonly);
    if (["function", "global"].includes(symbol.kind)) {
      mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.static);
    }
  }
  if (token.kind.toString().startsWith("BI_")) {
    mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.readonly);
  }
  if (ctx.importPathTokens.get(token)) {
    mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.defaultLibrary);
    mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.readonly);
  }
  if (isAsmLabelDefinitionToken(ctx, token)) {
    mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.declaration);
    mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.definition);
  }
  return mask;
}

function isAsmRegisterToken(ctx: TokenClassContext, token: Token): boolean {
  if (token.kind !== TokenKind.Identifier) {
    return false;
  }
  return ctx.asmRegisterBindingTokens.has(token) || (ctx.asmBodyByToken.has(token) && isAsmBodyRegister(token.value));
}

function isAsmImmediateToken(ctx: TokenClassContext, token: Token): boolean {
  return token.kind === TokenKind.Identifier
    && ctx.asmBodyByToken.has(token)
    && /^V(?:0|[1-9][0-9]*)$/u.test(token.value);
}

function isAsmBodyRegister(value: string): boolean {
  return /^(?:R(?:[0-9]|1[0-4])|SP|PC)$/u.test(value);
}

function isAsmLabelToken(ctx: TokenClassContext, token: Token): boolean {
  return isAsmLabelDefinitionToken(ctx, token) || isAsmBranchTargetToken(ctx, token);
}

function isAsmLabelDefinitionToken(ctx: TokenClassContext, token: Token): boolean {
  if (token.kind !== TokenKind.Identifier || !ctx.asmBodyByToken.has(token)) {
    return false;
  }
  return asmBodyNeighbourOnLine(ctx, token, 1)?.kind === TokenKind.Colon;
}

function isAsmBranchTargetToken(ctx: TokenClassContext, token: Token): boolean {
  if (token.kind !== TokenKind.Identifier || !ctx.asmBodyByToken.has(token) || isAsmLabelDefinitionToken(ctx, token)) {
    return false;
  }
  const previous = asmBodyNeighbourOnLine(ctx, token, -1);
  return previous?.kind === TokenKind.Identifier && isAsmBranchMnemonic(previous.value);
}

function isAsmInstructionToken(ctx: TokenClassContext, token: Token): boolean {
  if (token.kind !== TokenKind.Identifier || !ctx.asmBodyByToken.has(token) || isAsmRegisterToken(ctx, token) || isAsmLabelToken(ctx, token)) {
    return false;
  }
  const previous = asmBodyNeighbourOnLine(ctx, token, -1);
  return !previous || previous.kind === TokenKind.Colon;
}

function isAsmBranchMnemonic(value: string): boolean {
  return /^(B|BL|BEQ|BNE|BLT|BGT|BLE|BGE|BMI|BPL|BCS|BCC|BHI|BLS)$/u.test(value);
}

/** The previous (-1) or next (+1) non-comment body token, when it is on the same source line. */
function asmBodyNeighbourOnLine(ctx: TokenClassContext, token: Token, direction: -1 | 1): Token | undefined {
  const entry = ctx.asmBodyByToken.get(token);
  const neighbour = entry?.body.tokens[entry.position + direction];
  return neighbour && neighbour.range.start.line === token.range.start.line ? neighbour : undefined;
}

function callHierarchyItem(index: WorkspaceIndex, symbol: VelaSymbol): CallHierarchyItem {
  return {
    name: symbol.name,
    kind: lspSymbolKind(symbol.kind),
    detail: symbol.className ?? symbol.moduleName ?? "",
    uri: navigationUri(index, symbol.uri),
    range: lspRange(symbol.range),
    selectionRange: lspRange(symbol.selectionRange),
    data: symbol.id,
  };
}

function typeHierarchyItem(index: WorkspaceIndex, symbol: VelaSymbol): TypeHierarchyItem {
  return {
    name: symbol.name,
    kind: lspSymbolKind(symbol.kind),
    detail: symbol.moduleName ?? "",
    uri: navigationUri(index, symbol.uri),
    range: lspRange(symbol.range),
    selectionRange: lspRange(symbol.selectionRange),
    data: symbol.id,
  };
}

function prefixOperatorOffsets(nodes: BaseNode[]): Set<number> {
  return new Set(nodes
    .filter((node): node is UnaryExprNode | DerefExprNode | AddressOfExprNode => ["UnaryExpr", "DerefExpr", "AddressOfExpr"].includes(node.kind))
    .filter((node) => !(node.kind === "UnaryExpr" && node.op.startsWith("post")))
    .map((node) => node.operatorRange.start.offset));
}

function formatTokens(
  text: string,
  tokens: Token[],
  preservedRanges: VelaRange[] = [],
  prefixOperators = new Set<number>(),
  initialIndent = 0,
  indentUnit = "    ",
): string {
  // Output chunks: appending to and indexing one growing string re-flattens it on every token.
  const result: string[] = [];
  const lastChar = (): string | undefined => {
    const last = result.at(-1);
    return last?.[last.length - 1];
  };
  const trimTrailing = (chars: string) => {
    while (result.length > 0) {
      const last = result[result.length - 1]!;
      let end = last.length;
      while (end > 0 && chars.includes(last[end - 1]!)) {
        end -= 1;
      }
      if (end > 0) {
        result[result.length - 1] = last.slice(0, end);
        return;
      }
      result.pop();
    }
  };
  let indent = initialIndent;
  let parenDepth = 0;
  let angleDepth = 0;
  let forHeaderDepth: number | undefined;
  let lineStart = true;
  let previous: Token | undefined;
  const filteredTokens = tokens.filter((item) => item.kind !== TokenKind.Eof);
  const preservedByStart = new Map(preservedRanges.map((range) => [range.start.offset, range]));
  const write = (text: string) => {
    if (lineStart && text.trim()) {
      if (indent > 0) {
        result.push(indentUnit.repeat(indent));
      }
      lineStart = false;
    }
    if (text) {
      result.push(text);
    }
  };
  const trimRight = () => trimTrailing(" \t");
  const newline = () => {
    trimRight();
    if (lastChar() !== "\n") {
      result.push("\n");
    }
    lineStart = true;
  };
  const blankLine = () => {
    trimRight();
    if (result.length === 0) {
      return;
    }
    trimTrailing("\n");
    result.push("\n\n");
    lineStart = true;
  };
  for (let index = 0; index < filteredTokens.length; index++) {
    const token = filteredTokens[index]!;
    if (previous && sourceGapHasBlankLine(text, previous.range.end.offset, token.range.start.offset)) {
      blankLine();
    }
    const preserved = preservedByStart.get(token.range.start.offset);
    if (preserved) {
      if (!lineStart) {
        newline();
      }
      write(text.slice(preserved.start.offset, preserved.end.offset));
      while (index + 1 < filteredTokens.length && filteredTokens[index + 1]!.range.start.offset < preserved.end.offset) {
        index++;
      }
      previous = filteredTokens[index];
      newline();
      continue;
    }
    if (previous?.kind === TokenKind.RBrace && token.kind !== TokenKind.KwElse && !lineStart) {
      newline();
    }
    if (token.kind === TokenKind.Comment) {
      const trailing = previous && previous.range.end.line === token.range.start.line && !lineStart;
      if (!trailing) {
        newline();
      } else if (lastChar() !== " ") {
        write(" ");
      }
      write(token.lexeme);
      newline();
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.RBrace) {
      newline();
      indent = Math.max(0, indent - 1);
      write("}");
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.LBrace) {
      if (!lineStart && lastChar() !== " ") write(" ");
      write("{");
      indent += 1;
      newline();
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.Semicolon) {
      trimRight();
      write(";");
      if (forHeaderDepth !== undefined && parenDepth === forHeaderDepth) {
        write(" ");
        previous = token;
        continue;
      }
      const next = filteredTokens[index + 1];
      if (!(next?.kind === TokenKind.Comment && next.range.start.line === token.range.end.line)) {
        newline();
      }
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.Comma) {
      trimRight();
      write(", ");
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.TagClose) {
      trimRight();
      write(token.lexeme);
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.Lt && previous && isGenericAngleStart(previous)) {
      trimRight();
      write("<");
      angleDepth += 1;
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.Gt && angleDepth > 0) {
      trimRight();
      write(">");
      angleDepth = Math.max(0, angleDepth - 1);
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.Dot || token.kind === TokenKind.DoubleColon) {
      trimRight();
      write(token.lexeme);
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.LParen || token.kind === TokenKind.LBracket) {
      if (previous && [TokenKind.KwIf, TokenKind.KwFor, TokenKind.KwWhile, TokenKind.KwAsm].includes(previous.kind)) {
        if (lastChar() !== " ") write(" ");
      } else {
        trimRight();
      }
      write(token.lexeme);
      if (token.kind === TokenKind.LParen) {
        parenDepth += 1;
        if (previous?.kind === TokenKind.KwFor) {
          forHeaderDepth = parenDepth;
        }
      }
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.RParen || token.kind === TokenKind.RBracket) {
      trimRight();
      write(token.lexeme);
      if (token.kind === TokenKind.RParen) {
        if (forHeaderDepth === parenDepth) {
          forHeaderDepth = undefined;
        }
        parenDepth = Math.max(0, parenDepth - 1);
      }
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.PlusPlus || token.kind === TokenKind.MinusMinus) {
      trimRight();
      write(token.lexeme);
      previous = token;
      continue;
    }
    if (prefixOperators.has(token.range.start.offset)) {
      if (!lineStart && lastChar() !== " " && previous && ![TokenKind.LParen, TokenKind.LBracket, TokenKind.TagOpen, TokenKind.Lt].includes(previous.kind) && !prefixOperators.has(previous.range.start.offset)) {
        write(" ");
      }
      write(token.lexeme);
      previous = token;
      continue;
    }
    if ([TokenKind.Assign, TokenKind.PlusEq, TokenKind.MinusEq, TokenKind.StarEq, TokenKind.SlashEq, TokenKind.Arrow, TokenKind.Eq, TokenKind.Neq, TokenKind.Lt, TokenKind.Gt, TokenKind.Lte, TokenKind.Gte, TokenKind.And, TokenKind.Or, TokenKind.Plus, TokenKind.Minus, TokenKind.Star, TokenKind.Slash, TokenKind.Percent].includes(token.kind)) {
      trimRight();
      write(` ${token.lexeme} `);
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.Colon) {
      trimRight();
      write(": ");
      previous = token;
      continue;
    }
    if (!lineStart && lastChar() !== " " && previous && ![TokenKind.Dot, TokenKind.DoubleColon, TokenKind.LParen, TokenKind.LBracket, TokenKind.TagOpen, TokenKind.Lt].includes(previous.kind) && !prefixOperators.has(previous.range.start.offset)) {
      write(" ");
    }
    write(token.lexeme);
    previous = token;
  }
  return result.join("").trimEnd() + "\n";
}

function sourceGapHasBlankLine(text: string, startOffset: number, endOffset: number): boolean {
  const gap = text.slice(Math.max(0, startOffset), Math.max(startOffset, endOffset));
  return (gap.match(/\r\n|\r|\n/gu)?.length ?? 0) >= 2;
}

function isGenericAngleStart(token: Token): boolean {
  return token.kind === TokenKind.TyPtr || token.kind === TokenKind.BiInit || token.kind === TokenKind.BiCast;
}

function organizeImportsAction(state: FileState): CodeAction | undefined {
  const edits: TextEdit[] = [];
  for (const module of state.parse.program.modules) {
    const imports = module.imports;
    if (imports.length === 0) {
      continue;
    }
    const normalized = imports.map(sortImportModules);
    const sorted = [...normalized].sort((a, b) => formatImportStatement(a, "").localeCompare(formatImportStatement(b, "")));
    if (imports.map((imp) => formatImportStatement(imp, "")).join("\n") === sorted.map((imp) => formatImportStatement(imp, "")).join("\n")) {
      continue;
    }
    edits.push(...sorted.map((imp, index) => TextEdit.replace(lspRange(imports[index]!.range), formatImportStatement(imp, ""))));
  }
  return edits.length > 0 ? CodeAction.create("Sort imports", { changes: { [state.uri]: edits } }, CodeActionKind.SourceOrganizeImports) : undefined;
}

function sortImportModules(imp: ImportDeclNode): ImportDeclNode {
  return imp.wildcard || imp.modules.includes("*")
    ? imp
    : { ...imp, modules: [...imp.modules].sort((a, b) => a.localeCompare(b)) };
}

function importRefactorActions(index: WorkspaceIndex, state: FileState): CodeAction[] {
  const actions: CodeAction[] = [];
  for (const imp of state.parse.program.modules.flatMap((module) => module.imports)) {
    const modules = wildcardModuleNames(index, imp);
    if (modules.length === 0) {
      continue;
    }
    if (imp.wildcard || imp.modules.includes("*")) {
      const expanded = { ...imp, modules, wildcard: false };
      actions.push(CodeAction.create(
        `Expand wildcard import ${imp.package.join("::")}::{*}`,
        { changes: { [state.uri]: [TextEdit.replace(lspRange(imp.range), formatImportStatement(expanded, ""))] } },
        CodeActionKind.RefactorRewrite,
      ));
      continue;
    }
    if (sameStringSet(imp.modules, modules)) {
      const wildcard = { ...imp, modules: ["*"], wildcard: true };
      actions.push(CodeAction.create(
        `Convert import list to wildcard ${imp.package.join("::")}::{*}`,
        { changes: { [state.uri]: [TextEdit.replace(lspRange(imp.range), formatImportStatement(wildcard, ""))] } },
        CodeActionKind.RefactorRewrite,
      ));
    }
  }
  return actions;
}

function wildcardModuleNames(index: WorkspaceIndex, imp: ImportDeclNode): string[] {
  const wildcard = { ...imp, modules: ["*"], wildcard: true };
  const names = new Set<string>();
  for (const state of index.filesForImport(wildcard)) {
    const name = moduleFileName(state.path);
    if (name) {
      names.add(name);
    }
  }
  return [...names].sort();
}

function moduleFileName(path: string): string | undefined {
  const file = path.replace(/\\/g, "/").split("/").at(-1);
  return file?.endsWith(".vl") ? file.slice(0, -3) : undefined;
}

function importRenameEditsForState(
  state: FileState,
  renames: { oldImport: { package: string[]; moduleName: string }; newImport: { package: string[]; moduleName: string } }[],
): TextEdit[] {
  const edits: TextEdit[] = [];
  for (const module of state.parse.program.modules) {
    const explicitImports = module.imports.filter((imp) => !imp.wildcard && !imp.modules.includes("*"));
    const plans = new Map<ImportDeclNode, Map<string, { package: string[]; modules: string[] }>>();
    const additions = new Map<ImportDeclNode, string[]>();
    for (const imp of explicitImports) {
      const applicable = renames.filter(({ oldImport }) =>
        sameStringArray(imp.package, oldImport.package) && imp.modules.includes(oldImport.moduleName));
      if (applicable.length === 0) {
        continue;
      }
      const groups = new Map<string, { package: string[]; modules: string[] }>();
      for (const moduleName of imp.modules) {
        const rename = applicable.find(({ oldImport }) => oldImport.moduleName === moduleName);
        const target = rename?.newImport ?? { package: imp.package, moduleName };
        const key = target.package.join("\0");
        const group = groups.get(key) ?? { package: target.package, modules: [] };
        if (!group.modules.includes(target.moduleName)) {
          group.modules.push(target.moduleName);
        }
        groups.set(key, group);
      }
      for (const [key, group] of [...groups]) {
        if (sameStringArray(group.package, imp.package)) {
          continue;
        }
        const existingTarget = explicitImports.find((candidate) => candidate !== imp && sameStringArray(candidate.package, group.package));
        if (!existingTarget) {
          continue;
        }
        const pending = additions.get(existingTarget) ?? [];
        for (const name of group.modules) {
          if (!pending.includes(name) && !existingTarget.modules.includes(name)) {
            pending.push(name);
          }
        }
        additions.set(existingTarget, pending);
        groups.delete(key);
      }
      plans.set(imp, groups);
    }
    for (const [target, names] of additions) {
      const groups = plans.get(target);
      if (groups) {
        const key = target.package.join("\0");
        const group = groups.get(key) ?? { package: target.package, modules: [...target.modules] };
        for (const name of names) {
          if (!group.modules.includes(name)) group.modules.push(name);
        }
        groups.set(key, group);
      } else if (names.length > 0) {
        plans.set(target, new Map([[target.package.join("\0"), { package: target.package, modules: [...target.modules, ...names] }]]));
      }
    }
    for (const [imp, groups] of plans) {
      const ordered = [...groups.values()].sort((left, right) =>
        Number(!sameStringArray(left.package, imp.package)) - Number(!sameStringArray(right.package, imp.package)));
      if (ordered.length === 0) {
        edits.push(TextEdit.replace(lspRange(importLineRange(state, imp)), ""));
        continue;
      }
      const lineStart = lineStartOffset(state.text, imp.range.start.offset);
      const indent = state.text.slice(lineStart, imp.range.start.offset);
      const eol = sourceEol(state.text);
      const replacement = ordered.map((group, index) => formatImportStatement({ ...imp, package: group.package, modules: group.modules, wildcard: false }, index === 0 ? "" : indent)).join(eol);
      edits.push(TextEdit.replace(lspRange(imp.range), replacement));
    }
  }
  return edits;
}

function moduleDeclarationRenameEditsForState(state: FileState, oldModuleName: string, newModuleName: string): TextEdit[] {
  if (!validModuleName(newModuleName)) {
    return [];
  }
  return state.parse.program.modules
    .filter((module) => module.name === oldModuleName)
    .map((module) => TextEdit.replace(lspRange(module.nameRange), newModuleName));
}

function importDeleteEditsForState(state: FileState, deletedImports: { package: string[]; moduleName: string }[]): TextEdit[] {
  const edits: TextEdit[] = [];
  for (const imp of state.parse.program.modules.flatMap((module) => module.imports)) {
    if (imp.wildcard || imp.modules.includes("*")) {
      continue;
    }
    const deletedNames = new Set(deletedImports
      .filter((deleted) => sameStringArray(deleted.package, imp.package))
      .map((deleted) => deleted.moduleName));
    if (deletedNames.size === 0) {
      continue;
    }
    const remaining = imp.modules.filter((moduleName) => !deletedNames.has(moduleName));
    if (remaining.length === imp.modules.length) {
      continue;
    }
    if (remaining.length === 0) {
      edits.push(TextEdit.replace(lspRange(importLineRange(state, imp)), ""));
    } else {
      edits.push(TextEdit.replace(lspRange(imp.range), formatImportStatement({ ...imp, modules: remaining, wildcard: false }, "")));
    }
  }
  return edits;
}

function sameStringSet(left: string[], right: string[]): boolean {
  const normalizedLeft = [...new Set(left)].sort();
  const normalizedRight = [...new Set(right)].sort();
  return normalizedLeft.length === normalizedRight.length && normalizedLeft.every((item, index) => item === normalizedRight[index]);
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function unusedImportActions(index: WorkspaceIndex, state: FileState): CodeAction[] {
  const actions: CodeAction[] = [];
  for (const module of state.parse.program.modules) {
    const usedSymbolIds = new Set(state.analysis.references
      .filter((ref) => ref.uri === state.uri && containsOffset(module.range, ref.range.start.offset))
      .map((ref) => ref.symbolId));
    for (const imp of module.imports) {
      if (imp.wildcard || imp.modules.includes("*")) {
        const targets = index.filesForImport(imp);
        if (targets.length === 0) {
          continue;
        }
        const exportedIds = targets.flatMap((target) => importedExportSymbols(state, target.uri).map((symbol) => symbol.id));
        const used = exportedIds.some((id) => usedSymbolIds.has(id));
        if (!used) {
          actions.push(CodeAction.create(
            `Remove unused import ${imp.package.join("::")}::{*}`,
            { changes: { [state.uri]: [TextEdit.replace(lspRange(importLineRange(state, imp)), "")] } },
            CodeActionKind.SourceOrganizeImports,
          ));
        }
        continue;
      }
      for (let i = 0; i < imp.modules.length; i++) {
        const moduleName = imp.modules[i];
        if (!moduleName) {
          continue;
        }
        const target = index.moduleForImport(imp, moduleName);
        if (!target) {
          continue;
        }
        const exportedIds = importedExportSymbols(state, target.uri).map((symbol) => symbol.id);
        const used = exportedIds.some((id) => usedSymbolIds.has(id));
        if (!used) {
          actions.push(CodeAction.create(
            `Remove unused import '${moduleName}'`,
            { changes: { [state.uri]: [removeImportModuleEdit(state, imp, i)] } },
            CodeActionKind.SourceOrganizeImports,
          ));
        }
      }
    }
  }
  return actions;
}

function importedExportSymbols(state: FileState, targetUri: string): VelaSymbol[] {
  return state.analysis.symbols.filter((symbol) => symbol.uri === targetUri && ["alias", "class", "type", "function", "global"].includes(symbol.kind));
}

function removeImportModuleEdit(state: FileState, imp: ImportDeclNode, moduleIndex: number): TextEdit {
  if (imp.modules.length <= 1) {
    return TextEdit.replace(lspRange(importLineRange(state, imp)), "");
  }
  const current = imp.moduleRanges[moduleIndex];
  if (!current) {
    return TextEdit.replace(lspRange(imp.range), formatImportStatement(imp, ""));
  }
  if (moduleIndex < imp.modules.length - 1) {
    const next = imp.moduleRanges[moduleIndex + 1];
    const end = next?.start.offset ?? current.end.offset;
    return TextEdit.replace(lspRange(rangeBetween(state.text, state.uri, current.start.offset, end)), "");
  }
  const previous = imp.moduleRanges[moduleIndex - 1];
  const start = previous?.end.offset ?? current.start.offset;
  return TextEdit.replace(lspRange(rangeBetween(state.text, state.uri, start, current.end.offset)), "");
}

function importLineRange(state: FileState, imp: ImportDeclNode): VelaRange {
  const start = lineStartOffset(state.text, imp.range.start.offset);
  let end = imp.range.end.offset;
  if (state.text.slice(end, end + 2) === "\r\n") {
    end += 2;
  } else if (state.text[end] === "\n") {
    end += 1;
  }
  return rangeBetween(state.text, state.uri, start, end);
}

function lineStartOffset(text: string, offset: number): number {
  return text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
}

function overrideMethodActions(index: WorkspaceIndex, state: FileState, lookups: RequestLookups): CodeAction[] {
  const actions: CodeAction[] = [];
  for (const cls of state.parse.program.modules.flatMap((module) => module.body).filter((node): node is ClassDeclNode => node.kind === "ClassDecl" && !!node.parent)) {
    const parent = visibleTopLevelSymbolByName(index, state, moduleAtOffset(state, cls.nameRange.start.offset), cls.parent!, new Set(["class"]), lookups);
    if (!parent) {
      continue;
    }
    const missing = missingOverrideMethods(index, cls, parent, lookups);
    if (missing.length === 0) {
      continue;
    }
    const edit = TextEdit.insert(classBodyInsertPosition(state, cls), missing.map((method) => methodStubTextFromSymbol(state, cls, method)).join(""));
    actions.push(CodeAction.create(`Generate overrides for class '${cls.name}'`, { changes: { [state.uri]: [edit] } }, CodeActionKind.RefactorRewrite));
  }
  return actions;
}

function missingOverrideMethods(index: WorkspaceIndex, cls: ClassDeclNode, parent: VelaSymbol, lookups: RequestLookups): VelaSymbol[] {
  const implemented = new Set([
    ...cls.methods.map((method) => method.name),
    ...(cls.onAlloc ? [cls.onAlloc.name] : []),
    ...(cls.onFree ? [cls.onFree.name] : []),
  ]);
  return methodSymbolsForClassSymbol(index, parent, lookups)
    .filter((method) => !implemented.has(method.name) && method.name !== "OnAlloc" && method.name !== "OnFree");
}

function fieldTagActions(state: FileState): CodeAction[] {
  const actions: CodeAction[] = [];
  for (const cls of state.parse.program.modules.flatMap((module) => module.body).filter((node): node is ClassDeclNode => node.kind === "ClassDecl")) {
    for (const field of cls.fields) {
      const missing = ["get", "set"].filter((tag) => !field.tags.includes(tag));
      if (missing.length === 0) {
        continue;
      }
      actions.push(CodeAction.create(
        `Generate get/set tags for field '${field.name}'`,
        { changes: { [state.uri]: [fieldTagEdit(state, field, missing)] } },
        CodeActionKind.RefactorRewrite,
      ));
    }
  }
  return actions;
}

function fieldTagEdit(state: FileState, field: VarDeclNode, missing: string[]): TextEdit {
  if (field.tagRanges.length === 0) {
    return TextEdit.insert(lspRange(field.range).start, `[[${missing.join(", ")}]] `);
  }
  const tags = [...field.tags, ...missing];
  const first = field.tagRanges[0]!;
  const last = field.tagRanges.at(-1)!;
  return TextEdit.replace(lspRange(rangeBetween(state.text, state.uri, first.start.offset, last.end.offset)), tags.join(", "));
}

function renameConflictingDeclarationAction(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction | undefined {
  const code = String(diagnostic.code ?? "");
  if (!["vela.sem.reservedName", "vela.sem.duplicateTopLevel", "vela.sem.includedTopLevelCollision", "vela.sem.flatAssemblyCollision"].includes(code)) {
    return undefined;
  }
  const oldName = textForRange(state.text, diagnostic.range).trim();
  const base = suggestedDeclarationName(oldName);
  const symbol = index.findSymbolAt(state.uri, diagnostic.range.start);
  if (!symbol || symbol.generated || symbol.defaultLibrary || symbol.kind === "builtin") {
    return renameConflictingRangeAction(state, diagnostic, oldName, base);
  }
  if (symbol.kind === "module" && symbol.name !== oldName) {
    return renameConflictingRangeAction(state, diagnostic, oldName, base);
  }
  const newName = uniqueRenameCandidate(index, symbol, base, lookups);
  if (!newName) {
    return undefined;
  }
  const edit = rename(index, { textDocument: { uri: state.uri }, position: diagnostic.range.start, newName });
  if (!edit.changes || Object.keys(edit.changes).length === 0) {
    return undefined;
  }
  const action = CodeAction.create(`Rename '${oldName}' to '${newName}'`, edit, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function renameConflictingRangeAction(state: FileState, diagnostic: Diagnostic, oldName: string, base: string): CodeAction | undefined {
  const newName = uniqueRangeRenameCandidate(state, oldName, base);
  if (!newName) {
    return undefined;
  }
  const action = CodeAction.create(`Rename '${oldName}' to '${newName}'`, { changes: { [state.uri]: [TextEdit.replace(diagnostic.range, newName)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function suggestedDeclarationName(oldName: string): string {
  let candidate = oldName.replace(/^_+/, "").replace(/[^A-Za-z0-9_]/g, "");
  if (!candidate) {
    candidate = "renamed";
  }
  if (!/^[A-Za-z_]/.test(candidate)) {
    candidate = `renamed${candidate}`;
  }
  if (candidate === "main" || candidate === "space" || candidate.startsWith("__") || !validIdentifier(candidate)) {
    candidate = `${candidate.replace(/^_+/, "") || "renamed"}Value`;
  }
  return candidate;
}

function uniqueRangeRenameCandidate(state: FileState, oldName: string, base: string): string | undefined {
  let candidate = base;
  for (let suffix = 2; suffix < 100; suffix++) {
    if (candidate !== oldName && validIdentifier(candidate) && !topLevelNameTaken(state, candidate) && candidate !== "space" && !candidate.startsWith("__")) {
      return candidate;
    }
    candidate = `${base}${suffix}`;
  }
  return undefined;
}

function topLevelNameTaken(state: FileState, name: string): boolean {
  return state.analysis.symbols.some((symbol) => symbol.uri === state.uri && isTopLevelSymbol(symbol) && symbol.name === name);
}

function uniqueRenameCandidate(index: WorkspaceIndex, symbol: VelaSymbol, base: string, lookups: RequestLookups): string | undefined {
  let candidate = base;
  for (let suffix = 2; suffix < 100; suffix++) {
    if (candidate !== symbol.name && validIdentifier(candidate) && canRenameTo(index, symbol, candidate, lookups)) {
      return candidate;
    }
    candidate = `${base}${suffix}`;
  }
  return undefined;
}

function missingImportActions(index: WorkspaceIndex, state: FileState, name: string, diagnostic: Diagnostic): CodeAction[] {
  const candidates = [
    ...index.workspaceImportsForSymbol(name, state.uri),
    ...[index.stdlibImportForSymbol(name)].filter((item): item is ImportDeclNode => !!item),
  ];
  const seen = new Set<string>();
  const actions: CodeAction[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.package.join("::")}::{${candidate.modules.join(", ")}}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const action = addImportAction(state, name, candidate, diagnostic);
    if (action) {
      actions.push(action);
    }
  }
  return actions;
}

function addImportAction(state: FileState, name: string, imp: ImportDeclNode, diagnostic: Diagnostic): CodeAction | undefined {
  const edit = importEditIfMissing(state, imp, moduleForRange(state, diagnostic.range));
  if (!edit) {
    return undefined;
  }
  const action = CodeAction.create(`Import '${name}' from ${imp.package.join("::")}::{${imp.modules.join(", ")}}`, { changes: { [state.uri]: [edit] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function removePrintFormatAction(state: FileState, diagnostic: Diagnostic): CodeAction | undefined {
  const offset = lspPositionToOffset(state.text, diagnostic.range.start);
  const print = allNodes(state.parse.program)
    .filter((node): node is PrintStmtNode => node.kind === "PrintStmt")
    .find((node) => !!node.fmt && containsOffset(node.fmt.range, offset));
  if (!print?.fmt) {
    return undefined;
  }
  const comma = state.parse.allTokens
    .filter((token) => token.kind === TokenKind.Comma && token.range.start.offset >= print.value.range.end.offset && token.range.start.offset < print.fmt!.range.start.offset)
    .at(-1);
  const range = comma ? rangeBetween(state.text, state.uri, comma.range.start.offset, print.fmt.range.end.offset) : print.fmt.range;
  const action = CodeAction.create("Remove unsupported Print format argument", { changes: { [state.uri]: [TextEdit.replace(lspRange(range), "")] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function fixInitArgumentActions(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction[] {
  return [
    fixInitArgumentNameAction(state, diagnostic),
    reorderInitArgumentsAction(index, state, diagnostic, lookups),
  ].filter((action): action is CodeAction => !!action);
}

function fixInitArgumentNameAction(state: FileState, diagnostic: Diagnostic): CodeAction | undefined {
  const expected = /expected '([^']+)'/.exec(diagnosticMessage(diagnostic.message))?.[1];
  if (!expected) {
    return undefined;
  }
  const action = CodeAction.create(`Rename Init argument to '${expected}'`, { changes: { [state.uri]: [TextEdit.replace(diagnostic.range, expected)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function reorderInitArgumentsAction(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction | undefined {
  const offset = lspPositionToOffset(state.text, diagnostic.range.start);
  const init = innermostNodeAt<InitExprNode>(state.parse.program, offset, "InitExpr");
  if (!init || init.kwargs.length < 2) {
    return undefined;
  }
  const expectedNames = visibleOnAllocSymbolForInit(index, state, init, lookups)?.params?.map((param) => param.name) ?? [];
  if (expectedNames.length !== init.kwargs.length) {
    return undefined;
  }
  const actualNames = init.kwargs.map((arg) => arg.name);
  if (new Set(actualNames).size !== actualNames.length || new Set(expectedNames).size !== expectedNames.length) {
    return undefined;
  }
  if (!sameStringSet(actualNames, expectedNames) || sameStringArray(actualNames, expectedNames)) {
    return undefined;
  }
  const segments = new Map<string, string>();
  for (const arg of init.kwargs) {
    const segment = state.text.slice(arg.nameRange.start.offset, arg.value.range.end.offset);
    if (segment.includes("\n") || segment.includes("\r")) {
      return undefined;
    }
    segments.set(arg.name, segment);
  }
  if (expectedNames.some((name) => !segments.has(name))) {
    return undefined;
  }
  const replacement = expectedNames.map((name) => segments.get(name)).join(", ");
  const first = init.kwargs[0]!;
  const last = init.kwargs[init.kwargs.length - 1]!;
  const range = rangeBetween(state.text, state.uri, first.nameRange.start.offset, last.value.range.end.offset);
  const action = CodeAction.create(`Reorder Init<${init.className}> arguments to match OnAlloc`, { changes: { [state.uri]: [TextEdit.replace(lspRange(range), replacement)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function missingReturnActions(state: FileState, diagnostic: Diagnostic): CodeAction[] {
  const offset = lspPositionToOffset(state.text, diagnostic.range.start);
  const fn = functionAtOffset(state, offset);
  if (!fn || fn.isSkeleton || typeExprText(fn.returnType) === "U0") {
    return [];
  }
  const returnEdit = TextEdit.insert(functionBodyInsertPosition(state, fn), missingReturnText(state, fn));
  const addReturn = CodeAction.create("Add missing return statement", { changes: { [state.uri]: [returnEdit] } }, CodeActionKind.QuickFix);
  addReturn.diagnostics = [diagnostic];

  const changeReturn = CodeAction.create("Change return type to U0", { changes: { [state.uri]: [TextEdit.replace(lspRange(fn.returnType.range), "U0")] } }, CodeActionKind.QuickFix);
  changeReturn.diagnostics = [diagnostic];
  return [addReturn, changeReturn];
}

function castExpressionAction(state: FileState, diagnostic: Diagnostic): CodeAction | undefined {
  const code = String(diagnostic.code ?? "");
  if (code === "vela.sem.derefVoidPointer" || code === "vela.sem.indexVoidPointer") {
    return wrapWithCastAction(state, diagnostic, "Ptr<I16>", "Cast Ptr<U0> to Ptr<I16>");
  }
  const target = castTargetFromDiagnostic(diagnostic);
  if (!target) {
    return undefined;
  }
  return wrapWithCastAction(state, diagnostic, target, `Cast expression to ${target}`);
}

function integerConditionAction(state: FileState, diagnostic: Diagnostic): CodeAction | undefined {
  const message = diagnosticMessage(diagnostic.message);
  if (!/condition must be Bool/.test(message) || !/got [IU](8|16)\b/.test(message)) {
    return undefined;
  }
  const text = textForRange(state.text, diagnostic.range).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    return undefined;
  }
  const action = CodeAction.create("Compare integer condition with zero", { changes: { [state.uri]: [TextEdit.replace(diagnostic.range, `${text} != 0`)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function castTargetFromDiagnostic(diagnostic: Diagnostic): string | undefined {
  const message = diagnosticMessage(diagnostic.message).split(/\r?\n/)[0] ?? "";
  const code = String(diagnostic.code ?? "");
  let match: RegExpMatchArray | null = null;
  if (code === "vela.sem.incompatibleAssignment") {
    match = message.match(/^cannot assign (.+) to (.+)$/);
    return castTargetIfSupported(match?.[2], match?.[1]);
  }
  if (code === "vela.sem.incompatibleInitializer") {
    match = message.match(/^cannot initialise (.+) from (.+)$/);
    return castTargetIfSupported(match?.[1], match?.[2]);
  }
  if (code === "vela.sem.argumentType") {
    match = message.match(/^argument \d+ of .+ expects (.+), got (.+)$/);
    return castTargetIfSupported(match?.[1], match?.[2]);
  }
  if (code === "vela.sem.incompatibleReturn") {
    match = message.match(/^function '.+' returns (.+), got (.+)$/);
    return castTargetIfSupported(match?.[1], match?.[2]);
  }
  return undefined;
}

function castTargetIfSupported(target: string | undefined, source: string | undefined): string | undefined {
  const cleanTarget = target?.trim();
  const cleanSource = source?.trim();
  if (!cleanTarget || !cleanSource || cleanTarget === cleanSource) {
    return undefined;
  }
  if (cleanTarget === "Bool" || cleanSource === "Bool"
    || cleanSource.endsWith(" class value") || cleanTarget === "F16" || cleanSource === "F16") {
    return undefined;
  }
  return cleanTarget;
}

function wrapWithCastAction(state: FileState, diagnostic: Diagnostic, target: string, title: string): CodeAction | undefined {
  const expression = textForRange(state.text, diagnostic.range).trim();
  if (!expression || expression.startsWith("Cast<")) {
    return undefined;
  }
  const action = CodeAction.create(title, { changes: { [state.uri]: [TextEdit.replace(diagnostic.range, `Cast<${target}>(${expression})`)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function boxedPrimitiveMethodAction(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction | undefined {
  if (diagnostic.code !== "vela.sem.primitiveMethod") {
    return undefined;
  }
  const boxed = /boxed type '([^']+)'/.exec(diagnosticMessage(diagnostic.message))?.[1];
  if (!boxed) {
    return undefined;
  }
  const boxedClass = defaultLibraryClassSymbol(index, boxed);
  if (!boxedClass) {
    return undefined;
  }
  const offset = lspPositionToOffset(state.text, diagnostic.range.start);
  const methodCall = allNodes(state.parse.program)
    .filter((node): node is MethodCallExprNode => node.kind === "MethodCallExpr")
    .filter((node) => containsOffset(node.methodRange, offset))
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
  if (!methodCall || !methodSymbolsForClassSymbol(index, boxedClass, lookups).some((method) => method.name === methodCall.method)) {
    return undefined;
  }
  const onAlloc = directLifecycleSymbolForClassSymbol(index, boxedClass, "OnAlloc");
  const firstParam = onAlloc?.params?.[0]?.name;
  if (!firstParam) {
    return undefined;
  }
  const receiver = textForRange(state.text, lspRange(methodCall.obj.range)).trim();
  if (!receiver) {
    return undefined;
  }
  const edits = [TextEdit.replace(lspRange(methodCall.obj.range), `Init<${boxed}>(${firstParam}: ${receiver})`)];
  const importDecl = index.stdlibImportForSymbol(boxed);
  const importEdit = importDecl ? importEditIfMissing(state, importDecl, moduleForRange(state, diagnostic.range)) : undefined;
  if (importEdit) {
    edits.unshift(importEdit);
  }
  const action = CodeAction.create(`Box primitive receiver as ${boxed}`, { changes: { [state.uri]: edits } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function defaultLibraryClassSymbol(index: WorkspaceIndex, className: string): VelaSymbol | undefined {
  return index.allSymbols().find((symbol) => symbol.kind === "class" && symbol.defaultLibrary && symbol.name === className);
}

function functionAtOffset(state: FileState, offset: number): FunctionDeclNode | undefined {
  return allNodes(state.parse.program)
    .filter((node): node is FunctionDeclNode => node.kind === "FunctionDecl" && containsOffset(node.range, offset))
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
}

function functionBodyInsertPosition(state: FileState, fn: FunctionDeclNode): { line: number; character: number } {
  const line = Math.max(0, fn.range.end.line - 1);
  return { line, character: 0 };
}

function missingReturnText(state: FileState, fn: FunctionDeclNode): string {
  const insert = functionBodyInsertPosition(state, fn);
  const lines = state.text.split(/\r?\n/);
  const closingIndent = (lines[insert.line] ?? "").match(/^\s*/)?.[0] ?? "    ";
  const effectiveType = state.analysis.symbols.find((symbol) => symbol.decl === fn)?.type;
  return `${closingIndent}    ${defaultReturnStatement(fn.returnType, effectiveType)}\n`;
}

function implementSkeletonAction(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction | undefined {
  const match = /class '([^']+)' must implement skeleton method '([^']+)' from type '([^']+)'/.exec(diagnosticMessage(diagnostic.message));
  if (!match) {
    return undefined;
  }
  const className = match[1]!;
  const methodName = match[2]!;
  const typeName = match[3]!;
  const cls = state.parse.program.modules.flatMap((module) => module.body).find((node): node is ClassDeclNode => node.kind === "ClassDecl" && node.name === className);
  const typeSymbol = visibleTopLevelSymbolByName(index, state, cls ? moduleAtOffset(state, cls.nameRange.start.offset) : moduleForRange(state, diagnostic.range), typeName, new Set(["type"]), lookups);
  const skeleton = typeSymbol?.decl?.kind === "TypeDecl" ? typeSymbol.decl.methods.find((method) => method.name === methodName) : undefined;
  if (!cls || !skeleton) {
    return undefined;
  }
  const insert = classBodyInsertPosition(state, cls);
  const edit = TextEdit.insert(insert, skeletonStubText(state, cls, skeleton));
  const action = CodeAction.create(`Implement skeleton method '${methodName}'`, { changes: { [state.uri]: [edit] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function rangeBetween(text: string, uri: string, startOffset: number, endOffset: number): VelaRange {
  return {
    uri,
    start: offsetToVelaPosition(text, startOffset),
    end: offsetToVelaPosition(text, endOffset),
  };
}

function classBodyInsertPosition(state: FileState, cls: ClassDeclNode): { line: number; character: number } {
  const line = Math.max(0, cls.range.end.line - 1);
  return { line, character: 0 };
}

function skeletonStubText(state: FileState, cls: ClassDeclNode, skeleton: FunctionDeclNode): string {
  const insert = classBodyInsertPosition(state, cls);
  const lines = state.text.split(/\r?\n/);
  const closingIndent = (lines[insert.line] ?? "").match(/^\s*/)?.[0] ?? "    ";
  const memberIndent = `${closingIndent}    `;
  const bodyIndent = `${memberIndent}    `;
  const params = skeleton.params.map((param) => `${typeExprText(param.typeExpr)} ${param.name}`).join(", ");
  return [
    `${memberIndent}${typeExprText(skeleton.returnType)} ${skeleton.name}(${params}) {`,
    `${bodyIndent}${defaultReturnStatement(skeleton.returnType, state.analysis.symbols.find((symbol) => symbol.decl === skeleton)?.type)}`,
    `${memberIndent}}`,
    "",
  ].join("\n");
}

function methodSignatureFromDecl(method: FunctionDeclNode): string {
  const params = method.params.map((param) => `${typeExprText(param.typeExpr)} ${param.name}`).join(", ");
  return `${typeExprText(method.returnType)} ${method.name}(${params})`;
}

function methodSnippetFromDecl(method: FunctionDeclNode, effectiveType?: VelaType): string {
  return `${methodSignatureFromDecl(method)} {\n    ${defaultReturnStatement(method.returnType, effectiveType)}\n}`;
}

function methodSnippetFromSymbol(method: VelaSymbol): string {
  const returnType = sourceTypeToString(method.returnType ?? method.type, method.declaredType);
  const params = method.params?.map((param) => `${sourceTypeToString(param.type, param.declaredType)} ${param.name}`).join(", ") ?? "";
  return `${returnType} ${method.name}(${params}) {\n    ${defaultReturnStatementForTypeText(typeToString(method.returnType ?? method.type))}\n}`;
}

function methodStubTextFromSymbol(state: FileState, cls: ClassDeclNode, method: VelaSymbol): string {
  const insert = classBodyInsertPosition(state, cls);
  const lines = state.text.split(/\r?\n/);
  const closingIndent = (lines[insert.line] ?? "").match(/^\s*/)?.[0] ?? "    ";
  const memberIndent = `${closingIndent}    `;
  const bodyIndent = `${memberIndent}    `;
  const returnType = sourceTypeToString(method.returnType ?? method.type, method.declaredType);
  const params = method.params?.map((param) => `${sourceTypeToString(param.type, param.declaredType)} ${param.name}`).join(", ") ?? "";
  return [
    `${memberIndent}${returnType} ${method.name}(${params}) {`,
    `${bodyIndent}${defaultReturnStatementForTypeText(typeToString(method.returnType ?? method.type))}`,
    `${memberIndent}}`,
    "",
  ].join("\n");
}

function typeExprText(typeExpr: TypeExprNode): string {
  if (typeExpr.kind === "NamedType") {
    return typeExpr.name;
  }
  if (typeExpr.kind === "PtrType") {
    return `Ptr<${typeExprText(typeExpr.inner)}>`;
  }
  return "I16";
}

function defaultReturnStatement(typeExpr: TypeExprNode, effectiveType?: VelaType): string {
  return defaultReturnStatementForTypeText(effectiveType ? typeToString(effectiveType) : typeExprText(typeExpr));
}

function defaultReturnStatementForTypeText(typeName: string): string {
  if (typeName === "U0") {
    return "ret;";
  }
  if (typeName.startsWith("Ptr<")) {
    return "ret null;";
  }
  if (typeName === "F16") {
    return "ret 0.0;";
  }
  return "ret 0;";
}

function createFunctionAction(state: FileState, name: string, range: Range, diagnostic: Diagnostic): CodeAction {
  const insert = moduleForRange(state, range)?.range.end ?? state.parse.program.modules[0]?.range.end ?? state.parse.program.range.end;
  const params = missingFunctionParams(state, name, range);
  const action = CodeAction.create(`Create function '${name}'`, { changes: { [state.uri]: [TextEdit.insert({ line: Math.max(0, insert.line - 2), character: 0 }, `\n    I16 ${name}(${params}) {\n        ret 0;\n    }\n`)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function missingFunctionParams(state: FileState, name: string, range: Range): string {
  const offset = lspPositionToOffset(state.text, range.start);
  const call = innermostNodeAt<CallExprNode>(state.parse.program, offset, "CallExpr");
  if (!call || call.callee.kind !== "IdentifierExpr" || call.callee.name !== name) {
    return "";
  }
  return call.args.map((arg, index) => `${parameterTypeText(arg.inferredType)} arg${index + 1}`).join(", ");
}

function parameterTypeText(type: VelaType | undefined): string {
  if (!type || type.kind === "unknown" || type.kind === "void") {
    return "I16";
  }
  return typeToString(type);
}

function createAliasAction(state: FileState, name: string, diagnostic: Diagnostic): CodeAction {
  const action = CodeAction.create(`Create alias '${name}'`, { changes: { [state.uri]: [TextEdit.insert(topLevelInsertPosition(state, moduleForRange(state, diagnostic.range)), `    alias ${name} <- I16;\n\n`)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function createClassAction(state: FileState, name: string, diagnostic: Diagnostic): CodeAction {
  const action = CodeAction.create(`Create class '${name}'`, { changes: { [state.uri]: [TextEdit.insert(topLevelInsertPosition(state, moduleForRange(state, diagnostic.range)), `    class ${name} {\n    }\n\n`)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function createTypeAction(state: FileState, name: string, diagnostic: Diagnostic): CodeAction {
  const action = CodeAction.create(`Create type '${name}'`, { changes: { [state.uri]: [TextEdit.insert(topLevelInsertPosition(state, moduleForRange(state, diagnostic.range)), `    type ${name} {\n    }\n\n`)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function topLevelInsertPosition(state: FileState, module = state.parse.program.modules[0]): { line: number; character: number } {
  if (!module) {
    return { line: 0, character: 0 };
  }
  const lastImport = module.imports.at(-1);
  if (lastImport) {
    return { line: lastImport.range.end.line, character: 0 };
  }
  return { line: module.nameRange.end.line, character: 0 };
}

function importInsertPosition(state: FileState, module = state.parse.program.modules[0]): { line: number; character: number } {
  return topLevelInsertPosition(state, module);
}

function importEditIfMissing(state: FileState, imp: ImportDeclNode, module = state.parse.program.modules[0]): TextEdit | undefined {
  return hasCoveringImport(module, imp)
    ? undefined
    : mergeImportEdit(state, imp, module) ?? TextEdit.insert(importInsertPosition(state, module), `${formatImportStatement(imp)}\n`);
}

function hasCoveringImport(module: ModuleDeclNode | undefined, requested: ImportDeclNode): boolean {
  return !!module
    && module.imports.some((existing) => sameStringArray(existing.package, requested.package)
      && (existing.wildcard || existing.modules.includes("*") || requested.modules.every((moduleName) => existing.modules.includes(moduleName))));
}

function mergeImportEdit(state: FileState, requested: ImportDeclNode, module = state.parse.program.modules[0]): TextEdit | undefined {
  if (requested.wildcard || requested.modules.includes("*")) {
    return undefined;
  }
  const existing = module?.imports.find((candidate) => sameStringArray(candidate.package, requested.package) && !candidate.wildcard && !candidate.modules.includes("*"));
  if (!existing) {
    return undefined;
  }
  const missing = requested.modules.filter((moduleName) => !existing.modules.includes(moduleName));
  if (missing.length === 0) {
    return undefined;
  }
  const lastModule = existing.moduleRanges.at(-1);
  if (lastModule) {
    return TextEdit.insert(lspRange(lastModule).end, `, ${missing.join(", ")}`);
  }
  return TextEdit.replace(lspRange(existing.range), formatImportStatement({ ...existing, modules: [...existing.modules, ...missing], wildcard: false }));
}

function moduleForRange(state: FileState, range: Range): ModuleDeclNode | undefined {
  return moduleAtOffset(state, lspPositionToOffset(state.text, range.start));
}

function moduleAtOffset(state: FileState, offset: number): ModuleDeclNode | undefined {
  return state.parse.program.modules.find((module) => containsOffset(module.range, offset)) ?? state.parse.program.modules[0];
}

function formatImportStatement(imp: ImportDeclNode, indent = "    "): string {
  return `${indent}import ${imp.package.join("::")}::{${imp.modules.join(", ")}};`;
}

function extractQuotedName(message: string): string | undefined {
  return /'([^']+)'/.exec(message)?.[1];
}

function validIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    && !KEYWORD_NAMES.includes(name as (typeof KEYWORD_NAMES)[number])
    && !BUILTIN_NAMES.includes(name as (typeof BUILTIN_NAMES)[number])
    && !PRIMITIVE_NAMES.includes(name as (typeof PRIMITIVE_NAMES)[number])
    && !RESERVED_LITERAL_NAMES.includes(name as (typeof RESERVED_LITERAL_NAMES)[number]);
}

function validModuleName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    && !KEYWORD_NAMES.includes(name as (typeof KEYWORD_NAMES)[number])
    && !BUILTIN_NAMES.includes(name as (typeof BUILTIN_NAMES)[number])
    && !PRIMITIVE_NAMES.includes(name as (typeof PRIMITIVE_NAMES)[number]);
}

function canRenameTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string, lookups: RequestLookups): boolean {
  if (symbol.name === newName) {
    return true;
  }
  return renameSymbolsForSymbol(index, symbol, lookups).every((target) => canRenameSingleSymbolTo(index, target, newName, lookups));
}

function canRenameSingleSymbolTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string, lookups: RequestLookups): boolean {
  if (!canRenameFlatAssemblyTo(index, symbol, newName)) {
    return false;
  }
  if (isTopLevelSymbol(symbol)) {
    return canRenameTopLevelTo(index, symbol, newName);
  }
  if (symbol.kind === "field" || symbol.kind === "method") {
    return canRenameMemberTo(index, symbol, newName, lookups);
  }
  if (symbol.kind === "local" || symbol.kind === "param") {
    return canRenameLocalTo(index, symbol, newName);
  }
  return true;
}

function renameSymbolsForSymbol(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): VelaSymbol[] {
  if (symbol.kind !== "method" || !symbol.className) {
    return [symbol];
  }
  const ownerType = typeSymbolForMethodOwner(index, symbol);
  if (ownerType) {
    return skeletonMethodRenameSymbols(index, ownerType, symbol.name, lookups);
  }
  const ownerClass = classSymbolForMemberSymbol(index, symbol);
  const parent = ownerClass ? parentSymbolFor(index, ownerClass, lookups) : undefined;
  if (parent?.kind === "type" && parent.decl?.kind === "TypeDecl" && parent.decl.methods.some((method) => method.name === symbol.name)) {
    return skeletonMethodRenameSymbols(index, parent, symbol.name, lookups);
  }
  return ownerClass ? overrideFamilySymbols(index, ownerClass, symbol.name, lookups) : [symbol];
}

/**
 * The compiler matches overrides by name along the class chain (inheritance.py), so renaming one
 * member must rename the topmost declaring ancestor and every same-named method below it.
 */
function overrideFamilySymbols(index: WorkspaceIndex, ownerClass: VelaSymbol, methodName: string, lookups: RequestLookups): VelaSymbol[] {
  const declaredBy = (cls: VelaSymbol) => index.allSymbols().find((candidate) =>
    candidate.kind === "method"
    && candidate.className === cls.name
    && candidate.uri === cls.uri
    && candidate.moduleName === cls.moduleName
    && candidate.name === methodName);
  const root = classHierarchySymbolsForSymbol(index, ownerClass, lookups).filter((cls) => declaredBy(cls)).at(-1) ?? ownerClass;
  return uniqueSymbols([root, ...descendantClassSymbols(index, root, lookups)].flatMap((cls) => {
    const method = declaredBy(cls);
    return method ? [method] : [];
  }));
}

/** Every symbol a rename would edit must live in a writable workspace file, as for stdlib symbols. */
function renameFamilyEditable(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): boolean {
  const family = renameSymbolsForSymbol(index, symbol, lookups);
  return family.length === 1 || family.every((member) => !member.defaultLibrary && !member.generated && index.isEditableUri(member.uri));
}

function skeletonMethodRenameSymbols(index: WorkspaceIndex, typeSymbol: VelaSymbol, methodName: string, lookups: RequestLookups): VelaSymbol[] {
  return uniqueSymbols([
    ...index.allSymbols().filter((symbol) => symbol.kind === "method" && symbol.className === typeSymbol.name && symbol.uri === typeSymbol.uri && symbol.name === methodName),
    ...index.allSymbols()
      .filter((symbol) => symbol.kind === "class" && parentIsSymbol(index, symbol, typeSymbol, lookups))
      .flatMap((cls) => methodSymbolsForClassSymbol(index, cls, lookups).filter((symbol) => symbol.name === methodName)),
  ]);
}

function uniqueSymbols(symbols: VelaSymbol[]): VelaSymbol[] {
  const seen = new Set<string>();
  return symbols.filter((symbol) => {
    if (seen.has(symbol.id)) {
      return false;
    }
    seen.add(symbol.id);
    return true;
  });
}

function typeSymbolForMethodOwner(index: WorkspaceIndex, symbol: VelaSymbol): VelaSymbol | undefined {
  return index.allSymbols().find((candidate) =>
    candidate.kind === "type"
    && candidate.name === symbol.className
    && candidate.uri === symbol.uri
    && candidate.moduleName === symbol.moduleName);
}

function classSymbolForMemberSymbol(index: WorkspaceIndex, symbol: VelaSymbol): VelaSymbol | undefined {
  return index.allSymbols().find((candidate) =>
    candidate.kind === "class"
    && candidate.name === symbol.className
    && candidate.uri === symbol.uri
    && candidate.moduleName === symbol.moduleName);
}

function canRenameFlatAssemblyTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string): boolean {
  const proposed = proposedFlatAssemblyLabels(index, symbol, newName);
  if (proposed.size === 0) {
    return true;
  }
  const ignored = ignoredFlatAssemblySymbolIds(index, symbol);
  for (const candidate of flatAssemblyCollisionSymbols(index, symbol)) {
    if (ignored.has(candidate.id)) {
      continue;
    }
    for (const label of flatAssemblyLabelsForSymbol(index, candidate)) {
      if (proposed.has(label)) {
        return false;
      }
    }
  }
  return true;
}

function flatAssemblyCollisionSymbols(index: WorkspaceIndex, symbol: VelaSymbol): VelaSymbol[] {
  const state = index.get(symbol.uri);
  return state?.analysis.symbols ?? index.allSymbols().filter((candidate) => candidate.uri === symbol.uri && candidate.moduleName === symbol.moduleName);
}

function proposedFlatAssemblyLabels(index: WorkspaceIndex, symbol: VelaSymbol, newName: string): Set<string> {
  if (symbol.kind === "function" || symbol.kind === "global") {
    return new Set([newName]);
  }
  if (isTypeMethodSymbol(index, symbol)) {
    return new Set();
  }
  if (symbol.kind === "method" && symbol.className) {
    return new Set([`${symbol.className}_${newName}`]);
  }
  if (symbol.kind !== "class") {
    return new Set();
  }
  const labels = new Set([`__vtable_${newName}`, `${newName}_OnFree`]);
  for (const method of index.allSymbols().filter((candidate) =>
    candidate.kind === "method"
    && candidate.uri === symbol.uri
    && candidate.moduleName === symbol.moduleName
    && candidate.className === symbol.name)) {
    labels.add(`${newName}_${method.name}`);
  }
  return labels;
}

function flatAssemblyLabelsForSymbol(index: WorkspaceIndex, symbol: VelaSymbol): string[] {
  if (symbol.kind === "function" || symbol.kind === "global") {
    return [symbol.name];
  }
  if (isTypeMethodSymbol(index, symbol)) {
    return [];
  }
  if (symbol.kind === "method" && symbol.className) {
    return [`${symbol.className}_${symbol.name}`];
  }
  if (symbol.kind === "class") {
    return [`__vtable_${symbol.name}`, `${symbol.name}_OnFree`];
  }
  return [];
}

function isTypeMethodSymbol(index: WorkspaceIndex, symbol: VelaSymbol): boolean {
  return symbol.kind === "method" && !!typeSymbolForMethodOwner(index, symbol);
}

function ignoredFlatAssemblySymbolIds(index: WorkspaceIndex, symbol: VelaSymbol): Set<string> {
  const ids = new Set([symbol.id]);
  if (symbol.kind === "class") {
    for (const candidate of index.allSymbols()) {
      if (candidate.uri === symbol.uri && candidate.moduleName === symbol.moduleName && candidate.className === symbol.name) {
        ids.add(candidate.id);
      }
    }
  }
  return ids;
}

function isTopLevelSymbol(symbol: VelaSymbol): boolean {
  return ["alias", "class", "type", "function", "global"].includes(symbol.kind);
}

function canRenameTopLevelTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string): boolean {
  if (newName.startsWith("__") || newName === "space") {
    return false;
  }
  if (newName === "main" && symbol.kind !== "function") {
    return false;
  }
  const includedCollision = index.get(symbol.uri)?.analysis.symbols.some((candidate) =>
    candidate.id !== symbol.id
    && isTopLevelSymbol(candidate)
    && candidate.name === newName
  );
  if (includedCollision) {
    return false;
  }
  return !index.allSymbols().some((candidate) =>
    candidate.id !== symbol.id
    && isTopLevelSymbol(candidate)
    && candidate.uri === symbol.uri
    && candidate.moduleName === symbol.moduleName
    && candidate.name === newName
  );
}

function canRenameMemberTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string, lookups: RequestLookups): boolean {
  const directCollision = index.allSymbols().some((candidate) =>
    candidate.id !== symbol.id
    && candidate.kind === symbol.kind
    && candidate.uri === symbol.uri
    && candidate.moduleName === symbol.moduleName
    && candidate.className === symbol.className
    && candidate.name === newName
  );
  if (directCollision) {
    return false;
  }
  if (symbol.kind === "field") {
    return canRenameFieldTo(index, symbol, newName, lookups);
  }
  return true;
}

function canRenameFieldTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string, lookups: RequestLookups): boolean {
  if (!symbol.className) {
    return true;
  }
  const ownerClass = classSymbolForMemberSymbol(index, symbol);
  if (!ownerClass) {
    return true;
  }
  const relatedClasses = [
    ...classHierarchySymbolsForSymbol(index, ownerClass, lookups).filter((candidate) => candidate.id !== ownerClass.id),
    ...descendantClassSymbols(index, ownerClass, lookups),
  ];
  return !relatedClasses.some((cls) => index.allSymbols().some((candidate) =>
    candidate.kind === "field"
    && candidate.className === cls.name
    && candidate.uri === cls.uri
    && candidate.moduleName === cls.moduleName
    && candidate.name === newName
  )) && canRenameGeneratedAccessorsTo(index, symbol, newName);
}

function taggedFieldRenameEdit(index: WorkspaceIndex, symbol: VelaSymbol, newName: string): WorkspaceEdit | undefined {
  const accessors = generatedAccessorRenames(index, symbol, newName);
  if (accessors.length === 0) {
    return undefined;
  }
  const changes: Record<string, TextEdit[]> = {};
  const seen = new Set<string>();
  const addEdit = (uri: string, range: VelaRange, replacement: string) => {
    const key = `${uri}:${range.start.offset}:${range.end.offset}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    changes[uri] ??= [];
    changes[uri]!.push(TextEdit.replace(lspRange(range), replacement));
  };
  for (const ref of index.referencesFor(symbol.id, true)) {
    addEdit(ref.uri, ref.range, newName);
  }
  for (const accessor of accessors) {
    for (const ref of index.referencesFor(accessor.symbol.id, false)) {
      addEdit(ref.uri, ref.range, accessor.newName);
    }
  }
  return Object.keys(changes).length > 0 ? { changes } : undefined;
}

function generatedAccessorRenameEdit(index: WorkspaceIndex, symbol: VelaSymbol, newAccessorName: string, lookups: RequestLookups): WorkspaceEdit | undefined {
  const field = fieldSymbolForGeneratedAccessor(index, symbol);
  const prefix = generatedAccessorPrefix(symbol.name);
  const newFieldName = prefix ? fieldNameFromAccessorName(prefix, newAccessorName) : undefined;
  if (!field || !newFieldName || !validIdentifier(newFieldName) || !canRenameTo(index, field, newFieldName, lookups)) {
    return undefined;
  }
  return taggedFieldRenameEdit(index, field, newFieldName);
}

function isGeneratedAccessorMethod(index: WorkspaceIndex, symbol: VelaSymbol): boolean {
  return !!fieldSymbolForGeneratedAccessor(index, symbol);
}

function canRenameGeneratedAccessorsTo(index: WorkspaceIndex, symbol: VelaSymbol, newFieldName: string): boolean {
  const accessors = generatedAccessorRenames(index, symbol, newFieldName);
  if (accessors.length === 0 || !symbol.className) {
    return true;
  }
  const oldAccessorIds = new Set(accessors.map((accessor) => accessor.symbol.id));
  for (const accessor of accessors) {
    const memberCollision = index.allSymbols().some((candidate) =>
      candidate.kind === "method"
      && candidate.uri === symbol.uri
      && candidate.moduleName === symbol.moduleName
      && candidate.className === symbol.className
      && candidate.name === accessor.newName
      && !oldAccessorIds.has(candidate.id)
    );
    if (memberCollision) {
      return false;
    }
    const proposedLabel = `${symbol.className}_${accessor.newName}`;
    for (const candidate of flatAssemblyCollisionSymbols(index, symbol)) {
      if (oldAccessorIds.has(candidate.id)) {
        continue;
      }
      if (flatAssemblyLabelsForSymbol(index, candidate).includes(proposedLabel)) {
        return false;
      }
    }
  }
  return true;
}

function generatedAccessorRenames(index: WorkspaceIndex, symbol: VelaSymbol, newFieldName: string): { symbol: VelaSymbol; newName: string }[] {
  if (symbol.kind !== "field" || symbol.decl?.kind !== "VarDecl" || !symbol.className) {
    return [];
  }
  const accessors: { oldName: string; newName: string }[] = [];
  if (symbol.decl.tags.includes("get")) {
    accessors.push({ oldName: fieldAccessorName("Get", symbol.name), newName: fieldAccessorName("Get", newFieldName) });
  }
  if (symbol.decl.tags.includes("set")) {
    accessors.push({ oldName: fieldAccessorName("Set", symbol.name), newName: fieldAccessorName("Set", newFieldName) });
  }
  return accessors.flatMap((accessor) => {
    const method = index.allSymbols().find((candidate) =>
      candidate.kind === "method"
      && candidate.uri === symbol.uri
      && candidate.moduleName === symbol.moduleName
      && candidate.className === symbol.className
      && candidate.name === accessor.oldName
      && candidate.generated
      && candidate.selectionRange.start.offset === symbol.selectionRange.start.offset
      && candidate.selectionRange.end.offset === symbol.selectionRange.end.offset
    );
    return method ? [{ symbol: method, newName: accessor.newName }] : [];
  });
}

function fieldSymbolForGeneratedAccessor(index: WorkspaceIndex, symbol: VelaSymbol): VelaSymbol | undefined {
  if (symbol.kind !== "method" || !symbol.generated || !symbol.className || !generatedAccessorPrefix(symbol.name)) {
    return undefined;
  }
  return index.allSymbols().find((candidate) =>
    candidate.kind === "field"
    && candidate.uri === symbol.uri
    && candidate.moduleName === symbol.moduleName
    && candidate.className === symbol.className
    && candidate.selectionRange.start.offset === symbol.selectionRange.start.offset
    && candidate.selectionRange.end.offset === symbol.selectionRange.end.offset
  );
}

function generatedAccessorPrefix(name: string): "Get" | "Set" | undefined {
  if (name.startsWith("Get") && name.length > "Get".length) {
    return "Get";
  }
  if (name.startsWith("Set") && name.length > "Set".length) {
    return "Set";
  }
  return undefined;
}

function fieldNameFromAccessorName(prefix: "Get" | "Set", accessorName: string): string | undefined {
  if (!accessorName.startsWith(prefix) || accessorName.length <= prefix.length) {
    return undefined;
  }
  const suffix = accessorName.slice(prefix.length);
  const fieldName = `${suffix.charAt(0).toLowerCase()}${suffix.slice(1)}`;
  return fieldAccessorName(prefix, fieldName) === accessorName ? fieldName : undefined;
}

function fieldAccessorName(prefix: "Get" | "Set", fieldName: string): string {
  return `${prefix}${fieldName.charAt(0).toUpperCase()}${fieldName.slice(1)}`;
}

function descendantClassSymbols(index: WorkspaceIndex, classSymbol: VelaSymbol, lookups: RequestLookups): VelaSymbol[] {
  const result: VelaSymbol[] = [];
  const queue = index.allSymbols().filter((symbol) => symbol.kind === "class" && parentIsSymbol(index, symbol, classSymbol, lookups));
  const seen = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.id)) {
      continue;
    }
    seen.add(current.id);
    result.push(current);
    queue.push(...index.allSymbols().filter((symbol) => symbol.kind === "class" && parentIsSymbol(index, symbol, current, lookups)));
  }
  return result;
}

function canRenameLocalTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string): boolean {
  const state = index.get(symbol.uri);
  if (!state) {
    return true;
  }
  const symbolScope = bindingScopeRange(state, symbol);
  if (!symbolScope) {
    return true;
  }
  for (const candidate of state.analysis.symbols) {
    if (candidate.id === symbol.id || (candidate.kind !== "local" && candidate.kind !== "param") || candidate.name !== newName) {
      continue;
    }
    const candidateScope = bindingScopeRange(state, candidate);
    if (!candidateScope || !rangesOverlap(symbolScope, candidateScope)) {
      continue;
    }
    if (sameVelaRange(symbolScope, candidateScope)) {
      return false;
    }
    const symbolContainsCandidate = containsVelaRange(symbolScope, candidateScope);
    const candidateContainsSymbol = containsVelaRange(candidateScope, symbolScope);
    if (!symbolContainsCandidate && !candidateContainsSymbol) {
      return false;
    }
    const inner = symbolContainsCandidate ? candidate : symbol;
    const innerScope = symbolContainsCandidate ? candidateScope : symbolScope;
    const outer = symbolContainsCandidate ? symbol : candidate;
    const innerDeclarationOffset = inner.selectionRange.start.offset;
    if (index.referencesFor(outer.id, false).some((ref) =>
      ref.uri === state.uri
      && ref.range.start.offset >= innerDeclarationOffset
      && containsOffset(innerScope, ref.range.start.offset))) {
      return false;
    }
  }
  return true;
}

function bindingScopeRange(state: FileState, symbol: VelaSymbol): VelaRange | undefined {
  if (symbol.kind === "param") {
    return functionAtOffset(state, symbol.selectionRange.start.offset)?.range;
  }
  return symbol.kind === "local" ? localScopeRange(state, symbol) : undefined;
}

function sameVelaRange(left: VelaRange, right: VelaRange): boolean {
  return left.start.offset === right.start.offset && left.end.offset === right.end.offset;
}

function containsVelaRange(outer: VelaRange, inner: VelaRange): boolean {
  return outer.start.offset <= inner.start.offset && inner.end.offset <= outer.end.offset;
}

function rangesOverlap(left: VelaRange, right: VelaRange): boolean {
  return left.start.offset < right.end.offset && right.start.offset < left.end.offset;
}

function textForRange(text: string, range: Range): string {
  const start = lspPositionToOffset(text, range.start);
  const end = lspPositionToOffset(text, range.end);
  return text.slice(start, end);
}

function fullDocumentRange(text: string): Range {
  const lines = text.split(/\r\n|\r|\n/u);
  const lastLine = Math.max(0, lines.length - 1);
  return Range.create(0, 0, lastLine, lines[lastLine]?.length ?? 0);
}

function rangeFormattingEdit(
  original: string,
  tokens: Token[],
  requested: Range,
  preservedRanges: VelaRange[],
  prefixOperators: Set<number>,
  indentUnit: string,
): TextEdit | undefined {
  const offsets = lineStartOffsets(original);
  const startLine = Math.max(0, Math.min(requested.start.line, offsets.length - 1));
  const requestedEndExclusive = requested.end.line + (requested.end.character > 0 ? 1 : 0);
  const endLineExclusive = Math.max(startLine + 1, Math.min(requestedEndExclusive, offsets.length));
  const startOffset = offsets[startLine] ?? 0;
  const endOffset = offsets[endLineExclusive] ?? original.length;
  if (preservedRanges.some((range) => range.start.offset < endOffset && range.end.offset > startOffset)) {
    return undefined;
  }
  const selectedTokens = tokens.filter((token) => token.kind !== TokenKind.Eof
    && token.range.start.offset >= startOffset
    && token.range.start.offset < endOffset);
  if (selectedTokens.length === 0
    || selectedTokens.some((token) => token.range.end.offset > endOffset)
    || tokens.some((token) => token.kind !== TokenKind.Eof && token.range.start.offset < startOffset && token.range.end.offset > startOffset)) {
    return undefined;
  }
  const context = formattingContextBefore(tokens, startOffset);
  if (context.parenDepth !== 0 || context.bracketDepth !== 0) {
    return undefined;
  }
  const originalText = original.slice(startOffset, endOffset);
  const hasTrailingEol = /(?:\r\n|\r|\n)$/u.test(originalText);
  const eol = sourceEol(originalText || original);
  const firstTokenLine = selectedTokens[0]!.range.start.line - 1;
  const hasLeadingBlankLine = firstTokenLine > startLine;
  let newText = normalizeEol(formatTokens(original, selectedTokens, [], prefixOperators, context.braceDepth, indentUnit), eol);
  if (hasLeadingBlankLine) {
    newText = `${eol}${newText}`;
  }
  if (!hasTrailingEol) {
    newText = newText.replace(/(?:\r\n|\r|\n)$/u, "");
  }
  if (newText === originalText) {
    return undefined;
  }
  const end = endLineExclusive < offsets.length
    ? { line: endLineExclusive, character: 0 }
    : fullDocumentRange(original).end;
  return TextEdit.replace(Range.create(startLine, 0, end.line, end.character), newText);
}

function formattingIndentUnit(options: FormattingOptions | undefined): string {
  if (options?.insertSpaces === false) {
    return "\t";
  }
  const tabSize = Number.isFinite(options?.tabSize) ? Math.max(1, Math.min(16, Math.trunc(options!.tabSize))) : 4;
  return " ".repeat(tabSize);
}

function sourceEol(text: string): "\r\n" | "\r" | "\n" {
  const match = /\r\n|\r|\n/u.exec(text);
  return match?.[0] === "\r\n" ? "\r\n" : match?.[0] === "\r" ? "\r" : "\n";
}

function normalizeEol(text: string, eol: "\r\n" | "\r" | "\n"): string {
  return text.replace(/\r\n|\r|\n/gu, eol);
}

function lineStartOffsets(text: string): number[] {
  const offsets = [0];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\r" && text[index + 1] === "\n") {
      offsets.push(index + 2);
      index += 1;
    } else if (text[index] === "\r" || text[index] === "\n") {
      offsets.push(index + 1);
    }
  }
  return offsets;
}

function formattingContextBefore(tokens: Token[], offset: number): { braceDepth: number; parenDepth: number; bracketDepth: number } {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (const token of tokens) {
    if (token.kind === TokenKind.Eof || token.range.start.offset >= offset) {
      break;
    }
    if (token.kind === TokenKind.LBrace) braceDepth += 1;
    if (token.kind === TokenKind.RBrace) braceDepth = Math.max(0, braceDepth - 1);
    if (token.kind === TokenKind.LParen) parenDepth += 1;
    if (token.kind === TokenKind.RParen) parenDepth = Math.max(0, parenDepth - 1);
    if (token.kind === TokenKind.LBracket) bracketDepth += 1;
    if (token.kind === TokenKind.RBracket) bracketDepth = Math.max(0, bracketDepth - 1);
  }
  return { braceDepth, parenDepth, bracketDepth };
}

function tokenBefore(tokens: Token[], offset: number): Token | undefined {
  return [...tokens].reverse().find((token) => token.range.end.offset <= offset && token.kind !== TokenKind.Eof && token.kind !== TokenKind.Comment);
}

function navigationTokenAtOffset(tokens: Token[], offset: number): Token | undefined {
  const rightEdge = tokens
    .filter((token) => token.kind !== TokenKind.Eof
      && token.range.end.offset === offset
      && isNavigationBoundaryToken(token))
    .sort((left, right) => right.range.start.offset - left.range.start.offset)[0];
  if (rightEdge) {
    return rightEdge;
  }
  return tokens
    .filter((token) => token.kind !== TokenKind.Eof && containsOffsetAtCaret(token.range, offset))
    .sort((left, right) =>
      Number(left.range.start.offset !== offset) - Number(right.range.start.offset !== offset)
      || right.range.start.offset - left.range.start.offset
      || (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
}

function navigationProbeOffset(state: FileState, offset: number): number {
  const token = navigationTokenAtOffset(state.parse.allTokens, offset);
  return token && token.range.end.offset === offset && isNavigationBoundaryToken(token)
    ? Math.max(token.range.start.offset, offset - 1)
    : offset;
}

function isNavigationBoundaryToken(token: Token): boolean {
  return /^[_\p{L}][_\p{L}\p{N}]*$/u.test(token.lexeme);
}

function insideTag(tokens: Token[], offset: number): boolean {
  const before = tokens.filter((token) => token.range.start.offset < offset);
  const open = lastWhere(before, (token) => token.kind === TokenKind.TagOpen);
  const close = lastWhere(before, (token) => token.kind === TokenKind.TagClose);
  return !!open && (!close || close.range.start.offset < open.range.start.offset);
}

function lastWhere<T>(items: T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (predicate(item)) {
      return item;
    }
  }
  return undefined;
}

function findImportAt(parse: ParseResult, offset: number): ImportDeclNode | undefined {
  for (const module of parse.program.modules) {
    const imp = module.imports.find((item) => containsOffset(item.range, offset));
    if (imp) {
      return imp;
    }
  }
  return undefined;
}

function importTargetsAtOffset(index: WorkspaceIndex, state: FileState, offset: number): { range: VelaRange; targets: FileState[] } | undefined {
  const probeOffset = navigationProbeOffset(state, offset);
  for (const module of state.parse.program.modules) {
    for (const imp of module.imports) {
      for (let i = 0; i < imp.modules.length; i++) {
        const range = imp.moduleRanges[i];
        if (!range || !containsOffset(range, probeOffset)) {
          continue;
        }
        const moduleName = imp.modules[i];
        if (!moduleName) {
          continue;
        }
        const targets = moduleName === "*" ? index.filesForImport(imp) : [index.moduleForImport(imp, moduleName)].filter((target): target is FileState => !!target);
        return { range, targets };
      }
    }
  }
  return undefined;
}

function importTargetMarkdown(targets: FileState[]): string {
  if (targets.length === 1) {
    return `Import target:\n\n\`${targets[0]!.path}\``;
  }
  return `Import targets:\n\n${targets.map((target) => `- \`${target.path}\``).join("\n")}`;
}

function builtinDefinitionLocation(name: string): Location | undefined {
  const lines = builtinVirtualText().split("\n");
  const line = lines.findIndex((item) => item.includes(name));
  if (line < 0) {
    return undefined;
  }
  const character = lines[line]!.indexOf(name);
  return Location.create(BUILTIN_VIRTUAL_URI, Range.create(line, character, line, character + name.length));
}

function documentLinkTooltip(target: FileState, fallbackModuleName: string): string {
  return `Open ${target.parse.program.modules[0]?.name ?? fallbackModuleName}.vl`;
}

type CallableNode =
  | CallExprNode
  | MethodCallExprNode
  | InitExprNode
  | MallocExprNode
  | SizeOfExprNode
  | CastExprNode
  | FreeStmtNode
  | PrintStmtNode;

function nearestCall(program: BaseNode, tokens: Token[], offset: number): { node: CallableNode; openParenOffset: number } | undefined {
  return callableNodes(program)
    .filter((call) => containsOffset(call.range, offset))
    .map((node) => ({ node, openParenOffset: openParenOffset(tokens, node) }))
    .filter((call) => call.openParenOffset <= offset)
    .sort((a, b) => (a.node.range.end.offset - a.node.range.start.offset) - (b.node.range.end.offset - b.node.range.start.offset))[0];
}

function nearestSignatureDeclaration(program: BaseNode, tokens: Token[], offset: number): { node: FunctionDeclNode; openParenOffset: number } | undefined {
  return allNodes(program)
    .filter((node): node is FunctionDeclNode => node.kind === "FunctionDecl")
    .map((node) => {
      const open = declarationOpenParenOffset(tokens, node);
      return open === undefined ? undefined : { node, openParenOffset: open };
    })
    .filter((decl): decl is { node: FunctionDeclNode; openParenOffset: number } => !!decl)
    .filter((decl) => {
      const openToken = firstTokenOfKind(tokens, TokenKind.LParen, decl.openParenOffset, decl.openParenOffset);
      if (!openToken || decl.openParenOffset > offset) {
        return false;
      }
      const closeOffset = matchingCloseParenOffset(tokens, decl.openParenOffset) ?? decl.node.range.end.offset;
      return offset <= closeOffset;
    })
    .sort((a, b) => (a.node.range.end.offset - a.node.range.start.offset) - (b.node.range.end.offset - b.node.range.start.offset))[0];
}

function declarationOpenParenOffset(tokens: Token[], node: FunctionDeclNode): number | undefined {
  const headerEnd = node.body[0]?.range.start.offset ?? node.range.end.offset;
  return firstTokenOfKind(tokens, TokenKind.LParen, node.nameRange.end.offset, headerEnd)?.range.start.offset;
}

function openParenOffset(tokens: Token[], node: BaseNode): number {
  return firstTokenOfKind(tokens, TokenKind.LParen, node.range.start.offset, node.range.end.offset)?.range.start.offset ?? node.range.start.offset;
}

/** First token of `kind` whose start offset lies in [minStart, maxStart]. */
function firstTokenOfKind(tokens: Token[], kind: TokenKind, minStart: number, maxStart: number): Token | undefined {
  for (let index = tokenIndexAtOrAfter(tokens, minStart); index < tokens.length && tokens[index]!.range.start.offset <= maxStart; index++) {
    if (tokens[index]!.kind === kind) {
      return tokens[index];
    }
  }
  return undefined;
}

function matchingCloseParenOffset(tokens: Token[], openOffset: number): number | undefined {
  let depth = 0;
  for (let index = tokenIndexAtOrAfter(tokens, openOffset); index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.kind === TokenKind.LParen) {
      depth += 1;
    } else if (token.kind === TokenKind.RParen) {
      depth -= 1;
      if (depth === 0) {
        return token.range.start.offset;
      }
    }
  }
  return undefined;
}

function signatureForCall(index: WorkspaceIndex, state: FileState, call: CallableNode, lookups: RequestLookups) {
  let symbol: VelaSymbol | undefined;
  if (call.kind === "CallExpr") {
    const callee = call.callee;
    if (callee.kind === "IdentifierExpr") {
      symbol = visibleTopLevelSymbolByName(index, state, moduleAtOffset(state, call.range.start.offset), callee.name, new Set(["function"]), lookups);
    }
  } else if (call.kind === "MethodCallExpr") {
    symbol = methodSymbolForCall(index, state, call, lookups);
  } else if (call.kind === "InitExpr") {
    const cls = visibleClassSymbolForInit(index, state, call, lookups);
    if (!cls) {
      return undefined;
    }
    const onAlloc = visibleOnAllocSymbolForInit(index, state, call, lookups);
    const params = (onAlloc?.params ?? []).map((param) => ({
      ...param,
      detail: `${param.name}: ${sourceTypeToString(param.type, param.declaredType)}`,
    }));
    return signatureFromParts(
      `Ptr<${cls.name}> Init<${cls.name}>(${params.map((param) => param.detail).join(", ")})`,
      params,
      onAlloc?.documentation,
    );
  } else if (call.kind === "MallocExpr") {
    return builtinSignature("Ptr<U0> Malloc(integer-size)", [{ name: "size", detail: "integer-size" }], builtinMarkdown("Malloc"));
  } else if (call.kind === "SizeOfExpr") {
    return builtinSignature("U16 SizeOf(Type)", [{ name: "type", detail: "Type" }], builtinMarkdown("SizeOf"));
  } else if (call.kind === "CastExpr") {
    return builtinSignature("T Cast<T>(expr)", [{ name: "expr", detail: "expr" }], builtinMarkdown("Cast"));
  } else if (call.kind === "FreeStmt") {
    return builtinSignature("U0 Free(Ptr<T> value)", [{ name: "value", detail: "Ptr<T> value" }], builtinMarkdown("Free"));
  } else if (call.kind === "PrintStmt") {
    return builtinSignature("U0 Print(value)", [{ name: "value", detail: "value" }], builtinMarkdown("Print"));
  }
  if (!symbol) {
    return undefined;
  }
  const params = (symbol.params ?? []).map((param) => ({
    ...param,
    detail: `${sourceTypeToString(param.type, param.declaredType)} ${param.name}`,
  }));
  const owner = symbol.kind === "method" && symbol.className ? `${symbol.className}.` : "";
  return signatureFromParts(
    `${sourceTypeToString(symbol.returnType ?? symbol.type, symbol.declaredType)} ${owner}${symbol.name}(${params.map((param) => param.detail).join(", ")})`,
    params,
    symbol.documentation,
  );
}

function signatureForDeclaration(decl: FunctionDeclNode) {
  const params = decl.params.map((param) => ({ name: param.name, detail: `${typeExprText(param.typeExpr)} ${param.name}` }));
  return signatureFromParts(
    `${typeExprText(decl.returnType)} ${decl.name}(${params.map((param) => param.detail).join(", ")})`,
    params,
  );
}

function methodSymbolForCall(index: WorkspaceIndex, state: FileState, call: MethodCallExprNode, lookups: RequestLookups): VelaSymbol | undefined {
  const receiverType = call.obj.inferredType;
  const actual = receiverType?.kind === "ptr" ? receiverType.inner : receiverType;
  if (!actual || actual.kind !== "class") {
    return undefined;
  }
  const classSymbol = classSymbolForResolvedType(index, state, actual, call.methodRange.start.offset, lookups);
  return (classSymbol ? methodSymbolsForClassSymbol(index, classSymbol, lookups) : methodSymbolsForClass(index, actual.name, lookups))
    .find((method) => method.name === call.method);
}

function classSymbolForResolvedType(index: WorkspaceIndex, state: FileState, type: Extract<VelaType, { kind: "class" }>, offset: number, lookups: RequestLookups): VelaSymbol | undefined {
  const resolved = lookups.classSymbolsByType(state).get(type);
  return resolved ? index.symbolById(resolved.id) ?? resolved
    : classSymbolVisibleAtOffset(index, state, type.name, offset, lookups);
}

type SignatureParam = { name: string; type?: VelaType; detail?: string };

function signatureFromParts(label: string, params: SignatureParam[], documentation?: string) {
  return {
    params,
    info: {
      label,
      documentation: documentation === undefined ? undefined : documentationMarkdown(documentation),
      parameters: params.map((param) => ({ label: param.detail ?? `${typeToString(param.type)} ${param.name}` })),
    },
  };
}

function builtinSignature(label: string, params: SignatureParam[], documentation?: string) {
  return {
    params,
    info: {
      label,
      documentation: documentation === undefined ? undefined : documentationMarkdown(documentation),
      parameters: params.map((param) => ({ label: param.detail ?? param.name })),
    },
  };
}

function activeParameter(tokens: Token[], startOffset: number, offset: number): number {
  return callArgumentSlots(tokens, startOffset, offset).length - 1;
}

function callArgumentSlots(tokens: Token[], startOffset: number, offset: number): Token[][] {
  const slots: Token[][] = [[]];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (const token of tokens) {
    if (token.range.start.offset < startOffset || token.range.start.offset >= offset) {
      continue;
    }
    if (token.kind === TokenKind.Comment || token.kind === TokenKind.Eof) {
      continue;
    }
    if (token.kind === TokenKind.LParen) {
      parenDepth += 1;
      if (token.range.start.offset === startOffset) {
        continue;
      }
    } else if (token.kind === TokenKind.RParen) {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (token.kind === TokenKind.LBracket) {
      bracketDepth += 1;
    } else if (token.kind === TokenKind.RBracket) {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (token.kind === TokenKind.LBrace) {
      braceDepth += 1;
    } else if (token.kind === TokenKind.RBrace) {
      braceDepth = Math.max(0, braceDepth - 1);
    }
    if (token.kind === TokenKind.Comma && parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
      slots.push([]);
      continue;
    }
    if (parenDepth >= 1) {
      slots.at(-1)!.push(token);
    }
  }
  return slots;
}

function namedArgumentForSlot(slot: Token[]): string | undefined {
  const first = slot[0];
  const second = slot[1];
  return first?.kind === TokenKind.Identifier && second?.kind === TokenKind.Colon
    ? first.lexeme
    : undefined;
}

function boundedActiveParameter(params: SignatureParam[], tokens: Token[], startOffset: number, offset: number): number {
  const active = activeParameter(tokens, startOffset, offset);
  return params.length > 0 ? Math.min(active, params.length - 1) : 0;
}

function activeParameterForCall(
  call: CallableNode,
  params: SignatureParam[],
  tokens: Token[],
  startOffset: number,
  offset: number,
): number {
  if (call.kind === "InitExpr") {
    const slots = callArgumentSlots(tokens, startOffset, offset);
    const namedArguments = slots.map(namedArgumentForSlot);
    const currentName = namedArguments.at(-1);
    const currentNamedIndex = currentName === undefined
      ? -1
      : params.findIndex((param) => param.name === currentName);
    if (currentNamedIndex >= 0) {
      return currentNamedIndex;
    }
    if (namedArguments.some((name) => name !== undefined)) {
      const usedNames = new Set(namedArguments.slice(0, -1).filter((name): name is string => name !== undefined));
      const firstUnused = params.findIndex((param) => !usedNames.has(param.name));
      if (firstUnused >= 0) {
        return firstUnused;
      }
    }
  }
  return boundedActiveParameter(params, tokens, startOffset, offset);
}

function callableNodes(node: BaseNode): CallableNode[] {
  return allNodes(node).filter((item): item is CallableNode =>
    item.kind === "CallExpr"
    || item.kind === "MethodCallExpr"
    || item.kind === "InitExpr"
    || item.kind === "MallocExpr"
    || item.kind === "SizeOfExpr"
    || item.kind === "CastExpr"
    || item.kind === "FreeStmt"
    || item.kind === "PrintStmt",
  );
}

function argumentAlreadyNamed(call: CallExprNode | MethodCallExprNode, name: string): boolean {
  return call.kind === "CallExpr" && call.callee.kind === "IdentifierExpr" && call.callee.name === "Init" && call.args.some((arg) => arg.kind === "IdentifierExpr" && arg.name === name);
}

function diagnosticMessage(message: string | MarkupContent): string {
  return typeof message === "string" ? message : message.value;
}

function nodesAtOffset(node: BaseNode, offset: number): BaseNode[] {
  return allNodes(node).filter((item) => containsOffset(item.range, offset));
}

function innermostNodeAt<T extends BaseNode>(node: BaseNode, offset: number, kind: T["kind"]): T | undefined {
  return nodesAtOffset(node, offset)
    .filter((item): item is T => item.kind === kind)
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
}

/** Pre-order AST nodes; `enter` prunes every node it rejects together with its subtree. */
function allNodes(root: BaseNode, enter?: (node: BaseNode) => boolean): BaseNode[] {
  const result: BaseNode[] = [];
  collectNodes(root, result, enter);
  return result;
}

// Pre-order walk into one accumulator; callers rely on this exact visit order.
function collectNodes(node: BaseNode, result: BaseNode[], enter: ((node: BaseNode) => boolean) | undefined): void {
  if (enter && !enter(node)) {
    return;
  }
  result.push(node);
  const visit = (child: BaseNode | undefined) => {
    if (child) collectNodes(child, result, enter);
  };
  const visitMany = (children: BaseNode[] | undefined) => children?.forEach(visit);
  switch (node.kind) {
    case "Program":
      visitMany((node as ParseResult["program"]).modules);
      break;
    case "ModuleDecl":
      visitMany((node as ModuleDeclNode).imports);
      visitMany((node as ModuleDeclNode).body);
      break;
    case "ClassDecl":
      visitMany((node as ClassDeclNode).fields);
      visitMany((node as ClassDeclNode).methods);
      visit((node as ClassDeclNode).onAlloc);
      visit((node as ClassDeclNode).onFree);
      break;
    case "TypeDecl":
      visitMany((node as TypeDeclNode).methods);
      break;
    case "AliasDecl":
      visit((node as AliasDeclNode).targetType);
      break;
    case "FunctionDecl":
      {
        const fn = node as FunctionDeclNode;
        visit(fn.returnType);
        visitMany(fn.params);
        if (fn.bodyBlock) {
          visit(fn.bodyBlock);
        } else {
          visitMany(fn.body);
        }
      }
      break;
    case "VarDecl":
      visit((node as VarDeclNode).typeExpr);
      visit((node as VarDeclNode).initializer);
      break;
    case "ParamDecl":
      visit((node as ParamDeclNode).typeExpr);
      break;
    case "PtrType":
      visit((node as PtrTypeNode).inner);
      break;
    case "BlockStmt":
      visitMany((node as BlockStmtNode).body);
      break;
    case "IfStmt":
      {
        const stmt = node as IfStmtNode;
        visit(stmt.condition);
        visit(stmt.thenBlock);
        if (stmt.elseBlock) {
          visit(stmt.elseBlock);
        } else {
          visitMany(stmt.elseBody);
        }
      }
      break;
    case "ForStmt":
      {
        const stmt = node as ForStmtNode;
        visit(stmt.init);
        visit(stmt.condition);
        visit(stmt.update);
        visit(stmt.bodyBlock);
      }
      break;
    case "WhileStmt":
      {
        const stmt = node as WhileStmtNode;
        visit(stmt.condition);
        visit(stmt.bodyBlock);
      }
      break;
    case "ReturnStmt":
      visit((node as ReturnStmtNode).value);
      break;
    case "Assignment":
      {
        const stmt = node as AssignmentStmtNode;
        visit(stmt.target);
        visit(stmt.value);
      }
      break;
    case "ExprStmt":
      visit((node as ExprStmtNode).expr);
      break;
    case "FreeStmt":
      visit((node as FreeStmtNode).expr);
      break;
    case "PrintStmt":
      {
        const stmt = node as PrintStmtNode;
        visit(stmt.value);
        visit(stmt.fmt);
      }
      break;
    case "AsmBlock":
      visitMany((node as AsmBlockNode).bindings);
      break;
    case "BinaryExpr":
      {
        const expr = node as BinaryExprNode;
        visit(expr.left);
        visit(expr.right);
      }
      break;
    case "UnaryExpr":
      visit((node as UnaryExprNode).operand);
      break;
    case "DerefExpr":
      visit((node as DerefExprNode).operand);
      break;
    case "AddressOfExpr":
      visit((node as AddressOfExprNode).operand);
      break;
    case "CallExpr":
      {
        const expr = node as CallExprNode;
        visit(expr.callee);
        visitMany(expr.args);
      }
      break;
    case "MethodCallExpr":
      {
        const expr = node as MethodCallExprNode;
        visit(expr.obj);
        visitMany(expr.args);
      }
      break;
    case "FieldAccessExpr":
      visit((node as FieldAccessExprNode).obj);
      break;
    case "IndexExpr":
      {
        const expr = node as IndexExprNode;
        visit(expr.obj);
        visit(expr.index);
      }
      break;
    case "CastExpr":
      {
        const expr = node as CastExprNode;
        visit(expr.targetType);
        visit(expr.operand);
      }
      break;
    case "InitExpr":
      visitMany((node as InitExprNode).kwargs.map((arg) => arg.value));
      break;
    case "MallocExpr":
      visit((node as MallocExprNode).size);
      break;
    case "SizeOfExpr":
      visit((node as SizeOfExprNode).targetType);
      break;
    case "MultiDispatchExpr":
      {
        const expr = node as MultiDispatchExprNode;
        visitMany(expr.targets);
        visitMany(expr.args);
      }
      break;
    case "NamedType":
    case "MissingType":
    case "AsmBinding":
    case "IntLiteral":
    case "FloatLiteral":
    case "StringLiteral":
    case "CharLiteral":
    case "NullLiteral":
    case "IdentifierExpr":
    case "MissingExpr":
      break;
  }
}
