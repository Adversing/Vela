import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative as pathRelative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DiagnosticSeverity, Position } from "vscode-languageserver/node";
import { Lexer } from "../vela/lexer.js";
import {
  AnalysisResult,
  DeclNode,
  FunctionDeclNode,
  ImportDeclNode,
  ModuleDeclNode,
  ParseResult,
  TokenKind,
  TypeExprNode,
  VarDeclNode,
  VelaDiagnostic,
  VelaReference,
  VelaSymbol,
  containsOffset,
  lspPositionToOffset,
  toLspDiagnostic,
} from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import { SemanticEnvironment, analyzeVela } from "../vela/semantic.js";
import { moduleNeedsCanonicalBool } from "../vela/booleanSemantics.js";

export interface VelaSettings {
  projectRoot?: string;
  stdlibPath?: string;
  pythonPath?: string;
  requireMainDiagnostic: "off" | "currentFile" | "workspaceEntry";
  workspaceEntry?: string;
  diagnosticsMode: "openFiles" | "workspace";
  traceServer: boolean;
  inlayHints: {
    parameterNames: boolean;
    inferredTypes: boolean;
    layout: boolean;
  };
  formatting: {
    enabled: boolean;
  };
  devCommands: {
    dumpSymbolIndex: boolean;
  };
  cpuSimulatorPath?: string;
}

export const DEFAULT_SETTINGS: VelaSettings = {
  requireMainDiagnostic: "off",
  diagnosticsMode: "openFiles",
  traceServer: false,
  inlayHints: {
    parameterNames: true,
    inferredTypes: false,
    layout: false,
  },
  formatting: {
    enabled: true,
  },
  devCommands: {
    dumpSymbolIndex: false,
  },
};

export interface FileState {
  uri: string;
  path: string;
  text: string;
  version?: number;
  open: boolean;
  defaultLibrary: boolean;
  parse: ParseResult;
  analysis: AnalysisResult;
}

interface ImportDependencySet {
  paths: Set<string>;
  directories: Set<string>;
}

export interface WorkspaceIndexConfigureOptions {
  useRepoRootFallback?: boolean;
}

export interface OpenDocumentUpdateOptions {
  allowVersionRegression?: boolean;
}

export interface WorkspaceIndexError {
  path: string;
  operation: "readDirectory" | "readFile" | "stat" | "parse" | "analyze";
  message: string;
}

export interface WorkspaceIndexResult {
  files: number;
  errors: WorkspaceIndexError[];
}

export interface SymbolLookup {
  /** Every symbol with each name. */
  byName: Map<string, VelaSymbol[]>;
  /** Methods and fields of each class, keyed by `classMemberKey`. */
  membersByClass: Map<string, VelaSymbol[]>;
}

/** Owner identity of a class member: the class's uri, module and name. */
export function classMemberKey(uri: string, moduleName: string | undefined, className: string): string {
  return JSON.stringify([uri, moduleName ?? null, className]);
}

function appendTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

export class WorkspaceIndex {
  private readonly files = new Map<string, FileState>();
  private readonly pathToUri = new Map<string, string>();
  private readonly moduleToUri = new Map<ModuleDeclNode, string>();
  private readonly importToUri = new WeakMap<ImportDeclNode, string>();
  private readonly importedPathToUris = new Map<string, Set<string>>();
  private readonly wildcardImportDirToUris = new Map<string, Set<string>>();
  private readonly importDependenciesByUri = new Map<string, ImportDependencySet>();
  private readonly symbolsById = new Map<string, VelaSymbol>();
  private symbolLookupCache: SymbolLookup | undefined;
  private readonly symbolContributionsById = new Map<string, Map<string, VelaSymbol>>();
  private readonly symbolIdsByUri = new Map<string, Set<string>>();
  private readonly referencesBySymbolId = new Map<string, VelaReference[]>();
  private readonly referenceSymbolIdsByUri = new Map<string, Set<string>>();
  private readonly sourceFingerprintsByUri = new Map<string, string>();
  private readonly interfaceFingerprintsByUri = new Map<string, string>();
  private readonly outwardDependencyFingerprintsByUri = new Map<string, string>();
  private readonly analysisFingerprintsByUri = new Map<string, string>();
  private readonly analyzedSurfaceFingerprintsByUri = new Map<string, string>();
  private readonly closureFingerprintCache = new Map<string, string>();
  private readonly outwardClosureFingerprintCache = new Map<string, string>();
  private workspaceFolders: string[] = [];
  private settings: VelaSettings = DEFAULT_SETTINGS;
  private repoRoot: string;
  private projectRootPath: string;
  private useRepoRootFallback = true;
  private semanticConfigurationFingerprint = "";
  private indexingErrors: WorkspaceIndexError[] | undefined;

  constructor(private readonly serverRoot: string) {
    this.repoRoot = resolve(serverRoot, "..", "..");
    this.projectRootPath = this.repoRoot;
  }

  configure(workspaceFolders: string[], settings: Partial<VelaSettings>, options: WorkspaceIndexConfigureOptions = {}): void {
    this.workspaceFolders = uniquePaths(workspaceFolders);
    this.useRepoRootFallback = options.useRepoRootFallback ?? true;
    this.settings = mergeSettings(DEFAULT_SETTINGS, settings);
    this.repoRoot = this.findRepoRoot();
    this.projectRootPath = this.settings.projectRoot
      ? this.resolveSettingPath(this.settings.projectRoot)
      : (this.workspaceFolders[0] ?? this.repoRoot);
    const nextConfigurationFingerprint = fingerprint([
      this.workspaceFolders,
      this.useRepoRootFallback,
      this.projectRootPath,
      this.settings.stdlibPath,
      this.settings.requireMainDiagnostic,
      this.settings.workspaceEntry,
    ]);
    if (nextConfigurationFingerprint !== this.semanticConfigurationFingerprint) {
      this.semanticConfigurationFingerprint = nextConfigurationFingerprint;
      this.closureFingerprintCache.clear();
      this.outwardClosureFingerprintCache.clear();
    }
    for (const state of this.files.values()) {
      const defaultLibrary = this.isDefaultLibraryPath(state.path);
      if (state.defaultLibrary !== defaultLibrary) {
        state.defaultLibrary = defaultLibrary;
        this.interfaceFingerprintsByUri.set(state.uri, semanticInterfaceFingerprint(state));
        this.outwardDependencyFingerprintsByUri.set(state.uri, outwardDependencyInterfaceFingerprint(state));
        this.closureFingerprintCache.clear();
        this.outwardClosureFingerprintCache.clear();
      }
    }
    this.rebuildImportDependencyMappings();
  }

