import {
  CallHierarchyIncomingCall,
  ErrorCodes,
  ResponseError,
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
  ArgumentNode,
  AssignmentStmtNode,
  AsmBlockNode,
  AsmBindingNode,
  KEYWORD_NAMES,
  MODULE_TAG_NAMES,
  TAG_NAMES,
  BaseInitNode,
  BaseNode,
  DiagnosticData,
  TaggedNode,
  BlockStmtNode,
  BinaryExprNode,
  CallExprNode,
  ClassDeclNode,
  DeclNode,
  DerefExprNode,
  ExprNode,
  ExprStmtNode,
  FieldAccessExprNode,
  ForStmtNode,
  FunctionDeclNode,
  GenericParamNode,
  IdentifierExprNode,
  IfStmtNode,
  ImportDeclNode,
  ImportTreeNode,
  IndexExprNode,
  MethodCallExprNode,
  ModuleDeclNode,
  ModuleScope,
  NamedTypeNode,
  PrimitiveDeclNode,
  MultiDispatchExprNode,
  ParamDeclNode,
  ParseResult,
  ReturnStmtNode,
  StmtNode,
  Token,
  TokenKind,
  TypeDeclNode,
  TypeExprNode,
  UnaryExprNode,
  VarDeclNode,
  VelaRange,
  VelaReference,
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
  toLspDiagnostic,
  typeExprText,
  typeToString,
} from "../vela/model.js";
import { INIT_KEY, elementId } from "../vela/semantic.js";
import { FileState, WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { documentationMarkdown } from "./documentation.js";
import {
  addImportPath,
  ImportLeaf,
  importLeaves,
  ImportShape,
  importShape,
  importShapeFor,
  importStatementLines,
  printImportTree,
  removeImportLeaves,
  renameImportPath,
  sortImportTree,
} from "./importTrees.js";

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
  SemanticTokenTypes.typeParameter,
];

export const semanticTokenModifiers = [
  SemanticTokenModifiers.declaration,
  SemanticTokenModifiers.definition,
  SemanticTokenModifiers.readonly,
  SemanticTokenModifiers.static,
  SemanticTokenModifiers.defaultLibrary,
];

/** Declarations that carry `[[tags]]`. */
const TAGGED_DECL_KINDS = new Set(["ModuleDecl", "AliasDecl", "VarDecl", "FunctionDecl", "ClassDecl", "TypeDecl", "PrimitiveDecl"]);
/** The indentation code actions write per nesting level. */
const IMPORT_INDENT = "    ";

function isLifecycleName(name: string): name is "OnAlloc" | "OnFree" {
  return name === "OnAlloc" || name === "OnFree";
}