  indexWorkspace(): WorkspaceIndexResult {
    const errors: WorkspaceIndexError[] = [];
    this.indexingErrors = errors;
    const paths = new Map<string, string>();
    try {
      for (const root of this.workspaceRoots()) {
        if (existsSync(root)) {
          for (const file of collectVelaFiles(root, { ignorePackagedExtensionAssets: true, errors })) {
            paths.set(pathKey(file), file);
          }
        }
      }
      const stdlibRoot = this.stdlibDirectory();
      if (existsSync(stdlibRoot)) {
        for (const file of collectVelaFiles(stdlibRoot, { errors })) {
          paths.set(pathKey(file), file);
        }
      }
      this.pruneClosedFilesOutside(new Set(paths.keys()));
      for (const file of paths.values()) {
        const existingUri = this.pathToUri.get(pathKey(file));
        const existing = existingUri ? this.files.get(existingUri) : undefined;
        if (existing?.open) {
          continue;
        }
        let refreshed: FileState | undefined;
        try {
          refreshed = this.parseDiskFile(file, false);
        } catch (error) {
          errors.push(indexError(file, "parse", error));
          if (existingUri) {
            this.removeFile(existingUri, false);
          }
          continue;
        }
        if (!refreshed && existingUri) {
          // Enumeration and stat/read are separate operations. If the file
          // disappears or becomes unreadable between them, never retain the
          // previous closed snapshot as if it were current.
          this.removeFile(existingUri, false);
        }
      }
      this.removeClosedFilesLostDuringIndex(errors);
      for (const uri of [...this.files.keys()]) {
        try {
          this.analyzeFile(uri);
        } catch (error) {
          const state = this.files.get(uri);
          errors.push(indexError(state?.path ?? uri, "analyze", error));
        }
      }
      // A file or directory can disappear while analysis is running, after
      // the pre-analysis reconciliation. Reconcile once more before exposing
      // the new snapshot so a closed file is never returned solely because it
      // survived the earlier stat.
      const importersOfLateRemovals = this.removeClosedFilesLostDuringIndex(errors);
      this.analyzeAffectedFiles(importersOfLateRemovals, true);
      return { files: this.files.size, errors: [...errors] };
    } finally {
      this.indexingErrors = undefined;
    }
  }

  updateOpenDocument(uri: string, text: string, version?: number, options: OpenDocumentUpdateOptions = {}): FileState {
    const path = uriToPath(uri);
    const canonicalUri = this.fileUriForPath(path);
    const existing = this.files.get(canonicalUri);
    if (existing?.open && !options.allowVersionRegression && !isAuthoritativeVersion(version, existing.version)) {
      return existing;
    }
    const state = this.parseText(canonicalUri, path, text, true, version);
    this.files.set(canonicalUri, state);
    this.pathToUri.set(pathKey(path), canonicalUri);
    this.analyzeAffectedFiles([canonicalUri], true);
    return this.files.get(canonicalUri)!;
  }

  closeDocument(uri: string): void {
    const canonicalUri = this.canonicalUri(uri);
    const state = this.files.get(canonicalUri);
    if (state) {
      state.open = false;
      if (!this.isIndexedPath(state.path)) {
        this.removeFile(canonicalUri);
      } else if (existsSync(state.path)) {
        this.refreshDiskFile(state.path);
      } else {
        this.removeFile(canonicalUri);
      }
    }
  }

  removeFile(uri: string, reanalyze = true): void {
    const canonicalUri = this.canonicalUri(uri);
    const state = this.files.get(canonicalUri);
    const dependents = state && reanalyze ? this.importerUrisFor(state) : [];
    if (state) {
      this.pathToUri.delete(pathKey(state.path));
    }
    this.removeModuleMappings(canonicalUri);
    this.removeImportDependencyMappings(canonicalUri);
    this.removeAnalysisMappings(canonicalUri);
    this.files.delete(canonicalUri);
    this.sourceFingerprintsByUri.delete(canonicalUri);
    this.interfaceFingerprintsByUri.delete(canonicalUri);
    this.outwardDependencyFingerprintsByUri.delete(canonicalUri);
    this.analysisFingerprintsByUri.delete(canonicalUri);
    this.analyzedSurfaceFingerprintsByUri.delete(canonicalUri);
    this.closureFingerprintCache.clear();
    this.outwardClosureFingerprintCache.clear();
    if (reanalyze) {
      this.analyzeAffectedFiles(dependents);
    }
  }

  get(uri: string): FileState | undefined {
    return this.files.get(this.canonicalUri(uri));
  }

  ensureFileByPath(path: string): FileState | undefined {
    const normalized = normalize(path);
    const existingUri = this.pathToUri.get(pathKey(normalized));
    if (existingUri) {
      return this.files.get(existingUri);
    }
    if (!existsSync(normalized)) {
      return undefined;
    }
    return this.parseDiskFile(normalized, false);
  }

  refreshDiskFile(path: string): FileState | undefined {
    const normalized = normalize(path);
    const existingUri = this.pathToUri.get(pathKey(normalized));
    const existing = existingUri ? this.files.get(existingUri) : undefined;
    if (existing?.open) {
      return existing;
    }
    if (!existsSync(normalized)) {
      if (existingUri) {
        this.removeFile(existingUri);
      }
      return undefined;
    }
    const refreshed = this.parseDiskFile(normalized, false);
    if (!refreshed) {
      if (existingUri) {
        this.removeFile(existingUri);
      }
      return undefined;
    }
    this.analyzeAffectedFiles([refreshed.uri], true);
    return this.files.get(refreshed.uri);
  }

  allFiles(): FileState[] {
    return [...this.files.values()];
  }

  diagnostics(uri: string): VelaDiagnostic[] {
    const state = this.files.get(this.canonicalUri(uri));
    if (!state) {
      return [];
    }
    // A file loaded only to resolve imports (such as an implicitly used stdlib::types::bool) is
    // analyzed when its diagnostics are first asked for.
    this.analyzeFile(state.uri);
    return [...(state.analysis.diagnostics ?? state.parse.diagnostics), ...this.importedModuleErrors(state)];
  }

  /**
   * Compiling a file compiles its whole import closure, so an import whose closure has errors
   * fails this file too. Computed when queried: dependency edits change it without reanalysis.
   */
  private importedModuleErrors(state: FileState): VelaDiagnostic[] {
    const diagnostics: VelaDiagnostic[] = [];
    for (const imp of state.parse.program.modules.flatMap((module) => module.imports)) {
      const errors: { file: FileState; diagnostic: VelaDiagnostic }[] = [];
      this.collectClosureErrors(this.filesForImport(imp), new Set([state.uri]), errors);
      const first = errors[0];
      if (!first) {
        continue;
      }
      const moduleName = first.file.parse.program.modules.map((module) => module.name).join(", ");
      diagnostics.push({
        code: "vela.sem.importedModuleError",
        message: `imported module '${moduleName}' has errors: ${first.diagnostic.message}`,
        severity: DiagnosticSeverity.Error,
        range: imp.range,
        related: errors.map(({ diagnostic }) => ({ message: diagnostic.message, range: diagnostic.range })),
      });
    }
    return diagnostics;
  }

  private collectClosureErrors(files: FileState[], visited: Set<string>, errors: { file: FileState; diagnostic: VelaDiagnostic }[]): void {
    for (const file of files) {
      if (visited.has(file.uri)) {
        continue;
      }
      visited.add(file.uri);
      // A dependency loaded only to resolve imports may not have been analyzed yet.
      this.analyzeFile(file.uri);
      for (const diagnostic of file.analysis.diagnostics) {
        if (diagnostic.severity === DiagnosticSeverity.Error) {
          errors.push({ file, diagnostic });
        }
      }
      this.collectClosureErrors(file.parse.program.modules.flatMap((module) => module.imports).flatMap((imp) => this.filesForImport(imp)), visited, errors);
    }
  }

  lspDiagnostics(uri: string) {
    return this.diagnostics(uri).map(toLspDiagnostic);
  }

  allSymbols(): VelaSymbol[] {
    return [...this.symbolsById.values()];
  }

  /** `allSymbols()` grouped by name and by owner class, in its order; rebuilt after the analysis mappings change. */
  symbolLookup(): SymbolLookup {
    if (!this.symbolLookupCache) {
      const lookup: SymbolLookup = { byName: new Map(), membersByClass: new Map() };
      for (const symbol of this.symbolsById.values()) {
        appendTo(lookup.byName, symbol.name, symbol);
        if ((symbol.kind === "method" || symbol.kind === "field") && symbol.className !== undefined) {
          appendTo(lookup.membersByClass, classMemberKey(symbol.uri, symbol.moduleName, symbol.className), symbol);
        }
      }
      this.symbolLookupCache = lookup;
    }
    return this.symbolLookupCache;
  }

  visibleSymbols(uri: string): VelaSymbol[] {
    const state = this.files.get(this.canonicalUri(uri));
    if (!state) {
      return this.allSymbols().filter((symbol) => symbol.defaultLibrary);
    }
    const visible = state.analysis.visibleSymbols;
    const defaults = this.allSymbols().filter((symbol) => symbol.defaultLibrary && !visible.some((item) => item.id === symbol.id));
    return [...visible, ...defaults];
  }

  findSymbolAt(uri: string, position: Position, options: { includeEnclosing?: boolean } = {}): VelaSymbol | undefined {
    const state = this.files.get(this.canonicalUri(uri));
    if (!state) {
      return undefined;
    }
    const offset = lspPositionToOffset(state.text, position);
    const ref = state.analysis.references.find((item) => item.uri === state.uri && containsOffset(item.range, offset));
    if (ref) {
      return this.symbolById(ref.symbolId);
    }
    const symbolAtSelection = state.analysis.symbols
      .filter((symbol) => symbol.uri === state.uri && containsOffset(symbol.selectionRange, offset))
      .sort((left, right) => (left.selectionRange.end.offset - left.selectionRange.start.offset) - (right.selectionRange.end.offset - right.selectionRange.start.offset))[0];
    if (symbolAtSelection) {
      return symbolAtSelection;
    }
    if (!options.includeEnclosing) {
      return undefined;
    }
    return state.analysis.symbols
      .filter((symbol) => symbol.uri === state.uri && containsOffset(symbol.range, offset))
      .sort((left, right) => (left.range.end.offset - left.range.start.offset) - (right.range.end.offset - right.range.start.offset))[0];
  }

  referencesFor(symbolId: string, includeDeclaration = true): VelaReference[] {
    const refs: VelaReference[] = [];
    const symbol = this.symbolById(symbolId);
    if (includeDeclaration && symbol) {
      refs.push({ symbolId, name: symbol.name, uri: symbol.uri, range: symbol.selectionRange });
    }
    refs.push(...(this.referencesBySymbolId.get(symbolId) ?? []));
    return refs;
  }

  /** Whether edits to `uri` belong to the user: an open buffer or a workspace file, never the stdlib. */
  isEditableUri(uri: string): boolean {
    const state = this.files.get(this.canonicalUri(uri));
    return !!state && !state.defaultLibrary && (state.open || this.workspaceRoots().some((root) => isPathInside(root, state.path)));
  }

  symbolById(symbolId: string): VelaSymbol | undefined {
    return this.symbolsById.get(symbolId);
  }

  tokenAt(uri: string, position: Position) {
    const state = this.files.get(this.canonicalUri(uri));
    if (!state) {
      return undefined;
    }
    const offset = lspPositionToOffset(state.text, position);
    return state.parse.allTokens.find((token) => containsOffset(token.range, offset) && token.kind !== TokenKind.Eof);
  }

  moduleForImport(imp: ImportDeclNode, moduleName: string, fromUri = this.importToUri.get(imp)): FileState | undefined {
    for (const path of this.importCandidatePaths(imp.package, moduleName, fromUri)) {
      const state = this.ensureFileByPath(path);
      if (state) {
        return state;
      }
    }
    return undefined;
  }

  filesForImport(imp: ImportDeclNode): FileState[] {
    const files: FileState[] = [];
    const seen = new Set<string>();
    for (const module of this.resolveImport(imp, this.importToUri.get(imp))) {
      const uri = this.moduleToUri.get(module);
      const state = uri ? this.files.get(uri) : undefined;
      if (state && !seen.has(state.uri)) {
        seen.add(state.uri);
        files.push(state);
      }
    }
    return files;
  }

  importPackageSegments(packagePrefix: string[], kind: "any" | "directory" | "module" = "any"): string[] {
    const result = new Set<string>();
    for (const root of this.importRoots(packagePrefix)) {
      let base = root;
      for (const segment of packagePrefix) {
        base = join(base, segment);
      }
      if (!this.isDirectory(base)) {
        continue;
      }
      let entries;
      try {
        entries = readdirSync(base, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && kind !== "module") {
          result.add(entry.name);
        } else if (entry.isFile() && entry.name.endsWith(".vl") && kind !== "directory") {
          result.add(entry.name.slice(0, -3));
        }
      }
    }
    return [...result].sort();
  }

  stdlibImportForSymbol(name: string): ImportDeclNode | undefined {
    for (const state of this.files.values()) {
      if (!state.defaultLibrary) {
        continue;
      }
      const importedModuleName = state.parse.program.modules[0]?.name;
      const symbol = state.analysis.symbols.find((candidate) =>
        candidate.name === name
        && candidate.uri === state.uri
        && candidate.moduleName === importedModuleName
        && ["function", "class", "type", "alias", "global"].includes(candidate.kind));
      if (!symbol) {
        continue;
      }
      const rel = relativePath(dirname(this.stdlibDirectory()), state.path).replaceAll("\\", "/");
      const parts = rel.replace(/\.vl$/, "").split("/");
      if (parts[0] !== "stdlib") {
        continue;
      }
      const moduleName = parts.at(-1)!;
      const packageSegments = parts.slice(0, -1);
      const range = symbol.selectionRange;
      return {
        kind: "ImportDecl",
        package: packageSegments,
        packageRanges: [],
        modules: [moduleName],
        moduleRanges: [],
        wildcard: false,
        range,
      };
    }
    return undefined;
  }