export function completions(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): CompletionItem[] {
  const lookups = new RequestLookups();
  const state = index.get(uri);
  if (!state) {
    return [];
  }
  const offset = lspPositionToOffset(state.text, position);
  const inImport = findImportAt(state.parse, offset) !== undefined;
  const path = pathPrefixAt(state.parse.allTokens, offset, inImport);
  if (path) {
    return finalizeCompletions(pathCompletions(index, state, offset, path.prefix, inImport, path.listElement));
  }
  if (inImport) {
    return [];
  }
  const namedArgument = namedArgumentContext(index, state, offset, lookups);
  if (namedArgument?.activeName !== undefined) {
    return finalizeCompletions(namedArgument.items);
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
    ...(namedArgument?.items ?? []),
    ...keywordsForCompletionScope(scope).map(keywordCompletion),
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
      // A segment naming a module shows the module, with its VelaDoc, above the file it opens.
      const [module] = symbolsAtPosition(index, uri, position).filter((symbol) => symbol.kind === "module");
      const moduleMarkdown = module ? `${symbolMarkdown(index, module, lookups)}\n\n---\n\n` : "";
      return {
        contents: documentationMarkdown(`${moduleMarkdown}${importTargetMarkdown(importTarget.targets)}`),
        range: lspRange(importTarget.range),
      };
    }
  }
  const token = state && offset !== undefined ? navigationTokenAtOffset(state.parse.allTokens, offset) : index.tokenAt(uri, position);
  if (!token) {
    return null;
  }
  const asmHover = state ? asmHoverForToken(state, token) : undefined;
  if (asmHover) {
    return { contents: documentationMarkdown(asmHover), range: lspRange(token.range) };
  }
  if (isSymbolHoverToken(token)) {
    const symbols = symbolsAtPosition(index, uri, position);
    if (symbols.length > 0) {
      const substitution = state ? substitutionAt(index, state, token.range.start.offset, lookups) : new Map<string, VelaType>();
      return { contents: documentationMarkdown(symbolHoverMarkdown(index, symbols, lookups, substitution)), range: lspRange(token.range) };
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
  const call = nearestCall(state.parse.program, offset);
  if (call) {
    const signature = signatureForCall(index, state, call.node, lookups);
    if (signature) {
      return {
        signatures: [signature.info()],
        activeSignature: 0,
        activeParameter: activeParameterForCall(signature.params, state.parse.allTokens, call.openParenOffset, offset),
      };
    }
  }
  const declaration = nearestSignatureDeclaration(state.parse.program, state.parse.allTokens, offset);
  const signature = declaration ? signatureForDeclaration(declaration.node) : undefined;
  return declaration
    ? {
        signatures: [signature!.info()],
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
  const symbol = symbolsAtPosition(index, uri, position)[0];
  if (symbol) {
    const declaredType = declaredTypeSymbol(index, symbol);
    return declaredType ? [symbolLocation(index, declaredType)] : [];
  }
  const state = index.get(uri);
  const offset = state ? lspPositionToOffset(state.text, position) : undefined;
  const token = state && offset !== undefined ? navigationTokenAtOffset(state.parse.allTokens, offset) : index.tokenAt(uri, position);
  if (token?.kind === TokenKind.Identifier) {
    const tokenTypeSymbol = typeSymbolByName(index, uri, token.value, position);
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

function declaredTypeSymbol(index: WorkspaceIndex, symbol: VelaSymbol): VelaSymbol | undefined {
  if (["alias", "class", "type", "primitive", "typeParam"].includes(symbol.kind)) {
    return symbol;
  }
  // An alias spelling goes to the alias; any other type to the class or `type` it is, through Ptr and Ref.
  const declared = typeExprForSymbol(symbol);
  const state = index.get(symbol.uri);
  const written = declared?.kind === "NamedType" && state ? referencedSymbol(index, state, declared.nameRange) : undefined;
  if (written?.kind === "alias") {
    return written;
  }
  let type = symbol.kind === "function" || symbol.kind === "method" ? symbol.returnType : symbol.type;
  while (type?.kind === "ptr" || type?.kind === "ref") {
    type = type.inner;
  }
  if (type?.kind !== "class" && type?.kind !== "interface") {
    return undefined;
  }
  return symbolForTypeKey(index, type.kind === "class" ? type.template ?? type.key : type.key);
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

function typeSymbolByName(index: WorkspaceIndex, uri: string, name: string, position: { line: number; character: number } | undefined): VelaSymbol | undefined {
  const state = index.get(uri);
  if (state && position) {
    return visibleTopLevelSymbolByName(state, lspPositionToOffset(state.text, position), name, new Set(["alias", "class", "type"]));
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
  return importTargets(index, state).flatMap(({ range, targets }) => targets.map((target) => ({
    range: lspRange(range),
    data: {
      targetUri: navigationUri(index, target.uri),
      sourceUri: target.uri,
      tooltip: documentLinkTooltip(index, target),
    },
  })));
}export function resolveDocumentLink(index: WorkspaceIndex, link: DocumentLink): DocumentLink {
  const data = link.data as { targetUri?: string; sourceUri?: string; tooltip?: string } | undefined;
  if (!data?.targetUri) {
    return link;
  }
  const target = index.get(data.sourceUri ?? data.targetUri);
  return {
    ...link,
    target: data.targetUri,
    tooltip: data.tooltip ?? (target ? documentLinkTooltip(index, target) : undefined),
  };
}

export interface FileRenameEditInput {
  oldUri: string;
  newUri: string;
}

export interface FileDeleteEditInput {
  uri: string;
}

/**
 * Edits keeping module paths right when module files move: the top-level module takes the new
 * file name, and every import and path through the old module path names the new one.
 */
export function fileRenameImportEdit(index: WorkspaceIndex, files: FileRenameEditInput[]): WorkspaceEdit | null {
  const renames = files.flatMap((file) => {
    const oldPath = index.importPathForUri(file.oldUri);
    const newPath = index.importPathForUri(file.newUri);
    return oldPath && newPath && !sameStringArray(oldPath, newPath) && validIdentifier(newPath.at(-1)!)
      ? [{ uri: index.canonicalUri(file.oldUri), oldPath, newPath }]
      : [];
  });
  const changes = new WorkspaceEditBuilder();
  for (const rename of renames) {
    const renamed = index.get(rename.uri);
    if (renamed && !renamed.defaultLibrary && rename.oldPath.at(-1) !== rename.newPath.at(-1)) {
      changes.add(renamed.uri, renamed.parse.program.modules
        .filter((module) => module.name === rename.oldPath.at(-1))
        .map((module) => TextEdit.replace(lspRange(module.nameRange), rename.newPath.at(-1)!)));
    }
    for (const ref of index.referencesFor(elementId(rename.uri, rename.oldPath.at(-1)!, "module"), false)) {
      const state = index.get(ref.uri);
      const edit = state && !state.defaultLibrary ? modulePathRenameEdit(state, ref.range, rename.oldPath, rename.newPath) : undefined;
      if (edit) {
        changes.add(state!.uri, [edit]);
      }
    }
  }
  for (const state of index.allFiles()) {
    if (!state.defaultLibrary) {
      changes.add(state.uri, importRenameEditsForState(state, renames));
    }
  }
  return changes.result();
}

export function fileDeleteImportEdit(index: WorkspaceIndex, files: FileDeleteEditInput[]): WorkspaceEdit | null {
  const deletedPaths = files.flatMap((file) => {
    const path = index.importPathForUri(file.uri);
    return path ? [path] : [];
  });
  const deletedUris = new Set(files.map((file) => index.canonicalUri(file.uri)));
  const changes = new WorkspaceEditBuilder();
  for (const state of index.allFiles()) {
    if (state.defaultLibrary || deletedUris.has(state.uri)) {
      continue;
    }
    for (const imp of fileImports(state)) {
      const shape = importShape(imp.tree);
      const kept = removeImportLeaves(shape, (leaf) => deletedPaths.some((path) => startsWithPath(leaf.path, path)));
      if (kept !== shape) {
        changes.add(state.uri, [importReplaceEdit(state, imp, kept ? [kept] : [])]);
      }
    }
  }
  return changes.result();
}

/** Text edits by document, each range edited once. */
class WorkspaceEditBuilder {
  private readonly changes: Record<string, TextEdit[]> = {};
  private readonly ranges = new Set<string>();

  add(uri: string, edits: TextEdit[]): void {
    for (const edit of edits) {
      const key = `${uri}:${edit.range.start.line}:${edit.range.start.character}:${edit.range.end.line}:${edit.range.end.character}`;
      if (!this.ranges.has(key)) {
        this.ranges.add(key);
        (this.changes[uri] ??= []).push(edit);
      }
    }
  }

  result(): WorkspaceEdit | null {
    return Object.keys(this.changes).length > 0 ? { changes: this.changes } : null;
  }
}

/**
 * The edit of a path segment naming a moved module outside imports: a path spelling the old
 * module path in full takes the new one; a bare name, bound by an import, takes the new name.
 */
function modulePathRenameEdit(state: FileState, segment: VelaRange, oldPath: string[], newPath: string[]): TextEdit | undefined {
  if (fileImports(state).some((imp) => containsOffset(imp.range, segment.start.offset))) {
    return undefined;
  }
  const start = pathStartOffset(state.parse.allTokens, segment.start.offset);
  if (start < segment.start.offset) {
    const written = state.text.slice(start, segment.end.offset).replace(/\s+/gu, "");
    return written === oldPath.join("::")
      ? TextEdit.replace(lspRange(rangeBetween(state.text, state.uri, start, segment.end.offset)), newPath.join("::"))
      : undefined;
  }
  return oldPath.at(-1) === newPath.at(-1) ? undefined : TextEdit.replace(lspRange(segment), newPath.at(-1)!);
}

/** Where the `a::b::` path ending with the segment at `offset` starts. */
function pathStartOffset(tokens: Token[], offset: number): number {
  const code = tokens.filter((token) => token.kind !== TokenKind.Comment);
  let index = code.findIndex((token) => token.range.start.offset === offset);
  while (index >= 2 && code[index - 1]!.kind === TokenKind.DoubleColon && code[index - 2]!.kind === TokenKind.Identifier) {
    index -= 2;
  }
  return index >= 0 ? code[index]!.range.start.offset : offset;
}

function startsWithPath(path: string[], prefix: string[]): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);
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
  // An import holding a comment keeps its text: the tree printer would drop the comment.
  const imports = fileImports(state);
  const commented = (imp: ImportDeclNode) => state.parse.allTokens.some((token) => token.kind === TokenKind.Comment && containsOffset(imp.range, token.range.start.offset));
  const preservedRanges = [
    ...nodes.filter((node): node is AsmBlockNode => node.kind === "AsmBlock").map((node) => node.range),
    ...imports.filter(commented).map((imp) => imp.range),
  ];
  const printedImports = imports.filter((imp) => !commented(imp));
  const prefixOffsets = prefixOperatorOffsets(nodes);
  const genericAngles = genericAngleOffsets(nodes, state.parse.allTokens);
  const indentUnit = formattingIndentUnit(options);
  if (!range) {
    const eol = sourceEol(state.text);
    const formatted = normalizeEol(formatTokens(state.text, state.parse.allTokens, preservedRanges, prefixOffsets, genericAngles, 0, indentUnit, printedImports), eol);
    const fullRange = fullDocumentRange(state.text);
    return formatted === state.text ? [] : [TextEdit.replace(fullRange, formatted)];
  }
  const edit = rangeFormattingEdit(state.text, state.parse.allTokens, range, preservedRanges, prefixOffsets, genericAngles, indentUnit, printedImports);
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
  actions.push(...unusedImportActions(state));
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
    if (diagnostic.code === "vela.sem.unknownParameter") {
      const action = fixArgumentNameAction(state, diagnostic);
      if (action) {
        actions.push(action);
      }
    }
    if (diagnostic.code === "vela.sem.positionalAfterNamed") {
      const action = reorderArgumentsAction(index, state, diagnostic, lookups);
      if (action) {
        actions.push(action);
      }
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
    actions.push(...objectModelActions(index, state, diagnostic, lookups));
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
    const visibleAction = markVisibleAction(index, diagnostic);
    if (visibleAction) {
      actions.push(visibleAction);
    }
    const pathAction = moduleMemberPathAction(state, diagnostic);
    if (pathAction) {
      actions.push(pathAction);
    }
  }
  return actions;
}

/** `geo.Area()` on a module or folder: the `.` becomes `::`, as the error's hint says. */
function moduleMemberPathAction(state: FileState, diagnostic: Diagnostic): CodeAction | undefined {
  if (diagnostic.code !== "vela.sem.moduleMemberAccess") {
    return undefined;
  }
  const end = lspPositionToOffset(state.text, diagnostic.range.end);
  const dot = state.parse.tokens.find((token) => token.range.start.offset >= end);
  const member = dot && state.parse.tokens[state.parse.tokens.indexOf(dot) + 1];
  if (dot?.kind !== TokenKind.Dot || member?.kind !== TokenKind.Identifier) {
    return undefined;
  }
  return {
    title: `Change to ${state.text.slice(lspPositionToOffset(state.text, diagnostic.range.start), end)}::${member.value}`,
    kind: CodeActionKind.QuickFix,
    diagnostics: [diagnostic],
    isPreferred: true,
    edit: { changes: { [state.uri]: [TextEdit.replace(lspRange(dot.range), "::")] } },
  };
}

/**
 * "Mark 'X' [[visible]] in module M" for an access to a private element: the edit goes to the file
 * that declares X, adding `visible` to its tag list or a `[[visible]]` list before it. Never for the
 * read-only stdlib.
 */
function markVisibleAction(index: WorkspaceIndex, diagnostic: Diagnostic): CodeAction | undefined {
  const symbolId = diagnostic.code === "vela.sem.privateAccess" ? (diagnostic.data as DiagnosticData | undefined)?.privateSymbolId : undefined;
  const symbol = symbolId ? index.symbolById(symbolId) : undefined;
  const declaring = symbol && !symbol.defaultLibrary && index.isEditableUri(symbol.uri) ? index.get(symbol.uri) : undefined;
  const module = /is private to module '([^']+)'/u.exec(diagnosticMessage(diagnostic.message))?.[1];
  if (!symbol || !declaring || !module) {
    return undefined;
  }
  // The source declaration at the symbol's name: for a generated accessor, the field whose tags declare it.
  const decl = allNodes(declaring.parse.program).find((node): node is BaseNode & TaggedNode & { nameRange: VelaRange } =>
    "tags" in node && "nameRange" in node && (node.nameRange as VelaRange).start.offset === symbol.selectionRange.start.offset);
  if (!decl || decl.tags.includes("visible")) {
    return undefined;
  }
  // On a field with `get`/`set`, `visible` publishes the accessors and the field stays private.
  if (symbol.kind === "field" && (decl.tags.includes("get") || decl.tags.includes("set"))) {
    return undefined;
  }
  const lastTag = decl.tagRanges.at(-1);
  const edit = lastTag
    ? TextEdit.insert(lspPosition(lastTag.end), ", visible")
    : TextEdit.insert(lspPosition(decl.range.start), "[[visible]] ");
  return {
    title: `Mark '${symbol.name}' [[visible]] in module ${module}`,
    kind: CodeActionKind.QuickFix,
    diagnostics: [diagnostic],
    isPreferred: true,
    edit: { changes: { [symbol.uri]: [edit] } },
  };
}

export function prepareRename(index: WorkspaceIndex, uri: string, position: { line: number; character: number }): PrepareRenameResult | null {
  const lookups = new RequestLookups();
  const symbol = singleSymbolAtPosition(index, uri, position);
  if (!symbol || symbol.kind === "folder" || symbol.defaultLibrary) {
    return null;
  }
  if (isFileModule(index, symbol)) {
    throw new ResponseError(ErrorCodes.InvalidRequest, FILE_MODULE_RENAME_MESSAGE);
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
  if (!symbol || symbol.kind === "folder" || symbol.defaultLibrary) {
    return {};
  }
  if (isFileModule(index, symbol)) {
    throw new ResponseError(ErrorCodes.InvalidRequest, FILE_MODULE_RENAME_MESSAGE);
  }
  if (symbol.generated) {
    return generatedAccessorRenameEdit(index, symbol, params.newName, lookups) ?? {};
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

const FILE_MODULE_RENAME_MESSAGE = "The module of a file has the name of the file: rename the file instead.";

/** A top-level module of its file: its name is the file's (§3.7), so only renaming the file renames it. */
function isFileModule(index: WorkspaceIndex, symbol: VelaSymbol): boolean {
  return symbol.kind === "module"
    && (index.get(symbol.uri)?.parse.program.modules.some((module) => module.nameRange.start.offset === symbol.selectionRange.start.offset) ?? true);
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
const inlayHintsByAnalysis = new WeakMap<FileState["analysis"], { settings: InlayHintSettings; hints: InlayHint[] }>();

/**
 * The file's inlay hints, in `range` when given. They are computed once per analysis and settings: an analysis never
 * changes, and a change of what it depends on (a callee's parameters, a parent's OnAlloc) makes a new one.
 */
export function inlayHints(index: WorkspaceIndex, state: FileState, range?: Range): InlayHint[] {
  const settings = index.settingsSnapshot().inlayHints;
  let cached = inlayHintsByAnalysis.get(state.analysis);
  if (cached?.settings !== settings) {
    cached = { settings, hints: fileInlayHints(index, state, settings) };
    inlayHintsByAnalysis.set(state.analysis, cached);
  }
  return range ? cached.hints.filter((hint) => positionInRange(hint.position, range)) : [...cached.hints];
}

type InlayHintSettings = ReturnType<WorkspaceIndex["settingsSnapshot"]>["inlayHints"];

function fileInlayHints(index: WorkspaceIndex, state: FileState, settings: InlayHintSettings): InlayHint[] {
  const hints: InlayHint[] = [];
  const lookups = new RequestLookups();
  const nodes = settings.parameterNames || settings.inferredTypes
    ? allNodes(state.parse.program).filter((node) => node.kind === "CallExpr" || node.kind === "MethodCallExpr" || node.kind === "BaseInit" || node.kind === "VarDecl")
    : [];
  if (settings.parameterNames) {
    for (const node of nodes) {
      if (node.kind !== "CallExpr" && node.kind !== "MethodCallExpr" && node.kind !== "BaseInit") {
        continue;
      }
      const call = node as CallExprNode | MethodCallExprNode | BaseInitNode;
      const params = callParameters(index, state, call, lookups);
      if (!params) {
        continue;
      }
      // Positional arguments come first, one per parameter in order; a named one shows its name.
      call.args.forEach((arg, position) => {
        const param = params[position];
        if (arg.name === undefined && param) {
          hints.push(InlayHint.create(lspPosition(arg.value.range.start), `${param.name}:`, InlayHintKind.Parameter));
        }
      });
    }
  }
  if (settings.inferredTypes) {
    // The type of each variable initializer.
    for (const node of nodes) {
      const initializer = node.kind === "VarDecl" ? (node as VarDeclNode).initializer : undefined;
      if (initializer && isUsefulInlayType(initializer.inferredType)) {
        hints.push(InlayHint.create(lspPosition(initializer.range.end), `: ${typeToString(initializer.inferredType!)}`, InlayHintKind.Type));
      }
    }
  }
  if (settings.layout) {
    for (const symbol of state.analysis.symbols) {
      if ((symbol.kind !== "class" && symbol.kind !== "field" && symbol.kind !== "method") || symbol.uri !== state.uri) {
        continue;
      }
      if (symbol.kind === "class" && symbol.type.kind === "class") {
        hints.push(InlayHint.create(lspRange(symbol.selectionRange).end, ` size ${symbol.type.size}`, InlayHintKind.Type));
      }
      if (symbol.kind !== "field" && symbol.kind !== "method") {
        continue;
      }
      const owner = symbol.ownerId ? index.symbolById(symbol.ownerId) : undefined;
      if (symbol.kind === "field" && symbol.type && symbol.decl?.kind === "VarDecl") {
        const field = owner?.type.kind === "class" ? owner.type.fields.find((candidate) => candidate.name === symbol.name) : undefined;
        if (field?.offset !== undefined) {
          hints.push(InlayHint.create(lspRange(symbol.selectionRange).end, ` @${field.offset}`, InlayHintKind.Type));
        }
      }
      if (symbol.kind === "method" && symbol.className) {
        const slot = owner?.type.kind === "class" ? owner.type.vtable[symbol.name] : undefined;
        if (slot !== undefined) {
          hints.push(InlayHint.create(lspRange(symbol.selectionRange).end, ` vslot ${slot}`, InlayHintKind.Type));
        }
      }
    }
  }
  return hints;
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

export function foldingRanges(state: FileState): FoldingRange[] {
  const ranges: FoldingRange[] = [];
  for (const node of allNodes(state.parse.program)) {
    if (["ModuleDecl", "ClassDecl", "TypeDecl", "FunctionDecl", "BlockStmt", "AsmBlock"].includes(node.kind) && node.range.end.line > node.range.start.line) {
      ranges.push(FoldingRange.create(node.range.start.line - 1, node.range.end.line - 1, node.range.start.column - 1, node.range.end.column - 1, node.kind === "AsmBlock" ? FoldingRangeKind.Region : undefined));
    }
  }
  for (const module of allNodes(state.parse.program).filter((node): node is ModuleDeclNode => node.kind === "ModuleDecl")) {
    if (module.imports.length > 1) {
      ranges.push(FoldingRange.create(module.imports[0]!.range.start.line - 1, module.imports.at(-1)!.range.end.line - 1, undefined, undefined, FoldingRangeKind.Imports));
    }
    for (const list of module.imports.flatMap((imp) => importListRanges(imp.tree))) {
      if (list.end.line > list.start.line) {
        ranges.push(FoldingRange.create(list.start.line - 1, list.end.line - 1, list.start.column - 1, list.end.column - 1, FoldingRangeKind.Imports));
      }
    }
  }
  ranges.push(...commentFoldingRanges(state));
  return ranges;
}

/** The `{ ... }` lists of an import tree, outermost first. */
function importListRanges(tree: ImportTreeNode): VelaRange[] {
  return tree.listRange ? [tree.listRange, ...(tree.list ?? []).flatMap(importListRanges)] : [];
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

/** The declared parent, then the implicit Storeable root of a class: the analyzer's `superIds`. */
export function supertypes(index: WorkspaceIndex, item: TypeHierarchyItem): TypeHierarchyItem[] {
  const symbol = index.symbolById(String(item.data));
  if (!symbol || !["class", "type"].includes(symbol.kind)) {
    return [];
  }
  return (symbol.superIds ?? []).flatMap((id) => index.symbolById(id) ?? []).map((parent) => typeHierarchyItem(index, parent));
}

export function subtypes(index: WorkspaceIndex, item: TypeHierarchyItem): TypeHierarchyItem[] {
  const symbol = index.symbolById(String(item.data));
  if (!symbol) {
    return [];
  }
  return index.allSymbols()
    .filter((candidate) => ["class", "type"].includes(candidate.kind) && candidate.superIds?.includes(symbol.id))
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
      return ["if", "else", "for", "while", "ret", "ASM", "true", "false", "null"];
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
  const reachable = reachableNamesAt(state, offset);
  return completionVisibleSymbols(index, state, offset, false, lookups)
    .filter((symbol) => symbol.kind === "class" || symbol.kind === "type")
    .map((symbol) => visibleSymbolCompletion(state, offset, symbol, reachable));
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

function tagCompletion(label: string, asm: boolean): CompletionItem {
  const docs: Record<string, string> = {
    static: "Makes a class member static: one per class, reached as `Class::member`.",
    get: "Generates a getter method for the field.",
    set: "Generates a setter method for the field.",
    visible: "Makes the declaration accessible from every module; with `get`/`set`, makes the generated methods visible.",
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
  const reachable = reachableNamesAt(state, offset);
  return completionVisibleSymbols(index, state, offset, false, lookups)
    .map((symbol) => visibleSymbolCompletion(state, offset, symbol, reachable));
}

/** Kinds of the symbols that name a type. */
const TYPE_SYMBOL_KINDS = new Set(["alias", "class", "type", "primitive", "typeParam"]);

function visibleTypeSymbolCompletions(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): CompletionItem[] {
  const reachable = reachableNamesAt(state, offset);
  return completionVisibleSymbols(index, state, offset, false, lookups)
    .filter((symbol) => TYPE_SYMBOL_KINDS.has(symbol.kind))
    .map((symbol) => visibleSymbolCompletion(state, offset, symbol, reachable));
}

/** A completion for `symbol`, importing it when its name does not reach it at `offset`. */
function visibleSymbolCompletion(state: FileState, offset: number, symbol: VelaSymbol, reachable: Map<string, VelaSymbol>): CompletionItem {
  const item: CompletionItem = {
    label: symbol.name,
    kind: completionKind(symbol.kind),
    detail: symbolDetail(symbol),
    documentation: symbol.documentation === undefined ? undefined : documentationMarkdown(symbol.documentation),
    sortText: `${symbol.defaultLibrary ? "4" : "2"}_${symbol.name}`,
    commitCharacters: symbolCompletionCommitCharacters(symbol.kind),
    ...symbolCompletionInsert(symbol, state.text, offset),
  };
  if (isTopLevelSymbol(symbol) && reachable.get(symbol.name)?.id !== symbol.id && symbol.moduleName) {
    const importEdit = importPathEdit(state, moduleAtOffset(state, offset), [...symbol.moduleName.split("::"), symbol.name]);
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
    ...symbolCompletionInsert(symbol, state.text, offset),
  }));
}

/**
 * The symbols completed unprefixed at `offset`: locals and parameters in scope, fields of the
 * enclosing class, the names the module reaches, and the stdlib's public elements, which a
 * completion imports.
 */
function completionVisibleSymbols(index: WorkspaceIndex, state: FileState, offset: number, valuesOnly: boolean, lookups: RequestLookups): VelaSymbol[] {
  const currentFn = functionAtOffset(state, offset);
  const currentClass = classAtOffset(state, offset);
  const reachable = reachableNamesAt(state, offset);
  const reachableIds = new Set([...reachable.values()].map((symbol) => symbol.id));
  const currentClassSymbol = currentClass ? classSymbolForDecl(state, currentClass) : undefined;
  const currentClassHierarchy = currentClassSymbol
    ? new Set(classHierarchySymbolsForSymbol(index, currentClassSymbol, lookups).map((symbol) => symbol.id))
    : new Set<string>();
  const candidates: VelaSymbol[] = [];
  const seen = new Set<string>();
  for (const symbol of [...reachable.values(), ...index.visibleSymbols(state.uri)]) {
    if (seen.has(symbol.id) || !isCompletionVisibleSymbol(index, symbol, state, offset, currentFn, currentClass, currentClassHierarchy, reachable, reachableIds, valuesOnly)) {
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
  index: WorkspaceIndex,
  symbol: VelaSymbol,
  state: FileState,
  offset: number,
  currentFn: FunctionDeclNode | undefined,
  currentClass: ClassDeclNode | undefined,
  currentClassHierarchy: Set<string>,
  reachable: Map<string, VelaSymbol>,
  reachableIds: Set<string>,
  valuesOnly: boolean,
): boolean {
  if (symbol.kind === "local" || symbol.kind === "param") {
    if (symbol.generated && symbol.name === "self") {
      return !!currentFn && symbol.selectionRange.start.offset === currentClass?.nameRange.start.offset;
    }
    if (!currentFn || !containsOffset(currentFn.range, symbol.selectionRange.start.offset) || symbol.selectionRange.start.offset > offset) {
      return false;
    }
    return symbol.kind === "param" || localScopeContainsOffset(state, symbol, offset);
  }
  if (symbol.kind === "field") {
    return currentClassHierarchy.has(symbol.ownerId ?? "");
  }
  if (symbol.kind === "typeParam") {
    return !valuesOnly && genericDeclarationsAt(state, offset).some((decl) =>
      decl.genericParams.some((param) => param.nameRange.start.offset === symbol.selectionRange.start.offset));
  }
  if (valuesOnly && symbol.kind !== "global") {
    return false;
  }
  if (!["alias", "class", "type", "primitive", "function", "global", "module"].includes(symbol.kind)) {
    return false;
  }
  return reachableIds.has(symbol.id) || !reachable.has(symbol.name) && isImportableLibraryElement(index, symbol);
}

/** A `[[visible]]` element of a stdlib module file, which a completion can import. */
function isImportableLibraryElement(index: WorkspaceIndex, symbol: VelaSymbol): boolean {
  return !!symbol.defaultLibrary && symbol.visible === true && symbol.kind !== "module"
    && symbol.moduleName !== undefined && symbol.moduleName === index.importPathForUri(symbol.uri)?.join("::");
}

/** The generic classes and functions around `offset`, whose type parameters are in scope there. */
function genericDeclarationsAt(state: FileState, offset: number): (ClassDeclNode | FunctionDeclNode)[] {
  return allNodes(state.parse.program, (node) => containsOffset(node.range, offset))
    .filter((node): node is ClassDeclNode | FunctionDeclNode => node.kind === "ClassDecl" || node.kind === "FunctionDecl");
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

/** The innermost module around `offset`, with the names its code reaches without a path. */
function moduleScopeAt(state: FileState, offset: number): ModuleScope | undefined {
  return lastWhere(state.analysis.moduleScopes, (scope) => containsOffset(scope.range, offset)) ?? state.analysis.moduleScopes[0];
}

/** Every name reaching an element unprefixed at `offset`: the module's names, the prelude's included. */
function reachableNamesAt(state: FileState, offset: number): Map<string, VelaSymbol> {
  return new Map(moduleScopeAt(state, offset)?.names);
}

/** The element `name` reaches unprefixed at `offset`, when it is one of `kinds`. */
function visibleTopLevelSymbolByName(state: FileState, offset: number, name: string, kinds: Set<string>): VelaSymbol | undefined {
  const symbol = moduleScopeAt(state, offset)?.names.get(name);
  return symbol && kinds.has(symbol.kind) ? symbol : undefined;
}

/** Each analysis's references in its own file by start offset, the first one kept, built on first use. */
const referencesByOffset = new WeakMap<FileState["analysis"], Map<number, VelaReference>>();

/** The symbol the analysis recorded for the name written at `range`. */
function referencedSymbol(index: WorkspaceIndex, state: FileState, range: VelaRange): VelaSymbol | undefined {
  let byOffset = referencesByOffset.get(state.analysis);
  if (!byOffset) {
    byOffset = new Map();
    for (const ref of state.analysis.references) {
      if (ref.uri === state.uri && !byOffset.has(ref.range.start.offset)) {
        byOffset.set(ref.range.start.offset, ref);
      }
    }
    referencesByOffset.set(state.analysis, byOffset);
  }
  const ref = byOffset.get(range.start.offset);
  return ref ? index.symbolById(ref.symbolId) : undefined;
}

/** The analysis's symbol of a class declared in the file. */
function classSymbolForDecl(state: FileState, cls: ClassDeclNode): VelaSymbol | undefined {
  return state.analysis.symbols.find((symbol) => symbol.kind === "class" && symbol.decl === cls);
}

/**
 * Symbol lookups memoized for one LSP request. Every request builds one and passes it down, so each module's visible
 * symbols, each class's methods and each parent class are computed once per request; the workspace cannot change
 * while a request runs.
 */
class RequestLookups {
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

/**
 * The class a type names: `P`, and through a one-argument primitive such as `Ptr<P>` the class
 * it points to, as `Init<Ptr<P>>(...)` allocates a P.
 */
function classSymbolForTypeExpr(index: WorkspaceIndex, state: FileState, typeExpr: TypeExprNode | undefined): VelaSymbol | undefined {
  while (typeExpr?.kind === "NamedType") {
    const referenced = referencedSymbol(index, state, typeExpr.nameRange);
    if (referenced?.kind === "class") {
      return referenced;
    }
    if (referenced?.kind !== "primitive" || typeExpr.args.length !== 1) {
      return undefined;
    }
    typeExpr = typeExpr.args[0];
  }
  return undefined;
}

/** The parameters a call's arguments bind: the callee's, the effective OnAlloc's for `Init<C>` and `: C(...)`. */
function callParameters(index: WorkspaceIndex, state: FileState, call: CallExprNode | MethodCallExprNode | BaseInitNode, lookups: RequestLookups): SignatureParam[] | undefined {
  return callTarget(index, state, call, lookups)?.params;
}

function callTarget(index: WorkspaceIndex, state: FileState, call: CallExprNode | MethodCallExprNode | BaseInitNode, lookups: RequestLookups):
  { symbol?: VelaSymbol; cls?: VelaSymbol; params: SignatureParam[] } | undefined {
  if (call.kind === "BaseInit") {
    const cls = classSymbolForTypeExpr(index, state, call.parentType);
    const onAlloc = cls ? effectiveOnAllocSymbol(index, cls, lookups) : undefined;
    return cls ? { cls, symbol: onAlloc, params: onAlloc?.params ?? [] } : undefined;
  }
  const symbol = calledSymbol(index, state, call, lookups);
  if (symbol?.key === INIT_KEY && call.kind === "CallExpr") {
    const cls = classSymbolForTypeExpr(index, state, call.typeArgs[0]);
    const onAlloc = cls ? effectiveOnAllocSymbol(index, cls, lookups) : undefined;
    return cls ? { cls, symbol: onAlloc, params: onAlloc?.params ?? [] } : undefined;
  }
  return symbol ? { symbol, params: symbol.params ?? [] } : undefined;
}

function effectiveOnAllocSymbol(index: WorkspaceIndex, classSymbol: VelaSymbol, lookups: RequestLookups): VelaSymbol | undefined {
  for (const cls of classHierarchySymbolsForSymbol(index, classSymbol, lookups)) {
    const onAlloc = directLifecycleSymbolForClassSymbol(index, cls, "OnAlloc");
    if (onAlloc) {
      return onAlloc;
    }
  }
  return undefined;
}

function classBodyCompletions(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): CompletionItem[] {
  const cls = classBodyAtOffset(state, offset);
  if (!cls?.parent) {
    return [];
  }
  const classSymbol = classSymbolForDecl(state, cls);
  const parent = classSymbol ? parentSymbolFor(index, classSymbol, lookups) : undefined;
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
  const actual = receiverClass(memberReceiverTypeAtDot(index, state, dotOffset));
  if (!actual) {
    return [];
  }
  const classSymbol = classSymbolForResolvedType(index, state, actual, lookups);
  const substitution = instanceSubstitution(classSymbol, actual);
  const fields = actual.fields.flatMap((field) => {
    const symbol = classSymbol ? fieldSymbolForClassSymbol(index, classSymbol, field.name, lookups) : undefined;
    if (symbol && !memberAccessibleAt(state, dotOffset, symbol)) {
      return [];
    }
    return [{
      label: field.name,
      kind: CompletionItemKind.Field,
      detail: symbol ? memberDetail(symbol, substitution) : `field ${field.name}: ${typeToString(field.type)}`,
      documentation: symbol?.documentation === undefined ? undefined : documentationMarkdown(symbol.documentation),
      sortText: `1_${field.name}`,
      commitCharacters: [".", ",", ";", ")", "]"],
    }];
  });
  // After `.` only instance members: a static one is reached as `Class::member`.
  const methods = (classSymbol ? methodSymbolsForClassSymbol(index, classSymbol, lookups) : [])
    .filter((method) => !isStaticMember(method) && memberAccessibleAt(state, dotOffset, method))
    .map((method) => ({ label: method.name, kind: CompletionItemKind.Method, detail: memberDetail(method, substitution), documentation: method.documentation === undefined ? undefined : documentationMarkdown(method.documentation), sortText: `2_${method.name}`, ...symbolCompletionInsert(method, state.text, dotOffset + 1) }));
  return [...fields, ...methods];
}

/**
 * Whether code at `offset` may use the field or method `member`, as the checker decides: it is
 * public (`visible`), or the code is inside the module that declares its class, nested modules
 * included. Modules nest lexically, so that module's range in its file holds such code.
 */
function memberAccessibleAt(state: FileState, offset: number, member: VelaSymbol): boolean {
  if (member.visible) {
    return true;
  }
  const owner = member.uri === state.uri ? moduleAtOffset(state, member.range.start.offset) : undefined;
  return containsOffset(owner?.range, offset);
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

function classMembers(index: WorkspaceIndex, classSymbol: VelaSymbol): VelaSymbol[] {
  return index.symbolLookup().membersByClass.get(classSymbol.id) ?? [];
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

function classHierarchySymbolsForSymbol(index: WorkspaceIndex, classSymbol: VelaSymbol, lookups: RequestLookups): VelaSymbol[] {
  const result: VelaSymbol[] = [];
  const seen = new Set<string>();
  let current: VelaSymbol | undefined = classSymbol;
  while (current && !seen.has(current.id)) {
    result.push(current);
    seen.add(current.id);
    current = classParentSymbol(index, current);
  }
  return result;
}

/**
 * The class a class inherits its members from: its declared parent class, else Storeable, the
 * implicit root (also of a class whose parent is a `type`). The analyzer lists it last in `superIds`.
 */
function classParentSymbol(index: WorkspaceIndex, classSymbol: VelaSymbol): VelaSymbol | undefined {
  const parentId = classSymbol.superIds?.at(-1);
  const parent = parentId ? index.symbolById(parentId) : undefined;
  return parent?.kind === "class" ? parent : undefined;
}

/** The class or `type` a class or `type` declares as its parent. */
function parentSymbolFor(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): VelaSymbol | undefined {
  if (!lookups.parentBySymbol.has(symbol.id)) {
    const declared = (symbol.decl?.kind === "ClassDecl" || symbol.decl?.kind === "TypeDecl") && symbol.decl.parent !== undefined;
    const parentId = declared ? symbol.superIds?.[0] : undefined;
    lookups.parentBySymbol.set(symbol.id, parentId ? index.symbolById(parentId) : undefined);
  }
  return lookups.parentBySymbol.get(symbol.id);
}

function parentIsSymbol(index: WorkspaceIndex, child: VelaSymbol, parent: VelaSymbol, lookups: RequestLookups): boolean {
  return parentSymbolFor(index, child, lookups)?.id === parent.id;
}

/**
 * Parameter-name completions inside a call's parentheses, after `(` or `,` or on a name being
 * written before `:`; `activeName` is that name, when the cursor is on one.
 */
function namedArgumentContext(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups):
  { activeName?: string; items: CompletionItem[] } | undefined {
  const call = nearestCall(state.parse.program, offset);
  if (!call || offset <= call.openParenOffset) {
    return undefined;
  }
  const activeArg = call.node.args.find((arg) => arg.nameRange && arg.nameRange.start.offset <= offset && offset <= arg.nameRange.end.offset);
  const previous = tokenBefore(state.parse.allTokens, offset);
  const startsArgument = previous?.range.start.offset === call.openParenOffset
    || (previous?.kind === TokenKind.Comma && callArgumentSlots(state.parse.allTokens, call.openParenOffset, offset).length > 1);
  if (!activeArg && !startsArgument) {
    return undefined;
  }
  const params = callParameters(index, state, call.node, lookups) ?? [];
  const used = new Set(call.node.args.flatMap((arg) => arg.name === undefined ? [] : [arg.name]));
  const items = params
    .filter((param) => !used.has(param.name) || param.name === activeArg?.name)
    .map((param, order): CompletionItem => ({
      label: param.name,
      kind: CompletionItemKind.Property,
      detail: param.detail ?? `${sourceTypeToString(param.type, "declaredType" in param ? param.declaredType as TypeExprNode | undefined : undefined)} ${param.name}`,
      insertText: `${param.name}: $0`,
      insertTextFormat: InsertTextFormat.Snippet,
      sortText: `0_${order}_${param.name}`,
    }));
  return { activeName: activeArg?.name, items };
}

/** What a path written so far reaches: a folder, or a module with its declaration. */
type PathTarget =
  | { kind: "folder"; path: string[] }
  | { kind: "module"; path: string[]; uri: string; decl: ModuleDeclNode };

/**
 * The path written before the segment at `offset` when that segment continues a path: after
 * `a::b::`, or, inside an import, after `import` or at an element of a `{...}` list.
 */
function pathPrefixAt(tokens: Token[], offset: number, inImport: boolean): { prefix: string[]; listElement: boolean } | undefined {
  const code = tokens.filter((token) => token.kind !== TokenKind.Comment && token.kind !== TokenKind.Eof);
  let index = lastIndexWhere(code, (token) => token.range.start.offset < offset);
  if (code[index]?.kind === TokenKind.Identifier && offset <= code[index]!.range.end.offset) {
    index--;
  }
  const first = code[index];
  const listElement = inImport && (first?.kind === TokenKind.LBrace || first?.kind === TokenKind.Comma);
  if (first?.kind !== TokenKind.DoubleColon && !listElement && !(inImport && first?.kind === TokenKind.KwImport)) {
    return undefined;
  }
  const prefix: string[] = [];
  for (;;) {
    while (code[index]?.kind === TokenKind.DoubleColon && code[index - 1]?.kind === TokenKind.Identifier) {
      prefix.unshift(code[index - 1]!.value);
      index -= 2;
    }
    if (!inImport || (code[index]?.kind !== TokenKind.LBrace && code[index]?.kind !== TokenKind.Comma)) {
      return { prefix, listElement };
    }
    // An element of a list continues the path that owns the list.
    let depth = 0;
    for (; index >= 0; index--) {
      const kind = code[index]!.kind;
      if (kind === TokenKind.RBrace) {
        depth++;
      } else if (kind === TokenKind.LBrace && depth-- === 0) {
        break;
      }
    }
    index--;
  }
}

/** The folder or module the path `segments` reaches from `offset`, starting like a path in code. */
function pathTargetAt(index: WorkspaceIndex, state: FileState, offset: number, segments: string[]): PathTarget | undefined {
  const [first, ...rest] = segments;
  if (first === undefined) {
    return undefined;
  }
  const named = reachableNamesAt(state, offset).get(first);
  let target: PathTarget | undefined = named?.kind === "folder"
    ? { kind: "folder", path: named.key?.split("::") ?? [first] }
    : named?.kind === "module" && named.decl?.kind === "ModuleDecl"
      ? { kind: "module", path: named.key?.split("::") ?? [first], uri: named.uri, decl: named.decl }
      : undefined;
  const own = target ? undefined : state.parse.program.modules.find((module) => module.name === first);
  if (own) {
    target = { kind: "module", path: [first], uri: state.uri, decl: own };
  }
  target ??= folderPathTarget(index, state.uri, [first]);
  for (const segment of rest) {
    target = target?.kind === "folder"
      ? folderPathTarget(index, state.uri, [...target.path, segment])
      : nestedModuleTarget(target, segment);
  }
  return target;
}

function folderPathTarget(index: WorkspaceIndex, uri: string, path: string[]): PathTarget | undefined {
  const found = index.resolveModulePath(path, uri);
  if (found?.kind === "folder") {
    return { kind: "folder", path };
  }
  const file = found?.kind === "file" ? index.moduleFile(path, uri) : undefined;
  const decl = file?.parse.program.modules[0];
  return file && decl ? { kind: "module", path, uri: file.uri, decl } : undefined;
}

function nestedModuleTarget(target: PathTarget | undefined, segment: string): PathTarget | undefined {
  const decl = target?.kind === "module"
    ? target.decl.body.find((node): node is ModuleDeclNode => node.kind === "ModuleDecl" && node.name === segment)
    : undefined;
  return target?.kind === "module" && decl ? { ...target, path: [...target.path, segment], decl } : undefined;
}

/**
 * Completions continuing a path: a folder's folders and module files, a module's elements and
 * nested modules (only `[[visible]]` ones from outside it), and `*` as an import list element.
 */
function pathCompletions(index: WorkspaceIndex, state: FileState, offset: number, prefix: string[], inImport: boolean, listElement: boolean): CompletionItem[] {
  if (prefix.length === 0) {
    const ownPath = index.importPathForUri(state.uri)?.join("::");
    return index.importPackageSegments([], state.uri)
      .filter((name) => name !== ownPath)
      .map((name) => pathSegmentCompletion(index, state.uri, [name], listElement));
  }
  const classSymbol = inImport ? undefined : pathClassAt(index, state, offset, prefix);
  if (classSymbol) {
    return staticMemberCompletions(index, state, offset, classSymbol);
  }
  const target = pathTargetAt(index, state, offset, prefix);
  const items: CompletionItem[] = [];
  if (target?.kind === "folder") {
    items.push(...index.importPackageSegments(target.path, state.uri).map((name) => pathSegmentCompletion(index, state.uri, [...target.path, name], listElement)));
  } else if (target?.kind === "module") {
    const inside = target.uri === state.uri && containsOffset(target.decl.range, offset);
    for (const decl of target.decl.body.filter((node) => inside || node.tags.includes("visible"))) {
      const key = [...target.path, decl.name].join("::");
      const symbol = decl.kind === "ModuleDecl" ? undefined : index.symbolLookup().byName.get(decl.name)?.find((candidate) => candidate.key === key);
      items.push(symbol && !inImport ? {
        label: decl.name,
        kind: completionKind(symbol.kind),
        detail: symbolDetail(symbol),
        documentation: symbol.documentation === undefined ? undefined : documentationMarkdown(symbol.documentation),
        sortText: `1_${decl.name}`,
        commitCharacters: symbolCompletionCommitCharacters(symbol.kind),
        ...symbolCompletionInsert(symbol, state.text, offset),
      } : {
        label: decl.name,
        kind: decl.kind === "ModuleDecl" ? CompletionItemKind.Module : completionKind(declKindName(decl)),
        detail: `${declKindName(decl)} ${key}`,
        documentation: symbol?.documentation === undefined ? undefined : documentationMarkdown(symbol.documentation),
        sortText: `1_${decl.name}`,
        commitCharacters: decl.kind === "ModuleDecl" ? [":"] : undefined,
      });
    }
  }
  if (inImport && listElement && target) {
    items.unshift({
      label: "*",
      kind: CompletionItemKind.Module,
      detail: target.kind === "folder" ? "Wildcard import all modules in package" : "Wildcard import all public elements of module",
      commitCharacters: ["}"],
      sortText: "0_*",
    });
  }
  return items;
}

/** The class a written path such as `Counter` or `geo::Point` names, where `::` then reaches its static members. */
function pathClassAt(index: WorkspaceIndex, state: FileState, offset: number, prefix: string[]): VelaSymbol | undefined {
  const name = prefix.at(-1)!;
  if (prefix.length === 1) {
    const named = reachableNamesAt(state, offset).get(name);
    return named?.kind === "class" ? named : undefined;
  }
  const owner = pathTargetAt(index, state, offset, prefix.slice(0, -1));
  const key = owner?.kind === "module" ? [...owner.path, name].join("::") : undefined;
  return key === undefined ? undefined : index.symbolLookup().byName.get(name)?.find((candidate) => candidate.kind === "class" && candidate.key === key);
}

/** After `Class::`: the static members of the class and of its ancestors that code at `offset` may use. */
function staticMemberCompletions(index: WorkspaceIndex, state: FileState, offset: number, classSymbol: VelaSymbol): CompletionItem[] {
  const seen = new Set<string>();
  const items: CompletionItem[] = [];
  for (const cls of classHierarchySymbolsForSymbol(index, classSymbol, new RequestLookups())) {
    for (const member of classMembers(index, cls)) {
      if ((member.kind !== "field" && member.kind !== "method") || !isStaticMember(member) || seen.has(member.name) || !memberAccessibleAt(state, offset, member)) {
        continue;
      }
      seen.add(member.name);
      const documentation = member.documentation === undefined ? undefined : documentationMarkdown(member.documentation);
      items.push(member.kind === "field"
        ? { label: member.name, kind: CompletionItemKind.Field, detail: symbolDetail(member), documentation, sortText: `1_${member.name}` }
        : { label: member.name, kind: CompletionItemKind.Method, detail: symbolDetail(member), documentation, sortText: `2_${member.name}`, ...symbolCompletionInsert(member, state.text, offset) });
    }
  }
  return items;
}

function pathSegmentCompletion(index: WorkspaceIndex, uri: string, path: string[], listElement: boolean): CompletionItem {
  const label = path.at(-1)!;
  const module = index.resolveModulePath(path, uri)?.kind === "file";
  return {
    label,
    kind: CompletionItemKind.Module,
    detail: module ? "Vela import module" : "Vela import package segment",
    documentation: documentationMarkdown(module
      ? "Module file available from the workspace or bundled stdlib."
      : "Package segment available from the workspace or bundled stdlib."),
    sortText: `1_${label}`,
    commitCharacters: module && listElement ? [",", "}"] : [":"],
  };
}

function declKindName(decl: DeclNode): string {
  switch (decl.kind) {
    case "ModuleDecl": return "module";
    case "ClassDecl": return "class";
    case "TypeDecl": return "type";
    case "AliasDecl": return "alias";
    case "FunctionDecl": return "function";
    case "VarDecl": return "global";
    case "PrimitiveDecl": return "primitive";
  }
}

function lastIndexWhere<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index]!)) {
      return index;
    }
  }
  return -1;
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
    case "typeParam":
      return CompletionItemKind.TypeParameter;
    case "primitive":
      return CompletionItemKind.Struct;
    case "param":
      return CompletionItemKind.Variable;
    default:
      return CompletionItemKind.Variable;
  }
}

/**
 * Functions and methods complete as a call snippet with one placeholder per parameter, and a generic
 * type as `Name<T>` with one placeholder per type parameter. When the parentheses or angle brackets
 * already follow the completed name (`obj.Me|thod(x)`), only the name is inserted so editing never
 * doubles them. Callables carry no commit characters: committing with `(` would type a second one.
 */
function symbolCompletionInsert(symbol: VelaSymbol, text: string, offset: number): Pick<CompletionItem, "insertText" | "insertTextFormat"> {
  const generics = genericParamsOf(symbol);
  if ((symbol.kind === "primitive" || symbol.kind === "class") && generics.length > 0 && !/^\w*\s*</.test(text.slice(offset))) {
    return { insertText: `${symbol.name}<${generics.map((param, position) => `\${${position + 1}:${param.name}}`).join(", ")}>`, insertTextFormat: InsertTextFormat.Snippet };
  }
  if ((symbol.kind !== "function" && symbol.kind !== "method") || /^\w*\s*\(/.test(text.slice(offset))) {
    return {};
  }
  // Type arguments are positional: those up to the last one no parameter lets the call infer are written.
  const inferred = new Set((symbol.params ?? []).flatMap((param) => typeParamNames(param.type)));
  let writtenCount = 0;
  generics.forEach((param, position) => {
    if (!inferred.has(param.name)) {
      writtenCount = position + 1;
    }
  });
  const written = generics.slice(0, writtenCount);
  let slot = 0;
  const typeArgs = written.length > 0 ? `<${written.map((param) => `\${${++slot}:${param.name}}`).join(", ")}>` : "";
  const params = (symbol.params ?? []).map((param) => `\${${++slot}:${param.name}}`);
  if (symbol.decl?.kind === "FunctionDecl" && symbol.decl.variadic) {
    params.push(`$${++slot}`);
  }
  return { insertText: `${symbol.name}${typeArgs}(${params.join(", ")})`, insertTextFormat: InsertTextFormat.Snippet };
}

/** The type parameters a type mentions. */
function typeParamNames(type: VelaType): string[] {
  switch (type.kind) {
    case "typeParam":
      return [type.name];
    case "ptr":
    case "ref":
      return typeParamNames(type.inner);
    case "class":
      return type.args.flatMap(typeParamNames);
    default:
      return [];
  }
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
  if (symbol.kind === "module" || symbol.kind === "folder") {
    // The full path tells apart same-named modules and folders.
    return `${symbol.kind} ${symbol.key ?? symbol.name}`;
  }
  if (symbol.kind === "function" || symbol.kind === "method") {
    return `${sourceTypeToString(symbol.returnType ?? symbol.type, symbol.declaredType)} ${symbol.name}(${parameterList(symbol, (param) => `${sourceTypeToString(param.type, param.declaredType)} ${param.name}`)})`;
  }
  if (symbol.kind === "primitive") {
    // Its declaration as the prelude writes it: the compiler supplies the representation.
    const params = genericParamsOf(symbol).map((param) => param.bound ? `${param.name} : ${typeExprText(param.bound)}` : param.name);
    return `primitive ${symbol.name}${params.length > 0 ? `<${params.join(", ")}>` : ""}`;
  }
  return `${symbol.kind} ${symbol.name}: ${sourceTypeToString(symbol.type, symbol.declaredType)}`;
}

/** Hover Markdown; the code fence names the registered language id `vela` so clients highlight it. */
function symbolMarkdown(index: WorkspaceIndex, symbol: VelaSymbol, lookups: RequestLookups): string {
  const docs = symbol.documentation ? `\n\n${symbol.documentation}` : "";
  if (symbol.kind === "class" && symbol.type.kind === "class") {
    // The parent as written: the implicit Storeable root goes without saying, like Java's Object.
    const declared = symbol.decl?.kind === "ClassDecl" ? symbol.decl.parent : undefined;
    const parent = declared ? ` : ${typeExprText(declared)}` : "";
    const copyable = symbol.type.destructible ? "not copyable" : "copyable";
    const lines = [`class ${symbol.type.name}${parent} // size ${symbol.type.size}, ${copyable}`];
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

function symbolHoverMarkdown(index: WorkspaceIndex, symbols: VelaSymbol[], lookups: RequestLookups, substitution = new Map<string, VelaType>()): string {
  return symbols.map((symbol) => {
    const owner = symbols.length > 1 && symbol.className ? `**${symbol.className}.${symbol.name}**\n\n` : "";
    if ((symbol.kind === "method" || symbol.kind === "field" || symbol.kind === "function") && substitution.size > 0) {
      return `${owner}\`\`\`vela\n${memberDetail(symbol, substitution)}\n\`\`\`${symbol.documentation ? `\n\n${symbol.documentation}` : ""}`;
    }
    return `${owner}${symbolMarkdown(index, symbol, lookups)}`;
  }).join("\n\n---\n\n");
}

/** The substitution of the member or generic function named at `offset`: its receiver's type arguments, or its call's. */
function substitutionAt(index: WorkspaceIndex, state: FileState, offset: number, lookups: RequestLookups): Map<string, VelaType> {
  const access = allNodes(state.parse.program, (node) => containsOffset(node.range, offset))
    .find((node): node is MethodCallExprNode | FieldAccessExprNode | CallExprNode =>
      (node.kind === "MethodCallExpr" && containsOffset((node as MethodCallExprNode).methodRange, offset))
      || (node.kind === "FieldAccessExpr" && containsOffset((node as FieldAccessExprNode).fieldRange, offset))
      || (node.kind === "CallExpr" && containsOffset(calleeNameRange(node as CallExprNode), offset)));
  if (access?.kind === "CallExpr") {
    const symbol = calledSymbol(index, state, access, lookups);
    return symbol ? callSubstitution(index, state, access, symbol, lookups) : new Map();
  }
  const receiver = receiverClass(access?.obj.inferredType);
  return receiver ? instanceSubstitution(classSymbolForResolvedType(index, state, receiver, lookups), receiver) : new Map();
}

function calleeNameRange(call: CallExprNode): VelaRange {
  return call.callee.segmentRanges.at(-1) ?? call.callee.range;
}

/** The types a called function's signature has at the call: its type arguments, or its receiver's for a method. */
function callSubstitution(index: WorkspaceIndex, state: FileState, call: CallExprNode | MethodCallExprNode, symbol: VelaSymbol, lookups: RequestLookups): Map<string, VelaType> {
  if (call.kind === "MethodCallExpr") {
    const receiver = receiverClass(call.obj.inferredType);
    return receiver ? instanceSubstitution(classSymbolForResolvedType(index, state, receiver, lookups), receiver) : new Map();
  }
  const substitution = new Map<string, VelaType>();
  genericParamsOf(symbol).forEach((param, position) => {
    const argument = call.inferredTypeArgs?.[position];
    if (argument && symbol.key !== undefined) {
      substitution.set(`${symbol.key}.${param.name}`, argument);
    }
  });
  return substitution;
}

/** The type parameters of a generic function, class or primitive. */
function genericParamsOf(symbol: VelaSymbol): GenericParamNode[] {
  const decl = symbol.decl;
  return decl?.kind === "FunctionDecl" || decl?.kind === "ClassDecl" || decl?.kind === "PrimitiveDecl" ? decl.genericParams : [];
}

/** `<U16>` after a generic function's name, its type arguments where the substitution knows them. */
function typeArgumentsText(symbol: VelaSymbol, substitution: Map<string, VelaType>): string {
  const params = genericParamsOf(symbol);
  if (params.length === 0) {
    return "";
  }
  return `<${params.map((param) => {
    const argument = substitution.get(`${symbol.key}.${param.name}`);
    return argument ? typeToString(argument) : param.name;
  }).join(", ")}>`;
}

function isSymbolHoverToken(token: Token): boolean {
  return token.kind === TokenKind.Identifier || token.kind === TokenKind.KwOnAlloc || token.kind === TokenKind.KwOnFree;
}

function expressionTypeAtOffset(state: FileState, offset: number): { range: VelaRange; type: VelaType } | undefined {
  return state.analysis.expressionTypes
    .filter((item) => item.range.uri === state.uri && containsOffset(item.range, offset))
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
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
    case "typeParam":
      return SymbolKind.TypeParameter;
    case "primitive":
      return SymbolKind.Struct;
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
  if (node.kind === "ModuleDecl") {
    return moduleSymbol(node);
  }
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
    name: node.name,
    kind: node.kind === "AliasDecl" ? SymbolKind.TypeParameter : SymbolKind.Variable,
    range: lspRange(node.range),
    selectionRange: lspRange(node.nameRange),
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
  namedArgumentTokens: Set<Token>;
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
  const namedArgumentTokens = new Set<Token>();
  const markTags = (ranges: VelaRange[]) => {
    for (const range of ranges) {
      for (const token of tokensStartingIn(range)) {
        if (isKnownTagName(token.value)) tagNameTokens.add(token);
      }
    }
  };
  for (const node of allNodes(state.parse.program)) {
    if (node.kind === "ImportDecl") {
      // Import segments are namespaces unless they name an element; a stdlib path is the default library.
      for (const item of (node as ImportDeclNode).items) {
        for (const token of item.pathRanges.flatMap(tokensStartingIn)) {
          const symbol = symbolByToken.get(token);
          if (!symbol || symbol.kind === "module" || symbol.kind === "folder") {
            importPathTokens.set(token, item.path[0] === "stdlib");
          }
        }
      }
    } else if (TAGGED_DECL_KINDS.has(node.kind)) {
      markTags((node as DeclNode).tagRanges);
    } else if (node.kind === "AsmBinding") {
      const binding = node as AsmBindingNode;
      markTags(binding.tagRanges);
      for (const token of tokensStartingIn(binding.registerRange)) {
        if (ASM_REGISTER_NAMES.includes(token.value as (typeof ASM_REGISTER_NAMES)[number])) asmRegisterBindingTokens.add(token);
      }
    } else if (node.kind === "Argument" && (node as ArgumentNode).nameRange) {
      tokensStartingIn((node as ArgumentNode).nameRange!).forEach((token) => namedArgumentTokens.add(token));
    } else if (node.kind === "AsmBlock") {
      const body = asmBodyFor(tokens, node as AsmBlockNode);
      if (!body) continue;
      body.tokens.forEach((token, position) => asmBodyByToken.set(token, { body, position }));
    }
  }
  return { state, symbolByToken, importPathTokens, asmRegisterBindingTokens, asmBodyByToken, tagNameTokens, namedArgumentTokens };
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
  if (symbol?.kind === "module" || symbol?.kind === "folder") return SemanticTokenTypes.namespace;
  if (symbol?.kind === "alias" || symbol?.kind === "primitive") return SemanticTokenTypes.type;
  if (symbol?.kind === "typeParam") return SemanticTokenTypes.typeParameter;
  if (symbol?.kind === "class") return SemanticTokenTypes.class;
  if (symbol?.kind === "type") return SemanticTokenTypes.interface;
  if (symbol?.kind === "function") return SemanticTokenTypes.function;
  if (symbol?.kind === "method") return SemanticTokenTypes.method;
  if (symbol?.kind === "field") return SemanticTokenTypes.property;
  if (symbol?.kind === "param") return SemanticTokenTypes.parameter;
  if (!symbol && ctx.namedArgumentTokens.has(token)) return SemanticTokenTypes.parameter;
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
    if (["function", "global"].includes(symbol.kind)) {
      mask |= 1 << semanticTokenModifiers.indexOf(SemanticTokenModifiers.static);
    }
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
  genericAngles = new Set<number>(),
  initialIndent = 0,
  indentUnit = "    ",
  imports: ImportDeclNode[] = [],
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
  const importsByStart = new Map(imports.map((imp) => [imp.range.start.offset, imp]));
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
    const imp = importsByStart.get(token.range.start.offset);
    if (imp) {
      if (!lineStart) {
        newline();
      }
      importStatementLines(importShape(imp.tree), indentUnit.length * indent, indentUnit.length).forEach((line, at) => {
        if (at > 0) {
          newline();
        }
        write(`${indentUnit.repeat(line.depth)}${line.text}`);
      });
      while (index + 1 < filteredTokens.length && filteredTokens[index + 1]!.range.start.offset < imp.range.end.offset) {
        index++;
      }
      previous = filteredTokens[index];
      const next = filteredTokens[index + 1];
      if (!(next?.kind === TokenKind.Comment && next.range.start.line === previous!.range.end.line)) {
        newline();
      }
      continue;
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
      const next = filteredTokens[index + 1];
      // A declaration's tags written on the line above it stay there.
      if (parenDepth === 0 && next && next.range.start.line > token.range.end.line) {
        newline();
      }
      previous = token;
      continue;
    }
    if (token.kind === TokenKind.Lt && genericAngles.has(token.range.start.offset)) {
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

/** Offsets of the `<` opening each type-argument and type-parameter list: `Array<P>`, `Init<P>(`, `class Box<T>`. */
function genericAngleOffsets(nodes: BaseNode[], tokens: Token[]): Set<number> {
  const offsets = new Set<number>();
  const angleAfter = (offset: number) => {
    const token = tokens[tokenIndexAtOrAfter(tokens, offset)];
    if (token?.kind === TokenKind.Lt) {
      offsets.add(token.range.start.offset);
    }
  };
  for (const node of nodes) {
    if (node.kind === "NamedType" && (node as NamedTypeNode).args.length > 0) {
      angleAfter((node as NamedTypeNode).nameRange.end.offset);
    } else if (node.kind === "CallExpr" && (node as CallExprNode).typeArgs.length > 0) {
      angleAfter((node as CallExprNode).callee.nameRange.end.offset);
    } else if (node.kind === "IdentifierExpr") {
      const identifier = node as IdentifierExprNode;
      for (const segment of identifier.segmentArgs.keys()) {
        const range = identifier.segmentRanges[segment];
        if (range) angleAfter(range.end.offset);
      }
    } else if ((node.kind === "ClassDecl" || node.kind === "FunctionDecl" || node.kind === "PrimitiveDecl")
      && (node as ClassDeclNode | FunctionDeclNode | PrimitiveDeclNode).genericParams.length > 0) {
      angleAfter((node as ClassDeclNode | FunctionDeclNode | PrimitiveDeclNode).nameRange.end.offset);
    }
  }
  return offsets;
}

function organizeImportsAction(state: FileState): CodeAction | undefined {
  const edits: TextEdit[] = [];
  for (const module of fileModules(state)) {
    const imports = module.imports;
    const sorted = imports.map((imp) => sortImportTree(importShape(imp.tree)))
      .sort((left, right) => printImportTree(left).localeCompare(printImportTree(right)));
    if (imports.every((imp, index) => printImportTree(importShape(imp.tree)) === printImportTree(sorted[index]!))) {
      continue;
    }
    edits.push(...sorted.map((shape, index) => importReplaceEdit(state, imports[index]!, [shape])));
  }
  return edits.length > 0 ? CodeAction.create("Sort imports", { changes: { [state.uri]: edits } }, CodeActionKind.SourceOrganizeImports) : undefined;
}

/** Rewrites between a `*` import and the list of every name it imports. */
function importRefactorActions(index: WorkspaceIndex, state: FileState): CodeAction[] {
  const actions: CodeAction[] = [];
  for (const module of fileModules(state)) {
    const bound = boundNames(module);
    for (const imp of module.imports) {
      const shape = importShape(imp.tree);
      const [expanded] = expandWildcards(index, state.uri, shape, [], bound);
      if (expanded !== shape) {
        actions.push(CodeAction.create(
          `Expand wildcard import ${printImportTree(shape)}`,
          { changes: { [state.uri]: [importReplaceEdit(state, imp, [expanded!])] } },
          CodeActionKind.RefactorRewrite,
        ));
      }
      const collapsed = mapImportLists(shape, [], (path, list) => {
        const names = list.every((child) => child.segments.length === 1 && !child.glob && !child.list) ? globNames(index, state.uri, path) : undefined;
        return names?.length && sameStringSet(list.map((child) => child.segments[0]!), names) ? [{ segments: [], glob: true }] : list;
      });
      if (collapsed !== shape) {
        actions.push(CodeAction.create(
          `Convert import list to wildcard ${printImportTree(collapsed)}`,
          { changes: { [state.uri]: [importReplaceEdit(state, imp, [collapsed])] } },
          CodeActionKind.RefactorRewrite,
        ));
      }
    }
  }
  return actions;
}

/**
 * `shape` with each `*` replaced by the names it brings, as one or more trees; `[shape]` when no
 * `*` changes. A name in `bound` is left out: the module declares or explicitly imports it already,
 * so importing it again would be an error.
 */
function expandWildcards(index: WorkspaceIndex, uri: string, shape: ImportShape, prefix: string[], bound: Set<string>): ImportShape[] {
  const path = [...prefix, ...shape.segments];
  if (shape.list) {
    const list = shape.list.flatMap((child) => expandWildcards(index, uri, child, path, bound));
    return [list.length === shape.list.length && list.every((child, position) => child === shape.list![position]) ? shape : { ...shape, list }];
  }
  const names = shape.glob ? globNames(index, uri, path)?.filter((name) => !bound.has(name)) : undefined;
  if (!names?.length) {
    return [shape];
  }
  const leaves = names.map((name) => ({ segments: [name], glob: false }));
  // A bare `*` inside braces becomes the names; `path::*` becomes `path::{names}`.
  return shape.segments.length === 0 ? leaves : [{ segments: shape.segments, glob: false, list: leaves }];
}

/** The names a module binds by declaration or by an explicit (not `*`) import. */
function boundNames(module: ModuleDeclNode): Set<string> {
  return new Set([
    ...module.body.map((decl) => decl.name),
    ...module.imports.flatMap((imp) => imp.items.filter((item) => !item.glob).map((item) => item.path.at(-1)!)),
  ]);
}

/** The tree with each list replaced by `map(path of its owner, list)`; the tree itself when none changes. */
function mapImportLists(shape: ImportShape, prefix: string[], map: (path: string[], list: ImportShape[]) => ImportShape[]): ImportShape {
  if (!shape.list) {
    return shape;
  }
  const path = [...prefix, ...shape.segments];
  const children = shape.list.map((child) => mapImportLists(child, path, map));
  const list = map(path, children);
  return list === children && children.every((child, index) => child === shape.list![index]) ? shape : { ...shape, list };
}

/** The names `path::*` imports: a folder's modules, or a module file's `[[visible]]` elements. */
function globNames(index: WorkspaceIndex, uri: string, path: string[]): string[] | undefined {
  const found = path.length > 0 ? index.resolveModulePath(path, uri) : undefined;
  if (found?.kind === "folder") {
    return index.folderModules(path, uri);
  }
  const module = found?.kind === "file" ? index.moduleFile(path, uri)?.parse.program.modules[0] : undefined;
  return module?.body.filter((decl) => decl.tags.includes("visible")).map((decl) => decl.name).sort();
}

/** Each import's leaves moved by `renames`, in place where the path before them stays, else merged into another import. */
function importRenameEditsForState(state: FileState, renames: { oldPath: string[]; newPath: string[] }[]): TextEdit[] {
  const edits: TextEdit[] = [];
  for (const module of fileModules(state)) {
    const shapes = new Map(module.imports.map((imp) => [imp, [importShape(imp.tree)]]));
    const changed = new Set<ImportDeclNode>();
    for (const imp of module.imports) {
      let shape: ImportShape | undefined = shapes.get(imp)![0]!;
      const moved: ImportLeaf[] = [];
      for (const rename of renames) {
        const result: { shape: ImportShape | undefined; moved: ImportLeaf[] } = shape ? renameImportPath(shape, rename.oldPath, rename.newPath) : { shape, moved: [] };
        if (result.moved.length > 0 || (result.shape && shape ? printImportTree(result.shape) !== printImportTree(shape) : result.shape !== shape)) {
          changed.add(imp);
        }
        shape = result.shape;
        moved.push(...result.moved);
      }
      const statements = shape ? [shape] : [];
      shapes.set(imp, statements);
      for (const leaf of moved) {
        if (leaf.glob) {
          statements.push({ segments: leaf.path, glob: true });
          continue;
        }
        const target = module.imports.find((other) => other !== imp && mergeInto(shapes.get(other)!, leaf.path));
        if (target) {
          changed.add(target);
        } else if (!mergeInto(statements, leaf.path)) {
          statements.push(importShapeFor(leaf.path));
        }
      }
    }
    for (const imp of changed) {
      edits.push(importReplaceEdit(state, imp, shapes.get(imp)!));
    }
  }
  return edits;
}

/** Merge `path` into the first of `statements` taking it, in place; false when none does. */
function mergeInto(statements: ImportShape[], path: string[]): boolean {
  for (let index = 0; index < statements.length; index++) {
    const merged = addImportPath(statements[index]!, path);
    if (merged) {
      statements[index] = merged;
      return true;
    }
  }
  return false;
}

function sameStringSet(left: string[], right: string[]): boolean {
  const normalizedLeft = [...new Set(left)].sort();
  const normalizedRight = [...new Set(right)].sort();
  return normalizedLeft.length === normalizedRight.length && normalizedLeft.every((item, index) => item === normalizedRight[index]);
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/**
 * One action per import leaf whose name the module's code never uses: an element or module it
 * names, or with `*`, any element of the module or module of the folder it covers.
 */
const IMPORT_WARNING_TITLES: Record<string, string> = {
  "vela.import.unused": "unused",
  "vela.import.duplicate": "duplicate",
  "vela.import.redundant": "redundant",
};

/** Removal of each import item the analysis warns about, by the location its warning names. */
function unusedImportActions(state: FileState): CodeAction[] {
  const actions: CodeAction[] = [];
  const warnings = state.analysis.diagnostics.filter((diagnostic) => diagnostic.code in IMPORT_WARNING_TITLES && diagnostic.range.uri === state.uri);
  for (const imp of fileImports(state)) {
    const shape = importShape(imp.tree);
    imp.items.forEach((item, position) => {
      const location = item.glob ? item.tree.globRange ?? item.range : item.pathRanges.at(-1) ?? item.range;
      const warning = warnings.find((candidate) => candidate.range.start.offset === location.start.offset);
      if (!warning) {
        return;
      }
      let leaf = -1;
      const kept = removeImportLeaves(shape, () => ++leaf === position);
      const what = IMPORT_WARNING_TITLES[warning.code]!;
      const title = item.glob
        ? `Remove ${what} import ${kept ? `${item.path.join("::")}::*` : printImportTree(shape)}`
        : `Remove ${what} import '${item.path.at(-1)}'`;
      const action = CodeAction.create(title, { changes: { [state.uri]: [importReplaceEdit(state, imp, kept ? [kept] : [])] } }, CodeActionKind.SourceOrganizeImports);
      action.diagnostics = [toLspDiagnostic(warning)];
      actions.push(action);
    });
  }
  return actions;
}

/** The module declarations of the file, nested ones included, outermost first. */
function fileModules(state: FileState): ModuleDeclNode[] {
  return allNodes(state.parse.program).filter((node): node is ModuleDeclNode => node.kind === "ModuleDecl");
}

function fileImports(state: FileState): ImportDeclNode[] {
  return fileModules(state).flatMap((module) => module.imports);
}

/** `statements` in place of `imp`, its line removed when none remains. */
function importReplaceEdit(state: FileState, imp: ImportDeclNode, statements: ImportShape[]): TextEdit {
  if (statements.length === 0) {
    return TextEdit.replace(lspRange(importLineRange(state, imp)), "");
  }
  const indent = state.text.slice(lineStartOffset(state.text, imp.range.start.offset), imp.range.start.offset);
  return TextEdit.replace(lspRange(imp.range), importStatementsText(state, indent, statements).slice(indent.length));
}

/** `import` statements written at `indent`, each on one line when it fits. */
function importStatementsText(state: FileState, indent: string, statements: ImportShape[]): string {
  return statements
    .flatMap((shape) => importStatementLines(shape, indent.length, IMPORT_INDENT.length)
      .map((line) => `${indent}${IMPORT_INDENT.repeat(line.depth)}${line.text}`))
    .join(sourceEol(state.text));
}

/**
 * The edit importing element or module `path` into `module`: merged into the import sharing the
 * longest path prefix with it, else a new `import` statement; undefined when one imports it.
 */
function importPathEdit(state: FileState, module: ModuleDeclNode | undefined, path: string[]): TextEdit | undefined {
  if (!module) {
    return undefined;
  }
  const candidates = module.imports
    .map((imp) => ({ imp, shape: importShape(imp.tree) }))
    .map(({ imp, shape }) => ({ imp, shape, shared: Math.max(0, ...importLeaves(shape).map((leaf) => sharedPrefixLength(leaf.path, path))) }))
    .filter(({ shared }) => shared > 0)
    .sort((left, right) => right.shared - left.shared);
  for (const { imp, shape } of candidates) {
    const merged = addImportPath(shape, path);
    if (merged === shape) {
      return undefined;
    }
    if (merged) {
      return importReplaceEdit(state, imp, [merged]);
    }
  }
  const lastImport = module.imports.at(-1);
  const indent = lastImport
    ? state.text.slice(lineStartOffset(state.text, lastImport.range.start.offset), lastImport.range.start.offset)
    : `${/^[ \t]*/u.exec(state.text.slice(lineStartOffset(state.text, module.nameRange.start.offset)))![0]}${IMPORT_INDENT}`;
  return TextEdit.insert(importInsertPosition(module), `${importStatementsText(state, indent, [importShapeFor(path)])}${sourceEol(state.text)}`);
}

function sharedPrefixLength(left: string[], right: string[]): number {
  let shared = 0;
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) {
    shared++;
  }
  return shared;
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
  for (const cls of allNodes(state.parse.program).filter((node): node is ClassDeclNode => node.kind === "ClassDecl").filter((node) => node.parent !== undefined)) {
    const classSymbol = classSymbolForDecl(state, cls);
    const parent = classSymbol ? parentSymbolFor(index, classSymbol, lookups) : undefined;
    if (parent?.kind !== "class") {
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
  if (!symbol || symbol.generated || symbol.defaultLibrary) {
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

/** One quick fix per module file declaring a `[[visible]]` element `name`, importing `module::{name}`. */
function missingImportActions(index: WorkspaceIndex, state: FileState, name: string, diagnostic: Diagnostic): CodeAction[] {
  const module = moduleForRange(state, diagnostic.range);
  return index.importableElements(name, state.uri).flatMap((modulePath) => {
    const edit = importPathEdit(state, module, [...modulePath, name]);
    if (!edit) {
      return [];
    }
    const action = CodeAction.create(`Import '${name}' from ${modulePath.join("::")}`, { changes: { [state.uri]: [edit] } }, CodeActionKind.QuickFix);
    action.diagnostics = [diagnostic];
    return [action];
  });
}

/** An argument name the callee lacks, renamed to the parameter the error suggests. */
function fixArgumentNameAction(state: FileState, diagnostic: Diagnostic): CodeAction | undefined {
  const expected = /did you mean '([^']+)'\?/.exec(diagnosticMessage(diagnostic.message))?.[1];
  if (!expected) {
    return undefined;
  }
  const action = CodeAction.create(`Rename argument to '${expected}'`, { changes: { [state.uri]: [TextEdit.replace(diagnostic.range, expected)] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

/** A positional argument after a named one: the positional ones first, then the named ones in parameter order. */
function reorderArgumentsAction(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction | undefined {
  const offset = lspPositionToOffset(state.text, diagnostic.range.start);
  const call = callableNodes(state.parse.program)
    .filter((node) => node.args.some((arg) => containsOffset(arg.value.range, offset)))
    .sort((left, right) => rangeLength(left.range) - rangeLength(right.range))[0];
  const params = call ? callParameters(index, state, call, lookups) : undefined;
  if (!call || !params) {
    return undefined;
  }
  const order = (arg: ArgumentNode) => arg.name === undefined ? -1 : params.findIndex((param) => param.name === arg.name);
  if (call.args.some((arg) => arg.name !== undefined && order(arg) < 0)) {
    return undefined;
  }
  const texts = new Map<ArgumentNode, string>();
  for (const arg of call.args) {
    const text = state.text.slice((arg.nameRange ?? arg.value.range).start.offset, arg.value.range.end.offset);
    if (/[\r\n]/u.test(text)) {
      return undefined;
    }
    texts.set(arg, text);
  }
  const sorted = [...call.args.filter((arg) => arg.name === undefined), ...call.args.filter((arg) => arg.name !== undefined).sort((left, right) => order(left) - order(right))];
  const first = call.args[0]!;
  const last = call.args.at(-1)!;
  const range = rangeBetween(state.text, state.uri, (first.nameRange ?? first.value.range).start.offset, last.value.range.end.offset);
  const action = CodeAction.create("Reorder arguments: positional ones first", { changes: { [state.uri]: [TextEdit.replace(lspRange(range), sorted.map((arg) => texts.get(arg)).join(", "))] } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
}

function missingReturnActions(state: FileState, diagnostic: Diagnostic): CodeAction[] {
  const offset = lspPositionToOffset(state.text, diagnostic.range.start);
  const fn = functionAtOffset(state, offset);
  if (!fn || fn.isSkeleton || !fn.returnType || typeExprText(fn.returnType) === "U0") {
    return [];
  }
  const returnType = fn.returnType;
  const returnEdit = TextEdit.insert(functionBodyInsertPosition(state, fn), missingReturnText(state, fn));
  const addReturn = CodeAction.create("Add missing return statement", { changes: { [state.uri]: [returnEdit] } }, CodeActionKind.QuickFix);
  addReturn.diagnostics = [diagnostic];

  const changeReturn = CodeAction.create("Change return type to U0", { changes: { [state.uri]: [TextEdit.replace(lspRange(returnType.range), "U0")] } }, CodeActionKind.QuickFix);
  changeReturn.diagnostics = [diagnostic];
  return [addReturn, changeReturn];
}

/**
 * The fixes of the by-value object model (PROMPT 3.10), each rewriting to the form the error names:
 * `&t` to `t.Pointer()`, `*p` to `p[0]`, `SizeOf(P)` to `SizeOf<P>()`, a `Free` of an object in a
 * variable removed, and an object initialised from another type through `Ref` or `Init<Ptr<P>>`.
 */
function objectModelActions(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction[] {
  const start = lspPositionToOffset(state.text, diagnostic.range.start);
  const end = lspPositionToOffset(state.text, diagnostic.range.end);
  const at = (range: VelaRange) => range.start.offset === start && range.end.offset === end;
  const textOf = (range: VelaRange) => state.text.slice(range.start.offset, range.end.offset);
  const fix = (title: string, edits: TextEdit[]) => {
    const action = CodeAction.create(title, { changes: { [state.uri]: edits } }, CodeActionKind.QuickFix);
    action.diagnostics = [diagnostic];
    return [action];
  };
  const nodes = () => allNodes(state.parse.program);
  switch (diagnostic.code) {
    case "vela.sem.addressOfObject":
    case "vela.sem.derefObject": {
      const pointer = nodes().find((node): node is AddressOfExprNode | DerefExprNode => (node.kind === "AddressOfExpr" || node.kind === "DerefExpr") && at(node.range));
      if (!pointer) {
        return [];
      }
      const operand = postfixOperandText(pointer.operand, textOf(pointer.operand.range));
      const replacement = pointer.kind === "AddressOfExpr" ? `${operand}.Pointer()` : `${operand}[0]`;
      return fix(`Use ${replacement}`, [TextEdit.replace(diagnostic.range, replacement)]);
    }
    case "vela.sem.sizeOfArguments": {
      const call = nodes().find((node): node is CallExprNode => node.kind === "CallExpr" && at(node.range));
      const [argument] = call?.args ?? [];
      if (!call || call.args.length !== 1 || call.typeArgs.length > 0 || argument!.name !== undefined) {
        return [];
      }
      const replacement = `${textOf(call.callee.range)}<${textOf(argument!.value.range)}>()`;
      return fix(`Use ${replacement}`, [TextEdit.replace(diagnostic.range, replacement)]);
    }
    case "vela.sem.freeObject": {
      // The error is on the argument; the statement `Free(t);` goes, as the object needs no Free.
      const statement = nodes().find((node): node is ExprStmtNode => {
        const expr = node.kind === "ExprStmt" ? (node as ExprStmtNode).expr : undefined;
        return expr?.kind === "CallExpr" && (expr as CallExprNode).args.length === 1 && at((expr as CallExprNode).args[0]!.value.range);
      });
      if (!statement) {
        return [];
      }
      return fix(`Remove: ${textOf((statement.expr as CallExprNode).args[0]!.value.range)} is destroyed at the end of its scope`,
        [TextEdit.del(statementRemovalRange(state.text, statement.range))]);
    }
    case "vela.sem.incompatibleInitializer": {
      const decl = nodes().find((node): node is VarDeclNode => node.kind === "VarDecl" && (node as VarDeclNode).initializer !== undefined
        && at((node as VarDeclNode).initializer!.range));
      const initializer = decl?.initializer;
      if (!decl || !initializer) {
        return [];
      }
      const declared = textOf(decl.typeExpr.range);
      // The compiler's text, without the hint the editor appends on the next line.
      const message = diagnosticMessage(diagnostic.message).split("\n")[0]!;
      if (message.includes("objects are copied only between the same class")) {
        const reference = `${postfixOperandText(initializer, textOf(initializer.range))}.Reference()`;
        return fix(`Use Ref<${declared}> and ${reference}`, [
          TextEdit.replace(lspRange(decl.typeExpr.range), `Ref<${declared}>`),
          TextEdit.replace(diagnostic.range, reference),
        ]);
      }
      // `Ptr<P> q = Init<P>(...)`: the object by value, or the object on the heap.
      const [built] = initializer.kind === "CallExpr" ? initializer.typeArgs : [];
      const object = initializer.inferredType ? typeToString(initializer.inferredType) : undefined;
      if (!built || initializer.kind !== "CallExpr" || calledSymbol(index, state, initializer, lookups)?.key !== INIT_KEY
        || message !== `cannot initialise Ptr<${object}> from ${object}`) {
        return [];
      }
      const written = textOf(built.range);
      return [
        ...fix(`Change type to ${written}`, [TextEdit.replace(lspRange(decl.typeExpr.range), written)]),
        ...fix(`Allocate on the heap with Init<Ptr<${written}>>`, [TextEdit.replace(lspRange(built.range), `Ptr<${written}>`)]),
      ];
    }
    default:
      return [];
  }
}

/** An expression as the receiver of `.` or `[...]`: parenthesized unless it already binds that tightly. */
function postfixOperandText(expr: ExprNode, text: string): string {
  const tight = ["IdentifierExpr", "FieldAccessExpr", "MethodCallExpr", "CallExpr", "IndexExpr"].includes(expr.kind);
  return tight ? text : `(${text})`;
}

/** A statement's range to delete: with its whole line when nothing else is written on it. */
function statementRemovalRange(text: string, range: VelaRange): Range {
  const lineStart = text.lastIndexOf("\n", range.start.offset - 1) + 1;
  const newline = text.indexOf("\n", range.end.offset);
  const lineEnd = newline < 0 ? text.length : newline;
  const alone = text.slice(lineStart, range.start.offset).trim() === "" && text.slice(range.end.offset, lineEnd).trim() === "";
  const from = alone ? lineStart : range.start.offset;
  const to = alone ? Math.min(text.length, lineEnd + 1) : range.end.offset + (/^[ \t]*/u.exec(text.slice(range.end.offset))?.[0].length ?? 0);
  return { start: lspPosition(offsetToVelaPosition(text, from)), end: lspPosition(offsetToVelaPosition(text, to)) };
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
  if (!/condition must be B8/.test(message) || !/got [IU](8|16)\b/.test(message)) {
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

/** The T of a `Cast<T>(...)` that converts the mismatched value, which the analysis records. */
function castTargetFromDiagnostic(diagnostic: Diagnostic): string | undefined {
  return (diagnostic.data as DiagnosticData | undefined)?.castTarget;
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

/** A member of a primitive value: the receiver boxed into the class the error names, imported if needed. */
function boxedPrimitiveMethodAction(index: WorkspaceIndex, state: FileState, diagnostic: Diagnostic, lookups: RequestLookups): CodeAction | undefined {
  if (diagnostic.code !== "vela.sem.primitiveMethod") {
    return undefined;
  }
  const boxKey = /; use ([\w:]+)/u.exec(diagnosticMessage(diagnostic.message))?.[1];
  const boxedClass = boxKey ? symbolForTypeKey(index, boxKey) : undefined;
  if (!boxedClass) {
    return undefined;
  }
  const boxed = boxedClass.name;
  const offset = lspPositionToOffset(state.text, diagnostic.range.start);
  const methodCall = allNodes(state.parse.program)
    .filter((node): node is MethodCallExprNode => node.kind === "MethodCallExpr")
    .filter((node) => containsOffset(node.methodRange, offset))
    .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
  if (!methodCall || !methodSymbolsForClassSymbol(index, boxedClass, lookups).some((method) => method.name === methodCall.method)) {
    return undefined;
  }
  const firstParam = effectiveOnAllocSymbol(index, boxedClass, lookups)?.params?.[0]?.name;
  if (!firstParam) {
    return undefined;
  }
  const receiver = textForRange(state.text, lspRange(methodCall.obj.range)).trim();
  if (!receiver) {
    return undefined;
  }
  const edits = [TextEdit.replace(lspRange(methodCall.obj.range), `Init<${boxed}>(${firstParam}: ${receiver})`)];
  const modulePath = boxedClass.moduleName?.split("::");
  const reachable = visibleTopLevelSymbolByName(state, offset, boxed, new Set(["class"]))?.id === boxedClass.id;
  const importEdit = modulePath && !reachable ? importPathEdit(state, moduleForRange(state, diagnostic.range), [...modulePath, boxed]) : undefined;
  if (importEdit) {
    edits.unshift(importEdit);
  }
  const action = CodeAction.create(`Box primitive receiver as ${boxed}`, { changes: { [state.uri]: edits } }, CodeActionKind.QuickFix);
  action.diagnostics = [diagnostic];
  return action;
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
  const cls = allNodes(state.parse.program).filter((node): node is ClassDeclNode => node.kind === "ClassDecl").find((node) => node.name === className);
  const classSymbol = cls ? classSymbolForDecl(state, cls) : undefined;
  const typeSymbol = (classSymbol?.superIds ?? []).flatMap((id) => index.symbolById(id) ?? []).find((symbol) => symbol.kind === "type" && symbol.name === typeName);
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
    `${memberIndent}${returnTypeText(skeleton.returnType)} ${skeleton.name}(${params}) {`,
    `${bodyIndent}${defaultReturnStatement(skeleton.returnType, state.analysis.symbols.find((symbol) => symbol.decl === skeleton)?.type)}`,
    `${memberIndent}}`,
    "",
  ].join("\n");
}

function methodSignatureFromDecl(method: FunctionDeclNode): string {
  const params = method.params.map((param) => `${typeExprText(param.typeExpr)} ${param.name}`).join(", ");
  return `${returnTypeText(method.returnType)} ${method.name}(${params})`;
}

function methodSnippetFromDecl(method: FunctionDeclNode, effectiveType?: VelaType): string {
  return `${methodSignatureFromDecl(method)} {\n    ${defaultReturnStatement(method.returnType, effectiveType)}\n}`;
}

function methodSnippetFromSymbol(method: VelaSymbol): string {
  const returnType = sourceTypeToString(method.returnType ?? method.type, method.declaredType);
  const params = method.params?.map((param) => `${sourceTypeToString(param.type, param.declaredType)} ${param.name}`).join(", ") ?? "";
  return `${returnType} ${method.name}(${params}) {\n    ${defaultReturnStatementForType(method.returnType ?? method.type)}\n}`;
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
    `${bodyIndent}${defaultReturnStatementForType(method.returnType ?? method.type)}`,
    `${memberIndent}}`,
    "",
  ].join("\n");
}

/** A return type as written; a function that writes none returns U0. */
function returnTypeText(typeExpr: TypeExprNode | undefined): string {
  return typeExpr ? typeExprText(typeExpr) : "U0";
}

function defaultReturnStatement(typeExpr: TypeExprNode | undefined, effectiveType?: VelaType): string {
  return effectiveType ? defaultReturnStatementForType(effectiveType) : defaultReturnStatementForTypeText(returnTypeText(typeExpr));
}

/** Decided by the type, not its spelling: a class name or an alias of one is a reference too. */
function defaultReturnStatementForType(type: VelaType): string {
  return type.kind === "ptr" ? "ret null;" : defaultReturnStatementForTypeText(typeToString(type));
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
  return call.args.map((arg, index) => `${parameterTypeText(arg.value.inferredType)} ${arg.name ?? `arg${index + 1}`}`).join(", ");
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

/** The line after a module's last import, or after its header. */
function importInsertPosition(module: ModuleDeclNode): { line: number; character: number } {
  return { line: (module.imports.at(-1)?.range ?? module.nameRange).end.line, character: 0 };
}

function moduleForRange(state: FileState, range: Range): ModuleDeclNode | undefined {
  return moduleAtOffset(state, lspPositionToOffset(state.text, range.start));
}

function moduleAtOffset(state: FileState, offset: number): ModuleDeclNode | undefined {
  return lastWhere(fileModules(state), (module) => containsOffset(module.range, offset)) ?? state.parse.program.modules[0];
}

function extractQuotedName(message: string): string | undefined {
  return /'([^']+)'/.exec(message)?.[1];
}

function validIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    && !KEYWORD_NAMES.includes(name as (typeof KEYWORD_NAMES)[number]);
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
  if (symbol.kind === "module") {
    return canRenameNestedModuleTo(index, symbol, newName);
  }
  return true;
}

/** A nested module conflicts with every name declared or imported by the module that contains it. */
function canRenameNestedModuleTo(index: WorkspaceIndex, symbol: VelaSymbol, newName: string): boolean {
  const state = index.get(symbol.uri);
  const container = state ? containingModuleDecl(state.parse.program.modules, symbol.decl) : undefined;
  if (!state || !container) {
    return false;
  }
  const declared = container.body.some((decl) => "name" in decl && decl.name === newName);
  const imported = container.imports.some((imp) => imp.items.some((item) => !item.glob && item.path.at(-1) === newName));
  return !declared && !imported;
}

function containingModuleDecl(modules: ModuleDeclNode[], decl: BaseNode | undefined): ModuleDeclNode | undefined {
  for (const module of modules) {
    const nested = module.body.filter((child): child is ModuleDeclNode => child.kind === "ModuleDecl");
    if (nested.some((child) => child === decl)) {
      return module;
    }
    const found = containingModuleDecl(nested, decl);
    if (found) {
      return found;
    }
  }
  return undefined;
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
  return uniqueSymbols([root, ...descendantClassSymbols(index, root)].flatMap((cls) => {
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
    ...descendantClassSymbols(index, ownerClass),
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

/** Every class below `classSymbol`, through declared parents and the implicit Storeable root. */
function descendantClassSymbols(index: WorkspaceIndex, classSymbol: VelaSymbol): VelaSymbol[] {
  const result: VelaSymbol[] = [];
  const childrenOf = (parent: VelaSymbol) => index.allSymbols().filter((symbol) => symbol.kind === "class" && classParentSymbol(index, symbol)?.id === parent.id);
  const queue = childrenOf(classSymbol);
  const seen = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.id)) {
      continue;
    }
    seen.add(current.id);
    result.push(current);
    queue.push(...childrenOf(current));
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
  // From its declaration on, the new name shadows every outer declaration of that name the scope names bare.
  const declaration = symbol.selectionRange.start.offset;
  const shadowed = state.analysis.references.some((ref) => {
    if (ref.name !== newName || ref.uri !== state.uri || ref.range.start.offset <= declaration || !containsOffset(symbolScope, ref.range.start.offset)) {
      return false;
    }
    const target = index.symbolById(ref.symbolId);
    return target !== undefined && target.kind !== "local" && target.kind !== "param" && !/(?:\.|::)\s*$/.test(state.text.slice(Math.max(0, ref.range.start.offset - 64), ref.range.start.offset));
  });
  if (shadowed) {
    return false;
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
  genericAngles: Set<number>,
  indentUnit: string,
  imports: ImportDeclNode[],
): TextEdit | undefined {
  const offsets = lineStartOffsets(original);
  const startLine = Math.max(0, Math.min(requested.start.line, offsets.length - 1));
  const requestedEndExclusive = requested.end.line + (requested.end.character > 0 ? 1 : 0);
  const endLineExclusive = Math.max(startLine + 1, Math.min(requestedEndExclusive, offsets.length));
  const startOffset = offsets[startLine] ?? 0;
  const endOffset = offsets[endLineExclusive] ?? original.length;
  const overlaps = (range: VelaRange) => range.start.offset < endOffset && range.end.offset > startOffset;
  const cut = (range: VelaRange) => overlaps(range) && (range.start.offset < startOffset || range.end.offset > endOffset);
  if (preservedRanges.some(overlaps) || imports.some((imp) => cut(imp.range))) {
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
  const selectedImports = imports.filter((imp) => overlaps(imp.range));
  let newText = normalizeEol(formatTokens(original, selectedTokens, [], prefixOperators, genericAngles, context.braceDepth, indentUnit, selectedImports), eol);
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

/**
 * The module files each import segment opens: the file of a segment naming a file's module,
 * and every module file of the folder a `*` imports from, sorted by path.
 */
function importTargets(index: WorkspaceIndex, state: FileState): { range: VelaRange; targets: FileState[] }[] {
  const symbolIdsByStart = new Map(state.analysis.references
    .filter((ref) => ref.uri === state.uri)
    .map((ref) => [ref.range.start.offset, ref.symbolId]));
  const symbolAt = (range: VelaRange) => index.symbolById(symbolIdsByStart.get(range.start.offset) ?? "");
  const result: { range: VelaRange; targets: FileState[] }[] = [];
  for (const module of allNodes(state.parse.program).filter((node): node is ModuleDeclNode => node.kind === "ModuleDecl")) {
    for (const item of module.imports.flatMap((imp) => imp.items)) {
      for (const range of item.pathRanges) {
        const symbol = symbolAt(range);
        const target = symbol?.kind === "module" ? index.get(symbol.uri) : undefined;
        if (target && symbol?.key === index.importPathForUri(target.uri)?.join("::")) {
          result.push({ range, targets: [target] });
        }
      }
      const owner = item.pathRanges.at(-1);
      const folder = owner ? symbolAt(owner) : undefined;
      if (item.glob && item.tree.globRange && folder?.kind === "folder") {
        const targets = index.folderModules(item.path, state.uri)
          .flatMap((name) => index.moduleFile([...item.path, name], state.uri) ?? [])
          .sort((left, right) => left.path.localeCompare(right.path));
        result.push({ range: item.tree.globRange, targets });
      }
    }
  }
  return result;
}

function importTargetsAtOffset(index: WorkspaceIndex, state: FileState, offset: number): { range: VelaRange; targets: FileState[] } | undefined {
  const probeOffset = navigationProbeOffset(state, offset);
  return importTargets(index, state).find(({ range }) => containsOffset(range, probeOffset));
}function importTargetMarkdown(targets: FileState[]): string {
  if (targets.length === 1) {
    return `Import target:\n\n\`${targets[0]!.path}\``;
  }
  return `Import targets:\n\n${targets.map((target) => `- \`${target.path}\``).join("\n")}`;
}

function documentLinkTooltip(index: WorkspaceIndex, target: FileState): string {
  const path = index.importPathForUri(target.uri);
  return path ? `Open module ${path.join("::")}` : `Open ${target.path}`;
}

type CallableNode = CallExprNode | MethodCallExprNode | BaseInitNode;

function nearestCall(program: BaseNode, offset: number): { node: CallableNode; openParenOffset: number } | undefined {
  return callableNodes(program)
    .filter((call) => containsOffset(call.range, offset))
    .map((node) => ({ node, openParenOffset: node.argsRange.start.offset }))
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

/** The function or method a call names. */
function calledSymbol(index: WorkspaceIndex, state: FileState, call: CallExprNode | MethodCallExprNode, lookups: RequestLookups): VelaSymbol | undefined {
  if (call.kind === "MethodCallExpr") {
    return methodSymbolForCall(index, state, call, lookups);
  }
  const callee = call.callee;
  if (callee.kind !== "IdentifierExpr") {
    return undefined;
  }
  const referenced = referencedSymbol(index, state, callee.segmentRanges.at(-1) ?? callee.range);
  return referenced?.kind === "function" ? referenced : undefined;
}

function signatureForCall(index: WorkspaceIndex, state: FileState, call: CallableNode, lookups: RequestLookups) {
  const target = callTarget(index, state, call, lookups);
  if (!target) {
    return undefined;
  }
  const params = target.params.map((param) => ({
    ...param,
    detail: param.detail ?? `${sourceTypeToString(param.type, "declaredType" in param ? param.declaredType as TypeExprNode | undefined : undefined)} ${param.name}`,
  }));
  const args = params.map((param) => param.detail).join(", ");
  if (target.cls) {
    // The OnAlloc of an instance, `Init<Pair<I16, U8>>(`, takes the instance's types.
    const instance = call.kind === "CallExpr" ? receiverClass(call.inferredTypeArgs?.[0]) : undefined;
    const substitution = instance ? instanceSubstitution(target.cls, instance) : new Map<string, VelaType>();
    const typed = instance && instance.args.length > 0
      ? params.map((param) => ({ ...param, detail: param.type ? `${typeToString(substituteType(param.type, substitution))} ${param.name}` : param.detail }))
      : params;
    const typedArgs = typed.map((param) => param.detail).join(", ");
    const written = state.text.slice(call.range.start.offset, call.argsRange.start.offset).trim();
    const label = call.kind === "BaseInit" ? `: ${target.cls.name}(${typedArgs})` : `${call.inferredType ? `${typeToString(call.inferredType)} ` : ""}${written}(${typedArgs})`;
    return signatureFromParts(label, typed, target.symbol?.documentation);
  }
  const symbol = target.symbol!;
  const owner = symbol.kind === "method" && symbol.className ? `${symbol.className}.` : "";
  const substitution = call.kind === "BaseInit" ? new Map<string, VelaType>() : callSubstitution(index, state, call, symbol, lookups);
  if (substitution.size > 0) {
    // A generic call, or a member of an instance: the types the call has, as in `U0 Print<U16>(U16 value)`.
    const shown = (type: VelaType | undefined) => type ? typeToString(substituteType(type, substitution)) : "?";
    const typed = target.params.map((param) => ({ ...param, detail: `${shown(param.type)} ${param.name}` }));
    return signatureFromParts(
      `${shown(symbol.returnType ?? symbol.type)} ${owner}${symbol.name}${typeArgumentsText(symbol, substitution)}(${typed.map((param) => param.detail).join(", ")})`,
      typed,
      symbol.documentation,
    );
  }
  return signatureFromParts(
    `${sourceTypeToString(symbol.returnType ?? symbol.type, symbol.declaredType)} ${owner}${symbol.name}(${args})`,
    params,
    symbol.documentation,
  );
}

function signatureForDeclaration(decl: FunctionDeclNode) {
  const params = decl.params.map((param) => ({ name: param.name, detail: `${typeExprText(param.typeExpr)} ${param.name}` }));
  return signatureFromParts(
    `${returnTypeText(decl.returnType)} ${decl.name}(${params.map((param) => param.detail).join(", ")})`,
    params,
  );
}

function methodSymbolForCall(index: WorkspaceIndex, state: FileState, call: MethodCallExprNode, lookups: RequestLookups): VelaSymbol | undefined {
  const receiverType = call.obj.inferredType;
  const actual = receiverType?.kind === "ptr" ? receiverType.inner : receiverType;
  if (!actual || actual.kind !== "class") {
    return undefined;
  }
  const classSymbol = classSymbolForResolvedType(index, state, actual, lookups);
  return classSymbol ? methodSymbolsForClassSymbol(index, classSymbol, lookups).find((method) => method.name === call.method) : undefined;
}

function classSymbolForResolvedType(index: WorkspaceIndex, state: FileState, type: Extract<VelaType, { kind: "class" }>, lookups: RequestLookups): VelaSymbol | undefined {
  const resolved = lookups.classSymbolsByType(state).get(type);
  return resolved ? index.symbolById(resolved.id) ?? resolved : symbolForTypeKey(index, type.template ?? type.key);
}

/** The class or `type` symbol of a full type path. */
function symbolForTypeKey(index: WorkspaceIndex, key: string): VelaSymbol | undefined {
  return index.symbolLookup().byName.get(key.slice(key.lastIndexOf("::") + 2))
    ?.find((symbol) => (symbol.kind === "class" || symbol.kind === "type") && symbol.key === key);
}

/**
 * The types a member of `instance` has: each type parameter of the class's template becomes the
 * instance's type argument, and `Self` the receiver's class.
 */
function instanceSubstitution(classSymbol: VelaSymbol | undefined, instance: Extract<VelaType, { kind: "class" }>): Map<string, VelaType> {
  const substitution = new Map<string, VelaType>([["Self", instance]]);
  if (classSymbol?.type.kind === "class") {
    classSymbol.type.args.forEach((parameter, position) => {
      const argument = instance.args[position];
      if (parameter.kind === "typeParam" && argument) {
        substitution.set(`${parameter.owner}.${parameter.name}`, argument);
      }
    });
  }
  return substitution;
}

function substituteType(type: VelaType, substitution: Map<string, VelaType>): VelaType {
  switch (type.kind) {
    case "typeParam":
      return substitution.get(`${type.owner}.${type.name}`) ?? type;
    case "self":
      return substitution.get("Self") ?? type;
    case "ptr":
    case "ref":
      return { ...type, inner: substituteType(type.inner, substitution) };
    default:
      return type;
  }
}

/** A member's detail with the types of the instance it is reached through. */
/** A function's parameters as `text` writes each, then `...` for a variadic one such as `Init`. */
function parameterList(symbol: VelaSymbol, text: (param: NonNullable<VelaSymbol["params"]>[number]) => string): string {
  const variadic = symbol.decl?.kind === "FunctionDecl" && symbol.decl.variadic ? ["..."] : [];
  return [...(symbol.params ?? []).map(text), ...variadic].join(", ");
}

function memberDetail(symbol: VelaSymbol, substitution: Map<string, VelaType>): string {
  if (substitution.size === 0) {
    return symbolDetail(symbol);
  }
  const shown = (type: VelaType) => typeToString(substituteType(type, substitution));
  if (symbol.kind === "method" || symbol.kind === "function") {
    return `${shown(symbol.returnType ?? symbol.type)} ${symbol.name}${typeArgumentsText(symbol, substitution)}(${parameterList(symbol, (param) => `${shown(param.type)} ${param.name}`)})`;
  }
  return `${symbol.kind} ${symbol.name}: ${shown(symbol.type)}`;
}

/** Whether a member is `[[static]]`: reached as `Class::member`, never through `.`. */
function isStaticMember(symbol: VelaSymbol): boolean {
  return (symbol.decl?.kind === "FunctionDecl" || symbol.decl?.kind === "VarDecl") && symbol.decl.tags.includes("static");
}

/** The class a receiver of this type reaches members of, through Ptr, Ref and a type parameter's bound. */
function receiverClass(type: VelaType | undefined): Extract<VelaType, { kind: "class" }> | undefined {
  const inner = type?.kind === "ptr" || type?.kind === "ref" ? type.inner : type;
  const target = inner?.kind === "typeParam" ? inner.bound : inner;
  return target?.kind === "class" ? target : undefined;
}

type SignatureParam = { name: string; type?: VelaType; detail?: string };

/** A call's parameters; `info` renders the label and documentation, which only signature help shows. */
function signatureFromParts(label: string, params: SignatureParam[], documentation?: string) {
  return {
    params,
    info: () => ({
      label,
      documentation: documentation === undefined ? undefined : documentationMarkdown(documentation),
      parameters: params.map((param) => ({ label: param.detail ?? `${typeToString(param.type)} ${param.name}` })),
    }),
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
  params: SignatureParam[],
  tokens: Token[],
  startOffset: number,
  offset: number,
): number {
  {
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
  return allNodes(node).filter((item): item is CallableNode => item.kind === "CallExpr" || item.kind === "MethodCallExpr" || item.kind === "BaseInit");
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
  switch (node.kind) {
    case "Program":
      collectEach(result, enter, (node as ParseResult["program"]).modules);
      break;
    case "ModuleDecl":
      collectEach(result, enter, (node as ModuleDeclNode).imports);
      collectEach(result, enter, (node as ModuleDeclNode).body);
      break;
    case "ClassDecl":
      collectEach(result, enter, (node as ClassDeclNode).genericParams);
      collectChild(result, enter, (node as ClassDeclNode).parent);
      collectEach(result, enter, (node as ClassDeclNode).fields);
      collectEach(result, enter, (node as ClassDeclNode).methods);
      collectChild(result, enter, (node as ClassDeclNode).onAlloc);
      collectChild(result, enter, (node as ClassDeclNode).onFree);
      break;
    case "TypeDecl":
      collectEach(result, enter, (node as TypeDeclNode).methods);
      break;
    case "AliasDecl":
      collectChild(result, enter, (node as AliasDeclNode).targetType);
      break;
    case "FunctionDecl":
      {
        const fn = node as FunctionDeclNode;
        collectEach(result, enter, fn.genericParams);
        collectChild(result, enter, fn.returnType);
        collectEach(result, enter, fn.params);
        collectChild(result, enter, fn.baseInit);
        if (fn.bodyBlock) {
          collectChild(result, enter, fn.bodyBlock);
        } else {
          collectEach(result, enter, fn.body);
        }
      }
      break;
    case "VarDecl":
      collectChild(result, enter, (node as VarDeclNode).typeExpr);
      collectChild(result, enter, (node as VarDeclNode).initializer);
      break;
    case "ParamDecl":
      collectChild(result, enter, (node as ParamDeclNode).typeExpr);
      break;
    case "NamedType":
      collectEach(result, enter, (node as NamedTypeNode).args);
      break;
    case "GenericParam":
      collectChild(result, enter, (node as GenericParamNode).bound);
      break;
    case "PrimitiveDecl":
      collectEach(result, enter, (node as PrimitiveDeclNode).genericParams);
      break;
    case "Argument":
      collectChild(result, enter, (node as ArgumentNode).value);
      break;
    case "BlockStmt":
      collectEach(result, enter, (node as BlockStmtNode).body);
      break;
    case "IfStmt":
      {
        const stmt = node as IfStmtNode;
        collectChild(result, enter, stmt.condition);
        collectChild(result, enter, stmt.thenBlock);
        if (stmt.elseBlock) {
          collectChild(result, enter, stmt.elseBlock);
        } else {
          collectEach(result, enter, stmt.elseBody);
        }
      }
      break;
    case "ForStmt":
      {
        const stmt = node as ForStmtNode;
        collectChild(result, enter, stmt.init);
        collectChild(result, enter, stmt.condition);
        collectChild(result, enter, stmt.update);
        collectChild(result, enter, stmt.bodyBlock);
      }
      break;
    case "WhileStmt":
      {
        const stmt = node as WhileStmtNode;
        collectChild(result, enter, stmt.condition);
        collectChild(result, enter, stmt.bodyBlock);
      }
      break;
    case "ReturnStmt":
      collectChild(result, enter, (node as ReturnStmtNode).value);
      break;
    case "Assignment":
      {
        const stmt = node as AssignmentStmtNode;
        collectChild(result, enter, stmt.target);
        collectChild(result, enter, stmt.value);
      }
      break;
    case "ExprStmt":
      collectChild(result, enter, (node as ExprStmtNode).expr);
      break;
    case "AsmBlock":
      collectEach(result, enter, (node as AsmBlockNode).bindings);
      break;
    case "BinaryExpr":
      {
        const expr = node as BinaryExprNode;
        collectChild(result, enter, expr.left);
        collectChild(result, enter, expr.right);
      }
      break;
    case "UnaryExpr":
      collectChild(result, enter, (node as UnaryExprNode).operand);
      break;
    case "DerefExpr":
      collectChild(result, enter, (node as DerefExprNode).operand);
      break;
    case "AddressOfExpr":
      collectChild(result, enter, (node as AddressOfExprNode).operand);
      break;
    case "CallExpr":
      {
        const expr = node as CallExprNode;
        collectChild(result, enter, expr.callee);
        collectEach(result, enter, expr.typeArgs);
        collectEach(result, enter, expr.args);
      }
      break;
    case "MethodCallExpr":
      {
        const expr = node as MethodCallExprNode;
        collectChild(result, enter, expr.obj);
        collectEach(result, enter, expr.args);
      }
      break;
    case "FieldAccessExpr":
      collectChild(result, enter, (node as FieldAccessExprNode).obj);
      break;
    case "IndexExpr":
      {
        const expr = node as IndexExprNode;
        collectChild(result, enter, expr.obj);
        collectChild(result, enter, expr.index);
      }
      break;
    case "BaseInit":
      collectChild(result, enter, (node as BaseInitNode).parentType);
      collectEach(result, enter, (node as BaseInitNode).args);
      break;
    case "MultiDispatchExpr":
      {
        const expr = node as MultiDispatchExprNode;
        collectEach(result, enter, expr.targets);
        collectEach(result, enter, expr.args);
      }
      break;
    case "MissingType":
    case "AsmBinding":
    case "IntLiteral":
    case "FloatLiteral":
    case "StringLiteral":
    case "CharLiteral":
    case "NullLiteral":
    case "BoolLiteral":
    case "IdentifierExpr":
    case "MissingExpr":
      break;
  }
}

function collectChild(result: BaseNode[], enter: ((node: BaseNode) => boolean) | undefined, child: BaseNode | undefined): void {
  if (child) {
    collectNodes(child, result, enter);
  }
}

function collectEach(result: BaseNode[], enter: ((node: BaseNode) => boolean) | undefined, children: readonly BaseNode[] | undefined): void {
  for (const child of children ?? []) {
    collectNodes(child, result, enter);
  }
}