  workspaceImportsForSymbol(name: string, requesterUri?: string): ImportDeclNode[] {
    const imports: ImportDeclNode[] = [];
    const seen = new Set<string>();
    const canonicalRequesterUri = requesterUri ? this.canonicalUri(requesterUri) : undefined;
    for (const state of this.files.values()) {
      if (state.defaultLibrary || state.uri === canonicalRequesterUri) {
        continue;
      }
      const importedModuleName = state.parse.program.modules[0]?.name;
      const symbol = state.analysis.symbols.find((candidate) =>
        candidate.name === name
        && candidate.moduleName === importedModuleName
        && ["function", "class", "type", "alias", "global"].includes(candidate.kind));
      if (!symbol) {
        continue;
      }
      const importPath = this.importPathForUri(state.uri);
      if (!importPath) {
        continue;
      }
      const key = `${importPath.package.join("::")}::${importPath.moduleName}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      imports.push({
        kind: "ImportDecl",
        package: importPath.package,
        packageRanges: [],
        modules: [importPath.moduleName],
        moduleRanges: [],
        wildcard: false,
        range: symbol.selectionRange,
      });
    }
    return imports.sort((left, right) =>
      left.package.join("::").localeCompare(right.package.join("::"))
      || left.modules.join(",").localeCompare(right.modules.join(",")));
  }

  projectRoot(): string {
    return this.projectRootPath;
  }

  projectRootForUri(uri: string): string {
    if (this.settings.projectRoot) {
      return this.projectRootPath;
    }
    let path: string;
    try {
      path = normalize(uriToPath(this.canonicalUri(uri)));
    } catch {
      return this.projectRootPath;
    }
    return [...this.workspaceFolders]
      .sort((left, right) => right.length - left.length)
      .find((root) => isPathInside(root, path))
      ?? this.projectRootPath;
  }

  projectRootsForUri(uri: string): string[] {
    const owner = this.projectRootForUri(uri);
    return [owner, ...this.workspaceRoots().filter((root) => pathKey(root) !== pathKey(owner))];
  }

  stdlibDirectory(): string {
    if (this.settings.stdlibPath) {
      const configured = this.resolveSettingPath(this.settings.stdlibPath, this.projectRootPath);
      if (configured.endsWith(`${sep}stdlib`) || configured.endsWith("/stdlib")) {
        return configured;
      }
      return join(configured, "stdlib");
    }
    return join(this.repoRoot, "stdlib");
  }

  importPathForUri(uri: string): { package: string[]; moduleName: string } | undefined {
    const path = uriToPath(this.canonicalUri(uri));
    if (!path.toLowerCase().endsWith(".vl")) {
      return undefined;
    }
    for (const root of this.importBaseRoots()) {
      const rel = relativePath(root, path);
      if (isAbsolute(rel) || rel.startsWith("..")) {
        continue;
      }
      const parts = rel.replaceAll("\\", "/").replace(/\.vl$/i, "").split("/").filter(Boolean);
      const moduleName = parts.at(-1);
      if (moduleName) {
        return { package: parts.slice(0, -1), moduleName };
      }
    }
    return undefined;
  }

  stdlibVirtualUriForUri(uri: string): string | undefined {
    const state = this.files.get(this.canonicalUri(uri));
    if (!state?.defaultLibrary) {
      return undefined;
    }
    const stdlib = normalize(this.stdlibDirectory());
    const rel = pathRelative(stdlib, normalize(state.path));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      return undefined;
    }
    return `vela-stdlib:/${rel.replaceAll("\\", "/").split("/").map(encodeURIComponent).join("/")}`;
  }

  stdlibPathFromVirtualUri(uri: string): string | undefined {
    const prefix = "vela-stdlib:/";
    if (!uri.startsWith(prefix)) {
      return undefined;
    }
    let segments: string[];
    try {
      segments = uri.slice(prefix.length).split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      return undefined;
    }
    if (segments.length === 0 || segments.some((segment) => segment === "." || segment === ".." || segment.includes("\\") || segment.includes("/"))) {
      return undefined;
    }
    const stdlib = normalize(this.stdlibDirectory());
    const path = normalize(join(stdlib, ...segments));
    if (!path.toLowerCase().endsWith(".vl") || !isPathInside(stdlib, path)) {
      return undefined;
    }
    return path;
  }

  canonicalUri(uri: string): string {
    const stdlibPath = this.stdlibPathFromVirtualUri(uri);
    if (stdlibPath) {
      return this.fileUriForPath(stdlibPath);
    }
    if (!isFileUri(uri)) {
      return uri;
    }
    try {
      return this.fileUriForPath(uriToPath(uri));
    } catch {
      return uri;
    }
  }

  settingsSnapshot(): VelaSettings {
    return this.settings;
  }

  dumpSymbolIndex(): unknown {
    return this.allSymbols().map((symbol) => ({
      id: symbol.id,
      name: symbol.name,
      kind: symbol.kind,
      uri: symbol.uri,
      moduleName: symbol.moduleName,
      className: symbol.className,
      defaultLibrary: symbol.defaultLibrary,
    }));
  }

  private parseDiskFile(path: string, open: boolean): FileState | undefined {
    const normalized = normalize(path);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(normalized);
    } catch (error) {
      this.indexingErrors?.push(indexError(normalized, "stat", error));
      return undefined;
    }
    if (!stats.isFile()) {
      this.indexingErrors?.push(indexError(normalized, "stat", new Error("path is not a regular file")));
      return undefined;
    }
    let text: string;
    try {
      text = readFileSync(normalized, "utf8");
    } catch (error) {
      this.indexingErrors?.push(indexError(normalized, "readFile", error));
      return undefined;
    }
    let finalStats: ReturnType<typeof statSync>;
    try {
      finalStats = statSync(normalized);
    } catch (error) {
      this.indexingErrors?.push(indexError(normalized, "stat", error));
      return undefined;
    }
    if (!finalStats.isFile()) {
      this.indexingErrors?.push(indexError(normalized, "stat", new Error("path stopped being a regular file while reading")));
      return undefined;
    }
    if (finalStats.size !== stats.size || finalStats.mtimeMs !== stats.mtimeMs) {
      this.indexingErrors?.push(indexError(normalized, "stat", new Error("file changed while reading")));
      return undefined;
    }
    const existingUri = this.pathToUri.get(pathKey(normalized));
    const existing = existingUri ? this.files.get(existingUri) : undefined;
    if (existing && !open && !existing.open && existing.text === text) {
      // The content now represents a disk snapshot, not an LSP document
      // snapshot. A retained document version would make workspace/pull
      // diagnostics claim that a closed file still has that client version.
      existing.version = undefined;
      return existing;
    }
    const uri = this.fileUriForPath(normalized);
    const state = this.parseText(uri, normalized, text, open);
    this.files.set(uri, state);
    this.pathToUri.set(pathKey(normalized), uri);
    return state;
  }

  private fileUriForPath(path: string): string {
    const normalized = normalize(path);
    return this.pathToUri.get(pathKey(normalized)) ?? pathToFileURL(normalized).toString();
  }

  private parseText(uri: string, path: string, text: string, open: boolean, version?: number): FileState {
    this.removeModuleMappings(uri);
    this.removeImportDependencyMappings(uri);
    this.removeAnalysisMappings(uri);
    // A fresh parse owns a fresh AnalysisResult object even when source bytes
    // are unchanged. Do not let the old fingerprint skip repopulating it.
    this.analysisFingerprintsByUri.delete(uri);
    const lexer = new Lexer(text, uri);
    const lexed = lexer.tokenize();
    const parse = parseVela(text, uri, lexed.tokens, lexed.diagnostics, lexed.allTokens);
    for (const module of parse.program.modules) {
      this.moduleToUri.set(module, uri);
      for (const imp of module.imports) {
        this.importToUri.set(imp, uri);
      }
    }
    const state: FileState = {
      uri,
      path,
      text,
      version,
      open,
      defaultLibrary: this.isDefaultLibraryPath(path),
      parse,
      analysis: {
        uri,
        diagnostics: parse.diagnostics,
        symbols: [],
        references: [],
        expressionTypes: [],
        visibleSymbols: [],
        callEdges: [],
      },
    };
    const sourceFingerprint = fingerprint(text);
    const interfaceFingerprint = semanticInterfaceFingerprint(state);
    const outwardDependencyFingerprint = outwardDependencyInterfaceFingerprint(state);
    const previousInterfaceFingerprint = this.interfaceFingerprintsByUri.get(uri);
    const previousOutwardDependencyFingerprint = this.outwardDependencyFingerprintsByUri.get(uri);
    this.sourceFingerprintsByUri.set(uri, sourceFingerprint);
    this.interfaceFingerprintsByUri.set(uri, interfaceFingerprint);
    this.outwardDependencyFingerprintsByUri.set(uri, outwardDependencyFingerprint);
    if (previousInterfaceFingerprint !== interfaceFingerprint || previousOutwardDependencyFingerprint !== outwardDependencyFingerprint) {
      this.closureFingerprintCache.clear();
      this.outwardClosureFingerprintCache.clear();
    }
    this.registerImportDependencyMappings(state);
    return state;
  }

  private pruneClosedFilesOutside(indexedPaths: Set<string>): void {
    for (const [uri, state] of [...this.files]) {
      if (!state.open && !indexedPaths.has(pathKey(state.path))) {
        this.removeFile(uri, false);
      }
    }
  }

  private removeModuleMappings(uri: string): void {
    for (const [module, moduleUri] of [...this.moduleToUri]) {
      if (moduleUri === uri) {
        this.moduleToUri.delete(module);
      }
    }
  }

  private rebuildImportDependencyMappings(): void {
    this.importedPathToUris.clear();
    this.wildcardImportDirToUris.clear();
    this.importDependenciesByUri.clear();
    for (const state of this.files.values()) {
      this.registerImportDependencyMappings(state);
    }
  }

  private registerImportDependencyMappings(state: FileState): void {
    const dependencies = this.importDependenciesFor(state);
    this.importDependenciesByUri.set(state.uri, dependencies);
    for (const path of dependencies.paths) {
      addToSetMap(this.importedPathToUris, pathKey(path), state.uri);
    }
    for (const directory of dependencies.directories) {
      addToSetMap(this.wildcardImportDirToUris, pathKey(directory), state.uri);
    }
  }

  private removeImportDependencyMappings(uri: string): void {
    const dependencies = this.importDependenciesByUri.get(uri);
    if (!dependencies) {
      return;
    }
    for (const path of dependencies.paths) {
      removeFromSetMap(this.importedPathToUris, pathKey(path), uri);
    }
    for (const directory of dependencies.directories) {
      removeFromSetMap(this.wildcardImportDirToUris, pathKey(directory), uri);
    }
    this.importDependenciesByUri.delete(uri);
  }

  private importDependenciesFor(state: FileState): ImportDependencySet {
    const dependencies: ImportDependencySet = { paths: new Set<string>(), directories: new Set<string>() };
    for (const module of state.parse.program.modules) {
      for (const imp of module.imports) {
        if (imp.wildcard || imp.modules.includes("*")) {
          for (const directory of this.importPackageDirectories(imp.package, state.uri)) {
            dependencies.directories.add(normalize(directory));
          }
        } else {
          for (const moduleName of imp.modules) {
            for (const path of this.importCandidatePaths(imp.package, moduleName, state.uri)) {
              dependencies.paths.add(normalize(path));
            }
          }
        }
      }
      if (this.moduleNeedsImplicitStoreable(module)) {
        for (const path of this.importCandidatePaths(["stdlib", "core"], "storeable", state.uri)) {
          dependencies.paths.add(normalize(path));
        }
      }
      if (moduleNeedsCanonicalBool(module)) {
        for (const path of this.importCandidatePaths(["stdlib", "types"], "bool", state.uri)) dependencies.paths.add(normalize(path));
      }
    }
    return dependencies;
  }

  private analyzeFile(uri: string, force = false): boolean {
    const state = this.files.get(uri);
    if (!state) {
      return false;
    }
    const closureFingerprint = this.semanticClosureFingerprint(uri);
    const surfaceFingerprint = this.semanticOutwardFingerprint(uri);
    const analysisFingerprint = fingerprint([
      this.sourceFingerprintsByUri.get(uri) ?? fingerprint(state.text),
      closureFingerprint,
      this.semanticConfigurationFingerprint,
      this.requireMainDiagnosticFor(state),
    ]);
    if (!force && this.analysisFingerprintsByUri.get(uri) === analysisFingerprint) {
      return false;
    }
    const previousSurfaceFingerprint = this.analyzedSurfaceFingerprintsByUri.get(uri);
    this.removeAnalysisMappings(uri);
    const env: SemanticEnvironment = {
      resolveImport: (imp, fromUri) => this.resolveImport(imp, fromUri),
      moduleUri: (module) => this.moduleToUri.get(module),
      isDefaultLibraryUri: (candidateUri) => {
        const path = uriToPath(candidateUri);
        return this.isDefaultLibraryPath(path);
      },
      requireMainDiagnostic: this.requireMainDiagnosticFor(state),
    };
    state.analysis = analyzeVela(state.parse, env);
    this.registerAnalysisMappings(state);
    this.analysisFingerprintsByUri.set(uri, analysisFingerprint);
    this.analyzedSurfaceFingerprintsByUri.set(uri, surfaceFingerprint);
    return previousSurfaceFingerprint !== surfaceFingerprint;
  }

  private registerAnalysisMappings(state: FileState): void {
    this.symbolLookupCache = undefined;
    const symbolIds = new Set<string>();
    for (const symbol of state.analysis.symbols) {
      const contributions = this.symbolContributionsById.get(symbol.id) ?? new Map<string, VelaSymbol>();
      contributions.set(state.uri, symbol);
      this.symbolContributionsById.set(symbol.id, contributions);
      this.symbolsById.set(symbol.id, contributions.get(symbol.uri) ?? symbol);
      symbolIds.add(symbol.id);
    }
    this.symbolIdsByUri.set(state.uri, symbolIds);

    const referenceSymbolIds = new Set<string>();
    for (const ref of state.analysis.references.filter((candidate) => candidate.uri === state.uri)) {
      const refs = this.referencesBySymbolId.get(ref.symbolId) ?? [];
      refs.push(ref);
      this.referencesBySymbolId.set(ref.symbolId, refs);
      referenceSymbolIds.add(ref.symbolId);
    }
    this.referenceSymbolIdsByUri.set(state.uri, referenceSymbolIds);
  }

  private removeAnalysisMappings(uri: string): void {
    this.symbolLookupCache = undefined;
    for (const symbolId of this.symbolIdsByUri.get(uri) ?? []) {
      const contributions = this.symbolContributionsById.get(symbolId);
      contributions?.delete(uri);
      if (!contributions || contributions.size === 0) {
        this.symbolContributionsById.delete(symbolId);
        this.symbolsById.delete(symbolId);
        continue;
      }
      const replacement = contributions.get(this.symbolsById.get(symbolId)?.uri ?? "") ?? contributions.values().next().value;
      if (replacement) {
        this.symbolsById.set(symbolId, replacement);
      }
    }
    this.symbolIdsByUri.delete(uri);

    for (const symbolId of this.referenceSymbolIdsByUri.get(uri) ?? []) {
      const refs = (this.referencesBySymbolId.get(symbolId) ?? []).filter((ref) => ref.uri !== uri);
      if (refs.length > 0) {
        this.referencesBySymbolId.set(symbolId, refs);
      } else {
        this.referencesBySymbolId.delete(symbolId);
      }
    }
    this.referenceSymbolIdsByUri.delete(uri);
  }

  private analyzeAllFiles(): void {
    for (const uri of [...this.files.keys()]) {
      this.analyzeFile(uri);
    }
  }

  private analyzeAffectedFiles(changedUris: Iterable<string>, forceChanged = false): void {
    const queue = [...new Set(changedUris)].filter((uri) => this.files.has(uri));
    const forced = forceChanged ? new Set(queue) : new Set<string>();
    const seen = new Set<string>();
    for (let index = 0; index < queue.length; index++) {
      const uri = queue[index]!;
      if (seen.has(uri) || !this.files.has(uri)) {
        continue;
      }
      seen.add(uri);
      const surfaceChanged = this.analyzeFile(uri, forced.has(uri));
      const state = this.files.get(uri);
      if (!state || !surfaceChanged) {
        continue;
      }
      for (const importerUri of this.importerUrisFor(state)) {
        if (!seen.has(importerUri)) {
          queue.push(importerUri);
        }
      }
    }
  }

  private semanticClosureFingerprint(uri: string): string {
    const cached = this.closureFingerprintCache.get(uri);
    if (cached) {
      return cached;
    }
    const nodes = new Map<string, string>();
    const edges = new Set<string>();
    const visited = new Set<string>();
    const visit = (candidateUri: string): void => {
      if (visited.has(candidateUri)) {
        return;
      }
      visited.add(candidateUri);
      const state = this.files.get(candidateUri);
      if (!state) {
        return;
      }
      nodes.set(candidateUri, this.interfaceFingerprintsByUri.get(candidateUri) ?? semanticInterfaceFingerprint(state));
      const dependencies = this.importDependenciesByUri.get(candidateUri);
      for (const path of [...(dependencies?.paths ?? [])].sort()) {
        const dependencyPathKey = pathKey(path);
        const dependencyUri = this.pathToUri.get(dependencyPathKey);
        edges.add(`${candidateUri}\0path\0${dependencyPathKey}\0${dependencyUri ?? "<missing>"}`);
        if (dependencyUri) {
          visit(dependencyUri);
        }
      }
      for (const directory of [...(dependencies?.directories ?? [])].sort()) {
        const directoryKey = pathKey(directory);
        edges.add(`${candidateUri}\0directory\0${directoryKey}`);
        const dependencyUris = [...this.files.values()]
          .filter((dependency) => pathKey(dirname(dependency.path)) === directoryKey)
          .map((dependency) => dependency.uri)
          .sort();
        for (const dependencyUri of dependencyUris) {
          edges.add(`${candidateUri}\0wildcard\0${dependencyUri}`);
          visit(dependencyUri);
        }
      }
    };
    visit(uri);
    const result = fingerprint([
      [...nodes].sort(([left], [right]) => left.localeCompare(right)),
      [...edges].sort(),
    ]);
    this.closureFingerprintCache.set(uri, result);
    return result;
  }

  private semanticOutwardFingerprint(uri: string): string {
    const cached = this.outwardClosureFingerprintCache.get(uri);
    if (cached) {
      return cached;
    }
    const root = this.files.get(uri);
    if (!root) {
      return fingerprint([]);
    }
    const nodes = new Map<string, string>();
    const edges = new Set<string>();
    const visited = new Set<string>();
    const visit = (candidateUri: string, includeRestrictedInterface: boolean): void => {
      if (visited.has(candidateUri)) {
        return;
      }
      visited.add(candidateUri);
      const state = this.files.get(candidateUri);
      if (!state) {
        return;
      }
      if (includeRestrictedInterface) {
        nodes.set(candidateUri, this.outwardDependencyFingerprintsByUri.get(candidateUri) ?? outwardDependencyInterfaceFingerprint(state));
      }
      const dependencies = this.importDependenciesByUri.get(candidateUri);
      for (const path of [...(dependencies?.paths ?? [])].sort()) {
        const dependencyPathKey = pathKey(path);
        const dependencyUri = this.pathToUri.get(dependencyPathKey);
        edges.add(`${candidateUri}\0path\0${dependencyPathKey}\0${dependencyUri ?? "<missing>"}`);
        if (dependencyUri) {
          visit(dependencyUri, true);
        }
      }
      for (const directory of [...(dependencies?.directories ?? [])].sort()) {
        const directoryKey = pathKey(directory);
        edges.add(`${candidateUri}\0directory\0${directoryKey}`);
        const dependencyUris = [...this.files.values()]
          .filter((dependency) => pathKey(dirname(dependency.path)) === directoryKey)
          .map((dependency) => dependency.uri)
          .sort();
        for (const dependencyUri of dependencyUris) {
          edges.add(`${candidateUri}\0wildcard\0${dependencyUri}`);
          visit(dependencyUri, true);
        }
      }
    };
    visit(uri, false);
    const result = fingerprint([
      this.interfaceFingerprintsByUri.get(uri) ?? semanticInterfaceFingerprint(root),
      [...nodes].sort(([left], [right]) => left.localeCompare(right)),
      [...edges].sort(),
    ]);
    this.outwardClosureFingerprintCache.set(uri, result);
    return result;
  }

  private importerUrisFor(target: FileState): string[] {
    const targetPath = pathKey(target.path);
    const targetDir = pathKey(dirname(target.path));
    const result = new Set<string>();
    for (const uri of this.importedPathToUris.get(targetPath) ?? []) {
      if (uri !== target.uri && this.files.has(uri)) {
        result.add(uri);
      }
    }
    for (const uri of this.wildcardImportDirToUris.get(targetDir) ?? []) {
      if (uri !== target.uri && this.files.has(uri)) {
        result.add(uri);
      }
    }
    return [...result];
  }

  private moduleNeedsImplicitStoreable(module: ModuleDeclNode): boolean {
    return module.body.some((node) => node.kind === "ClassDecl" && !node.parent && node.name !== "Storeable")
      && !module.body.some((node) => node.kind === "ClassDecl" && node.name === "Storeable");
  }

  private requireMainDiagnosticFor(state: FileState): VelaSettings["requireMainDiagnostic"] {
    if (this.settings.requireMainDiagnostic === "off") {
      return "off";
    }
    if (this.settings.requireMainDiagnostic === "currentFile") {
      return state.open ? "currentFile" : "off";
    }
    if (!this.settings.workspaceEntry) {
      return "off";
    }
    return pathKey(state.path) === pathKey(resolve(this.projectRoot(), this.settings.workspaceEntry)) ? "workspaceEntry" : "off";
  }

  private resolveImport(imp: ImportDeclNode, fromUri?: string): ModuleDeclNode[] {
    if (imp.wildcard || imp.modules.includes("*")) {
      const result: ModuleDeclNode[] = [];
      for (const root of this.importRoots(imp.package, fromUri)) {
        let dir = root;
        for (const segment of imp.package) {
          dir = join(dir, segment);
        }
        if (!this.isDirectory(dir)) {
          continue;
        }
        for (const file of collectVelaFiles(dir, { recursive: false })) {
          const state = this.ensureFileByPath(file);
          const module = state?.parse.program.modules[0];
          if (module) {
            result.push(module);
          }
        }
      }
      return result;
    }
    const result: ModuleDeclNode[] = [];
    for (const moduleName of imp.modules) {
      const state = this.moduleForImport(imp, moduleName, fromUri);
      const module = state?.parse.program.modules.find((candidate) => candidate.name === moduleName)
        ?? state?.parse.program.modules[0];
      if (module) {
        result.push(module);
      }
    }
    return result;
  }

  private importCandidatePaths(packageSegments: string[], moduleName: string, fromUri?: string): string[] {
    return this.importPackageDirectories(packageSegments, fromUri).map((path) => join(path, `${moduleName}.vl`));
  }

  private importPackageDirectories(packageSegments: string[], fromUri?: string): string[] {
    return this.importRoots(packageSegments, fromUri).map((root) => {
      let path = root;
      for (const segment of packageSegments) {
        path = join(path, segment);
      }
      return normalize(path);
    });
  }

  private importRoots(packageSegments: string[], fromUri?: string): string[] {
    const roots = new Set<string>();
    if (packageSegments[0] === "stdlib") {
      roots.add(dirname(this.stdlibDirectory()));
      return [...roots];
    }
    for (const root of fromUri ? this.projectRootsForUri(fromUri) : this.workspaceRoots()) {
      roots.add(root);
    }
    if (packageSegments.length === 0) {
      roots.add(dirname(this.stdlibDirectory()));
    }
    return [...roots];
  }

  private importBaseRoots(): string[] {
    return uniquePaths([...this.workspaceRoots(), dirname(this.stdlibDirectory())]).sort((a, b) => b.length - a.length);
  }

  private workspaceRoots(): string[] {
    if (this.settings.projectRoot) {
      return [this.projectRootPath];
    }
    if (this.workspaceFolders.length > 0) {
      return this.workspaceFolders;
    }
    return this.useRepoRootFallback ? [this.repoRoot] : [];
  }

  private resolveSettingPath(path: string, base = this.workspaceFolders[0] ?? this.repoRoot): string {
    return normalize(isAbsolute(path) ? path : resolve(base, path));
  }

  private findRepoRoot(): string {
    for (const folder of this.workspaceFolders) {
      if (existsSync(join(folder, "src", "lexer", "lexer.py")) && existsSync(join(folder, "stdlib"))) {
        return folder;
      }
    }
    if (existsSync(join(this.serverRoot, "..", "..", "src", "lexer", "lexer.py"))) {
      return resolve(this.serverRoot, "..", "..");
    }
    return this.workspaceFolders[0] ?? resolve(this.serverRoot, "..", "..");
  }

  private isDefaultLibraryPath(path: string): boolean {
    return isPathInside(this.stdlibDirectory(), path);
  }

  private isIndexedPath(path: string): boolean {
    return [...this.workspaceRoots(), this.stdlibDirectory()].some((root) => isPathInside(root, path));
  }

  private removeClosedFilesLostDuringIndex(errors: WorkspaceIndexError[]): string[] {
    const affectedImporters = new Set<string>();
    for (const [uri, state] of [...this.files]) {
      if (state.open) {
        continue;
      }
      try {
        if (statSync(state.path).isFile()) {
          continue;
        }
        errors.push(indexError(state.path, "stat", new Error("path is no longer a regular file")));
      } catch (error) {
        errors.push(indexError(state.path, "stat", error));
      }
      for (const importerUri of this.importerUrisFor(state)) {
        affectedImporters.add(importerUri);
      }
      this.removeFile(uri, false);
    }
    return [...affectedImporters];
  }

  private isDirectory(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch (error) {
      this.indexingErrors?.push(indexError(path, "stat", error));
      return false;
    }
  }
}

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

function removeFromSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (!set) {
    return;
  }
  set.delete(value);
  if (set.size === 0) {
    map.delete(key);
  }
}

function pathKey(path: string): string {
  const normalized = normalize(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isAuthoritativeVersion(incoming: number | undefined, current: number | undefined): boolean {
  if (current === undefined) {
    return true;
  }
  return incoming !== undefined && incoming > current;
}

function uniquePaths(paths: Iterable<string>): string[] {
  const unique = new Map<string, string>();
  for (const path of paths) {
    const normalized = normalize(path);
    unique.set(pathKey(normalized), normalized);
  }
  return [...unique.values()];
}

function indexError(path: string, operation: WorkspaceIndexError["operation"], error: unknown): WorkspaceIndexError {
  return {
    path: normalize(path),
    operation,
    message: error instanceof Error ? error.message : String(error),
  };
}

function mergeSettings(base: VelaSettings, patch: Partial<VelaSettings>): VelaSettings {
  return {
    ...base,
    ...patch,
    inlayHints: { ...base.inlayHints, ...patch.inlayHints },
    formatting: { ...base.formatting, ...patch.formatting },
    devCommands: { ...base.devCommands, ...patch.devCommands },
  };
}

const IGNORED_WORKSPACE_DIRECTORY_NAMES = new Set([
  ".git",
  ".pytest_cache",
  ".venv",
  ".vscode-test",
  "coverage",
  "dist",
  "node_modules",
]);

function collectVelaFiles(root: string, options: {
  recursive?: boolean;
  ignorePackagedExtensionAssets?: boolean;
  errors?: WorkspaceIndexError[];
} = {}): string[] {
  const recursive = options.recursive ?? true;
  const result: string[] = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    options.errors?.push(indexError(root, "readDirectory", error));
    return result;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && isIgnoredWorkspaceDirectory(path, entry.name, options.ignorePackagedExtensionAssets === true)) {
      continue;
    }
    if (entry.isDirectory() && recursive) {
      result.push(...collectVelaFiles(path, options));
    } else if (entry.isFile() && entry.name.endsWith(".vl")) {
      result.push(normalize(path));
    }
  }
  return result;
}

function isIgnoredWorkspaceDirectory(path: string, name: string, ignorePackagedExtensionAssets: boolean): boolean {
  if (IGNORED_WORKSPACE_DIRECTORY_NAMES.has(name)) {
    return true;
  }
  if (!ignorePackagedExtensionAssets) {
    return false;
  }
  const parts = normalize(path).split(/[\\/]+/u);
  for (let i = 0; i < parts.length - 2; i++) {
    if (parts[i] === "external" && parts[i + 1] === "extensions" && parts[i + 2] === "vela-vsc-extension") {
      return true;
    }
  }
  return false;
}

function semanticInterfaceFingerprint(state: FileState): string {
  return fingerprint([
    state.defaultLibrary,
    state.parse.program.modules.map((module) => ({
      name: module.name,
      documentation: module.documentation,
      imports: module.imports.map((imp) => ({
        package: imp.package,
        modules: imp.modules,
        wildcard: imp.wildcard,
      })),
      declarations: module.body.map(declarationInterface),
    })),
  ]);
}

function outwardDependencyInterfaceFingerprint(state: FileState): string {
  return fingerprint([
    state.defaultLibrary,
    state.parse.program.modules.map((module) => ({
      name: module.name,
      documentation: module.documentation,
      imports: module.imports.map((imp) => ({
        package: imp.package,
        modules: imp.modules,
        wildcard: imp.wildcard,
      })),
      declarations: module.body.map((declaration) => {
        switch (declaration.kind) {
          case "AliasDecl":
          case "ClassDecl":
          case "TypeDecl":
            return declarationInterface(declaration);
          case "FunctionDecl":
            return { kind: declaration.kind, name: declaration.name, documentation: declaration.documentation };
          case "VarDecl":
            return {
              kind: declaration.kind, name: declaration.name, documentation: declaration.documentation,
              staticObject: declaration.tags.includes("static"),
              staticDeclaration: declaration.tags.includes("static") ? variableInterface(declaration) : undefined,
            };
          case "ImportDecl":
            return declarationInterface(declaration);
        }
      }),
    })),
  ]);
}

function declarationInterface(declaration: DeclNode): unknown {
  switch (declaration.kind) {
    case "ImportDecl":
      return {
        kind: declaration.kind,
        documentation: declaration.documentation,
        package: declaration.package,
        modules: declaration.modules,
        wildcard: declaration.wildcard,
      };
    case "AliasDecl":
      return {
        kind: declaration.kind,
        name: declaration.name,
        documentation: declaration.documentation,
        targetType: typeInterface(declaration.targetType),
      };
    case "VarDecl":
      return variableInterface(declaration);
    case "FunctionDecl":
      return functionInterface(declaration);
    case "ClassDecl":
      return {
        kind: declaration.kind,
        name: declaration.name,
        documentation: declaration.documentation,
        parent: declaration.parent,
        fields: declaration.fields.filter((field) => !field.generated).map(variableInterface),
        methods: declaration.methods.filter((method) => !method.generated).map(functionInterface),
        onAlloc: declaration.onAlloc && !declaration.onAlloc.generated ? functionInterface(declaration.onAlloc) : undefined,
        booleanConstructorBody: declaration.name === "Bool" ? sourceExpressionInterface(declaration.onAlloc?.body) : undefined,
        onFree: declaration.onFree && !declaration.onFree.generated ? functionInterface(declaration.onFree) : undefined,
      };
    case "TypeDecl":
      return {
        kind: declaration.kind,
        name: declaration.name,
        documentation: declaration.documentation,
        parent: declaration.parent,
        methods: declaration.methods.filter((method) => !method.generated).map(functionInterface),
      };
  }
}

function variableInterface(variable: VarDeclNode): unknown {
  return {
    kind: variable.kind,
    name: variable.name,
    documentation: variable.documentation,
    type: typeInterface(variable.typeExpr),
    tags: variable.tags,
    initializer: variable.tags.includes("static") ? sourceExpressionInterface(variable.initializer) : undefined,
  };
}

function sourceExpressionInterface(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sourceExpressionInterface);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !["range", "nameRange", "classNameRange", "inferredType", "declaredType"].includes(key))
    .map(([key, child]) => [key, sourceExpressionInterface(child)]));
}

function functionInterface(fn: FunctionDeclNode): unknown {
  return {
    kind: fn.kind,
    name: fn.name,
    documentation: fn.documentation,
    returnType: typeInterface(fn.returnType),
    params: fn.params.map((param) => ({
      name: param.name,
      type: typeInterface(param.typeExpr),
    })),
    isSkeleton: fn.isSkeleton,
  };
}

function typeInterface(type: TypeExprNode): unknown {
  switch (type.kind) {
    case "NamedType":
      return { kind: type.kind, name: type.name };
    case "PtrType":
      return { kind: type.kind, inner: typeInterface(type.inner) };
    case "MissingType":
      return { kind: type.kind };
  }
}

function fingerprint(value: unknown): string {
  const hash = createHash("sha256");
  hash.update(typeof value === "string" ? value : JSON.stringify(value));
  return hash.digest("base64url");
}

export function uriToPath(uri: string): string {
  if (isFileUri(uri)) {
    const parsed = new URL(uri);
    if (parsed.search || parsed.hash) {
      throw new TypeError("file URI must not contain a query or fragment");
    }
    return normalize(fileURLToPath(parsed));
  }
  return normalize(isAbsolute(uri) ? uri : resolve(uri));
}

function isFileUri(uri: string): boolean {
  return /^file:/iu.test(uri);
}

function relativePath(root: string, path: string): string {
  const normalizedRoot = normalize(root);
  const normalizedPath = normalize(path);
  const rel = pathRelative(normalizedRoot, normalizedPath);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : normalizedPath;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = pathRelative(resolve(root), resolve(candidate));
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}
