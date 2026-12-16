import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative as pathRelative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DiagnosticSeverity, Position } from "vscode-languageserver/node";
import { Lexer } from "../vela/lexer.js";
import {
  AnalysisResult,
  DeclNode,
  FunctionDeclNode,
  GenericParamNode,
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

/** The module files and folders an analysis looked for, found or not: what can change its result. */
interface ImportDependencySet {
  paths: Set<string>;
  directories: Set<string>;
}

/** What a module path names under the roots of a file (`ModuleResolver.find`). */
export interface ResolvedModulePath {
  kind: "file" | "folder";
  path: string;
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
  /** Methods and fields of each class or `type`, keyed by its symbol id. */
  membersByClass: Map<string, VelaSymbol[]>;
}

function appendTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

export class WorkspaceIndex {
  private readonly files = new Map<string, FileState>();
  private readonly pathToUri = new Map<string, string>();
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
  /** Whether a path lies in the stdlib folder; the folder changes only with `configure`. */
  private readonly defaultLibraryByPath = new Map<string, boolean>();
  private readonly defaultLibraryByUri = new Map<string, boolean>();
  /** The known files of each directory (by `pathKey`), sorted; rebuilt after `files` changes. */
  private urisByDirectoryKey: Map<string, string[]> | undefined;
  private workspaceFolders: string[] = [];
  private settings: VelaSettings = DEFAULT_SETTINGS;
  private repoRoot: string;
  private projectRootPath: string;
  private useRepoRootFallback = true;
  private semanticConfigurationFingerprint = "";
  private indexingErrors: WorkspaceIndexError[] | undefined;
  /**
   * What the analyses of one `indexWorkspace` pass ask of the file system and of the roots: the
   * pass analyzes a snapshot of the workspace, so each answer holds until the pass ends.
   */
  private passAnswers: { pathKinds: Map<string, PathKind>; importRoots: Map<string, string[]> } | undefined;

  constructor(private readonly serverRoot: string) {
    this.repoRoot = resolve(serverRoot, "..", "..");
    this.projectRootPath = this.repoRoot;
  }

  configure(workspaceFolders: string[], settings: Partial<VelaSettings>, options: WorkspaceIndexConfigureOptions = {}): void {
    this.workspaceFolders = uniquePaths(workspaceFolders);
    this.useRepoRootFallback = options.useRepoRootFallback ?? true;
    this.settings = mergeSettings(DEFAULT_SETTINGS, settings);
    this.repoRoot = this.findRepoRoot();
    this.defaultLibraryByPath.clear();
    this.defaultLibraryByUri.clear();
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
      this.passAnswers = { pathKinds: new Map(), importRoots: new Map() };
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
      // The pass's answers predate the removals: the importers look at the disk again.
      this.passAnswers = { pathKinds: new Map(), importRoots: new Map() };
      this.analyzeAffectedFiles(importersOfLateRemovals, true);
      return { files: this.files.size, errors: [...errors] };
    } finally {
      this.indexingErrors = undefined;
      this.passAnswers = undefined;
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
    this.urisByDirectoryKey = undefined;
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
    const dependents = state && reanalyze ? this.importerUrisFor(state, true) : [];
    if (state) {
      this.pathToUri.delete(pathKey(state.path));
    }
    this.removeImportDependencyMappings(canonicalUri);
    this.removeAnalysisMappings(canonicalUri);
    this.files.delete(canonicalUri);
    this.urisByDirectoryKey = undefined;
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
   * Compiling a file checks every file its analysis loaded, so errors there fail this file too:
   * reported on the name or import of this file that first reached them. Computed when queried:
   * dependency edits change it without reanalysis.
   */
  private importedModuleErrors(state: FileState): VelaDiagnostic[] {
    const byTrigger = new Map<string, { range: VelaDiagnostic["range"]; errors: { file: FileState; diagnostic: VelaDiagnostic }[] }>();
    for (const dependency of state.analysis.dependencies) {
      const file = this.files.get(dependency.uri);
      if (!file) {
        continue;
      }
      // A dependency loaded only to resolve imports may not have been analyzed yet.
      this.analyzeFile(file.uri);
      const key = `${dependency.range.start.offset}:${dependency.range.end.offset}`;
      const entry = byTrigger.get(key) ?? { range: dependency.range, errors: [] };
      byTrigger.set(key, entry);
      for (const diagnostic of file.analysis.diagnostics) {
        // An imported file needs no entry point of its own.
        if (diagnostic.severity === DiagnosticSeverity.Error && diagnostic.code !== "vela.sem.missingMain") {
          entry.errors.push({ file, diagnostic });
        }
      }
    }
    const diagnostics: VelaDiagnostic[] = [];
    for (const { range, errors } of byTrigger.values()) {
      const first = errors[0];
      if (!first) {
        continue;
      }
      const moduleName = first.file.parse.program.modules.map((module) => module.name).join(", ");
      diagnostics.push({
        code: "vela.sem.importedModuleError",
        message: `imported module '${moduleName}' has errors: ${first.diagnostic.message}`,
        severity: DiagnosticSeverity.Error,
        range,
        related: errors.map(({ diagnostic }) => ({ message: diagnostic.message, range: diagnostic.range })),
      });
    }
    return diagnostics;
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
        if (symbol.ownerId !== undefined) {
          appendTo(lookup.membersByClass, symbol.ownerId, symbol);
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

  /**
   * `ModuleResolver.find` under the roots of `fromUri`: the module file `segments` names in the
   * first root that has it, else the first such folder. `probes` collects every path looked at.
   */
  resolveModulePath(segments: string[], fromUri: string, probes?: ImportDependencySet): ResolvedModulePath | undefined {
    if (segments.length === 0) {
      return undefined;
    }
    const roots = this.importRoots(segments, fromUri);
    for (const root of roots) {
      const path = normalize(join(root, ...segments.slice(0, -1), `${segments.at(-1)}.vl`));
      probes?.paths.add(path);
      if (this.pathToUri.has(pathKey(path)) || this.pathKind(path) === "file") {
        return { kind: "file", path };
      }
    }
    for (const root of roots) {
      const path = normalize(join(root, ...segments));
      probes?.directories.add(path);
      if (this.pathKind(path) === "directory" || this.knownFilesUnder(path).length > 0) {
        return { kind: "folder", path };
      }
    }
    return undefined;
  }

  /** Paths of the known files (open buffers included, even unsaved) anywhere under `folder`. */
  private knownFilesUnder(folder: string): string[] {
    const prefix = pathKey(join(folder, sep));
    return [...this.pathToUri].filter(([key]) => key.startsWith(prefix)).map(([, uri]) => uriToPath(uri));
  }

  /** The module file that `segments` names from `fromUri`, parsed. */
  moduleFile(segments: string[], fromUri: string, probes?: ImportDependencySet): FileState | undefined {
    const found = this.resolveModulePath(segments, fromUri, probes);
    return found?.kind === "file" ? this.ensureFileByPath(found.path) : undefined;
  }

  /** `ModuleResolver.folder_modules`: names of the module files directly in folder `segments`, sorted. */
  folderModules(segments: string[], fromUri: string, probes?: ImportDependencySet): string[] {
    for (const root of this.importRoots(segments, fromUri)) {
      const path = normalize(join(root, ...segments));
      probes?.directories.add(path);
      const known = this.knownFilesUnder(path).map((file) => relativePath(path, file)).filter((rel) => !rel.includes(sep) && rel.endsWith(".vl"));
      if (this.pathKind(path) === "directory" || known.length > 0) {
        const onDisk = directoryEntries(path).filter((entry) => entry.isFile() && entry.name.endsWith(".vl")).map((entry) => entry.name);
        return [...new Set([...onDisk, ...known].map((name) => name.slice(0, -3)))].sort();
      }
    }
    return [];
  }

  /** Folders and module files directly under `prefix` in every root of `fromUri`, for completion. */
  importPackageSegments(prefix: string[], fromUri: string, kind: "any" | "directory" | "module" = "any"): string[] {
    // A path may start at the stdlib folder from every file.
    const result = new Set<string>(prefix.length === 0 && kind !== "module" ? ["stdlib"] : []);
    for (const root of this.importRoots(prefix, fromUri)) {
      for (const entry of directoryEntries(join(root, ...prefix))) {
        if (entry.isDirectory() && kind !== "module" && !IGNORED_WORKSPACE_DIRECTORY_NAMES.has(entry.name)) {
          result.add(entry.name);
        } else if (entry.isFile() && entry.name.endsWith(".vl") && kind !== "directory") {
          result.add(entry.name.slice(0, -3));
        }
      }
    }
    return [...result].sort();
  }

  /**
   * The module paths of every module file other than `requesterUri` declaring a `[[visible]]`
   * top-level element named `name`: the workspace first, then the stdlib.
   */
  importableElements(name: string, requesterUri: string): string[][] {
    const requester = this.canonicalUri(requesterUri);
    const result: { modulePath: string[]; defaultLibrary: boolean }[] = [];
    for (const state of this.files.values()) {
      const [module, ...others] = state.parse.program.modules;
      const modulePath = this.importPathForUri(state.uri);
      if (state.uri === requester || !module || others.length > 0 || modulePath?.at(-1) !== module.name) {
        continue;
      }
      if (module.body.some((decl) => decl.kind !== "ModuleDecl" && decl.name === name && decl.tags.includes("visible"))) {
        result.push({ modulePath, defaultLibrary: state.defaultLibrary });
      }
    }
    return result
      .sort((left, right) => Number(left.defaultLibrary) - Number(right.defaultLibrary) || left.modulePath.join("::").localeCompare(right.modulePath.join("::")))
      .map(({ modulePath }) => modulePath);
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

  /** The module path that names the file `uri` from its nearest root: `pkg::geo` for `<root>/pkg/geo.vl`. */
  importPathForUri(uri: string): string[] | undefined {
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
      if (parts.length > 0) {
        return parts;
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
    this.urisByDirectoryKey = undefined;
    this.pathToUri.set(pathKey(normalized), uri);
    return state;
  }

  private fileUriForPath(path: string): string {
    const normalized = normalize(path);
    return this.pathToUri.get(pathKey(normalized)) ?? pathToFileURL(normalized).toString();
  }

  private parseText(uri: string, path: string, text: string, open: boolean, version?: number): FileState {
    this.removeAnalysisMappings(uri);
    // A fresh parse owns a fresh AnalysisResult object even when source bytes
    // are unchanged. Do not let the old fingerprint skip repopulating it.
    this.analysisFingerprintsByUri.delete(uri);
    const lexer = new Lexer(text, uri);
    const lexed = lexer.tokenize();
    const parse = parseVela(text, uri, lexed.tokens, lexed.diagnostics, lexed.allTokens);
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
        moduleScopes: [],
        dependencies: [],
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
    return state;
  }

  private pruneClosedFilesOutside(indexedPaths: Set<string>): void {
    for (const [uri, state] of [...this.files]) {
      if (!state.open && !indexedPaths.has(pathKey(state.path))) {
        this.removeFile(uri, false);
      }
    }
  }

  /** Record what the latest analysis of `uri` looked for; true when that changed. */
  private registerImportDependencyMappings(uri: string, dependencies: ImportDependencySet): boolean {
    const previous = this.importDependenciesByUri.get(uri);
    const changed = !previous || !sameKeys(previous.paths, dependencies.paths) || !sameKeys(previous.directories, dependencies.directories);
    this.removeImportDependencyMappings(uri);
    this.importDependenciesByUri.set(uri, dependencies);
    for (const path of dependencies.paths) {
      addToSetMap(this.importedPathToUris, pathKey(path), uri);
    }
    for (const directory of dependencies.directories) {
      addToSetMap(this.wildcardImportDirToUris, pathKey(directory), uri);
    }
    return changed;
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

  private analysisFingerprint(state: FileState): string {
    return fingerprint([
      this.sourceFingerprintsByUri.get(state.uri) ?? fingerprint(state.text),
      this.semanticClosureFingerprint(state.uri),
      this.semanticConfigurationFingerprint,
      this.requireMainDiagnosticFor(state),
    ]);
  }

  private analyzeFile(uri: string, force = false): boolean {
    const state = this.files.get(uri);
    if (!state) {
      return false;
    }
    if (!force && this.importDependenciesByUri.has(uri) && this.analysisFingerprintsByUri.get(uri) === this.analysisFingerprint(state)) {
      return false;
    }
    const previousSurfaceFingerprint = this.analyzedSurfaceFingerprintsByUri.get(uri);
    this.removeAnalysisMappings(uri);
    // Only this file's own lookups are its dependencies: a module it loaded has its own, and a
    // change there reaches this file through that module's surface.
    const probes: ImportDependencySet = { paths: new Set(), directories: new Set() };
    const env: SemanticEnvironment = {
      findPath: (segments, direct) => {
        const found = this.resolveModulePath(segments, uri, direct ? probes : undefined);
        return found && { kind: found.kind, uri: found.kind === "file" ? this.fileUriForPath(found.path) : pathToFileURL(found.path).toString() };
      },
      loadFile: (segments, direct) => {
        const file = this.moduleFile(segments, uri, direct ? probes : undefined);
        return file && { uri: file.uri, path: file.path, parse: file.parse };
      },
      folderModules: (segments, direct) => this.folderModules(segments, uri, direct ? probes : undefined),
      searchedRoots: (segments) => this.importRoots(segments, uri),
      isDefaultLibraryUri: (candidateUri) => this.isDefaultLibraryUri(candidateUri),
      modulePath: (candidateUri) => this.importPathForUri(candidateUri),
      requireMainDiagnostic: this.requireMainDiagnosticFor(state),
    };
    state.analysis = analyzeVela(state.parse, env);
    this.registerAnalysisMappings(state);
    if (this.registerImportDependencyMappings(uri, probes)) {
      // The dependency graph changed: every closure through this file is stale.
      this.closureFingerprintCache.clear();
      this.outwardClosureFingerprintCache.clear();
    }
    // A loaded module's own lookups carry its changes to this file: map them once.
    for (const dependency of state.analysis.dependencies) {
      if (!this.importDependenciesByUri.has(dependency.uri)) {
        this.analyzeFile(dependency.uri);
      }
    }
    // The surface reaches each file of a probed folder with that file's own lookups: map them all
    // first, or the surface would change with the order the workspace's files are analyzed in.
    const attempted = new Set<string>();
    for (let unmapped = this.outwardClosure(uri).unmapped; unmapped.some((candidate) => !attempted.has(candidate)); unmapped = this.outwardClosure(uri).unmapped) {
      for (const candidate of unmapped) {
        if (!attempted.has(candidate)) {
          attempted.add(candidate);
          this.analyzeFile(candidate);
        }
      }
    }
    const surfaceFingerprint = this.semanticOutwardFingerprint(uri);
    this.analysisFingerprintsByUri.set(uri, this.analysisFingerprint(state));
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
      const created = !this.analyzedSurfaceFingerprintsByUri.has(uri);
      const surfaceChanged = this.analyzeFile(uri, forced.has(uri));
      const state = this.files.get(uri);
      if (!state || !surfaceChanged) {
        continue;
      }
      for (const importerUri of this.importerUrisFor(state, created)) {
        if (!seen.has(importerUri)) {
          queue.push(importerUri);
        }
      }
    }
  }

  private urisInDirectory(directoryKey: string): string[] {
    if (!this.urisByDirectoryKey) {
      const byDirectory = new Map<string, string[]>();
      for (const state of this.files.values()) {
        const key = pathKey(dirname(state.path));
        byDirectory.set(key, [...(byDirectory.get(key) ?? []), state.uri]);
      }
      for (const uris of byDirectory.values()) {
        uris.sort();
      }
      this.urisByDirectoryKey = byDirectory;
    }
    return this.urisByDirectoryKey.get(directoryKey) ?? [];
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
        const dependencyUris = this.urisInDirectory(directoryKey);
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
    const { nodes, edges } = this.outwardClosure(uri);
    const result = fingerprint([
      this.interfaceFingerprintsByUri.get(uri) ?? semanticInterfaceFingerprint(root),
      [...nodes].sort(([left], [right]) => left.localeCompare(right)),
      [...edges].sort(),
    ]);
    this.outwardClosureFingerprintCache.set(uri, result);
    return result;
  }

  /** What importers of `uri` reach: the files, their outward interfaces, and the lookups between them; `unmapped` are the reached files never analyzed. */
  private outwardClosure(uri: string): { nodes: Map<string, string>; edges: Set<string>; unmapped: string[] } {
    const unmapped: string[] = [];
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
      if (!dependencies) {
        unmapped.push(candidateUri);
      }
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
        const dependencyUris = this.urisInDirectory(directoryKey);
        for (const dependencyUri of dependencyUris) {
          edges.add(`${candidateUri}\0wildcard\0${dependencyUri}`);
          visit(dependencyUri, true);
        }
      }
    };
    visit(uri, false);
    return { nodes, edges, unmapped };
  }

  /**
   * Files whose analysis looked for `target`'s path, or for a folder holding it at any depth: a
   * new folder makes paths through it resolve, so its files' arrival changes those analyses.
   */
  /**
   * The files whose analysis looked at `target`: by its path, and, when the file appeared or
   * disappeared (`existenceChanged`), through a folder probe above it. A folder probe sees which
   * files exist, not what they declare: an edit reaches the files that load them by path.
   */
  private importerUrisFor(target: FileState, existenceChanged: boolean): string[] {
    const result = new Set<string>(this.importedPathToUris.get(pathKey(target.path)) ?? []);
    for (let directory = dirname(target.path); existenceChanged; directory = dirname(directory)) {
      for (const uri of this.wildcardImportDirToUris.get(pathKey(directory)) ?? []) {
        result.add(uri);
      }
      if (dirname(directory) === directory) {
        break;
      }
    }
    result.delete(target.uri);
    return [...result].filter((uri) => this.files.has(uri));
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

  /**
   * `ModuleResolver._candidate_roots`: the project roots of `fromUri`, then the stdlib root for
   * a path that starts at `stdlib`.
   */
  /** A file, a directory or nothing at `path`: asked once per path in an `indexWorkspace` pass. */
  private pathKind(path: string): PathKind {
    const key = this.passAnswers ? pathKey(path) : undefined;
    const known = key === undefined ? undefined : this.passAnswers!.pathKinds.get(key);
    if (known) {
      return known;
    }
    const kind = statPathKind(path);
    if (key !== undefined) {
      this.passAnswers!.pathKinds.set(key, kind);
    }
    return kind;
  }

  private importRoots(segments: string[], fromUri: string): string[] {
    const key = `${fromUri}\u0000${segments[0] === "stdlib"}`;
    const known = this.passAnswers?.importRoots.get(key);
    if (known) {
      return [...known];
    }
    const roots = this.computeImportRoots(segments, fromUri);
    this.passAnswers?.importRoots.set(key, roots);
    return [...roots];
  }

  private computeImportRoots(segments: string[], fromUri: string): string[] {
    const roots = uniquePaths(this.projectRootsForUri(fromUri));
    const stdlibRoot = normalize(dirname(this.stdlibDirectory()));
    if (segments[0] === "stdlib" && !roots.some((root) => pathKey(root) === pathKey(stdlibRoot))) {
      roots.push(stdlibRoot);
    }
    return roots;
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

  private isDefaultLibraryUri(uri: string): boolean {
    let inside = this.defaultLibraryByUri.get(uri);
    if (inside === undefined) {
      inside = this.isDefaultLibraryPath(uriToPath(uri));
      this.defaultLibraryByUri.set(uri, inside);
    }
    return inside;
  }

  private isDefaultLibraryPath(path: string): boolean {
    let inside = this.defaultLibraryByPath.get(path);
    if (inside === undefined) {
      inside = isPathInside(this.stdlibDirectory(), path);
      this.defaultLibraryByPath.set(path, inside);
    }
    return inside;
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
      for (const importerUri of this.importerUrisFor(state, true)) {
        affectedImporters.add(importerUri);
      }
      this.removeFile(uri, false);
    }
    return [...affectedImporters];
  }
}

type PathKind = "file" | "directory" | "none";

function statPathKind(path: string): PathKind {
  try {
    // A missing path is the common answer for lookups: no exception for it.
    const stats = statSync(path, { throwIfNoEntry: false });
    return stats?.isFile() ? "file" : stats?.isDirectory() ? "directory" : "none";
  } catch {
    return "none";
  }
}

function directoryEntries(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

function sameKeys(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((key) => right.has(key));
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
  return fingerprint([state.defaultLibrary, state.parse.program.modules.map((module) => moduleInterface(module, declarationInterface))]);
}

/** What importers see of a file's dependencies: their types, static objects and module shape. */
function outwardDependencyInterfaceFingerprint(state: FileState): string {
  return fingerprint([
    state.defaultLibrary,
    state.parse.program.modules.map((module) => moduleInterface(module, (declaration) => {
      switch (declaration.kind) {
        case "FunctionDecl":
          return { kind: declaration.kind, name: declaration.name, documentation: declaration.documentation, tags: declaration.tags };
        case "VarDecl":
          return { kind: declaration.kind, name: declaration.name, documentation: declaration.documentation, tags: declaration.tags };
        default:
          return declarationInterface(declaration);
      }
    })),
  ]);
}

function moduleInterface(module: ModuleDeclNode, declaration: (node: Exclude<DeclNode, ModuleDeclNode>) => unknown): unknown {
  return {
    name: module.name,
    tags: module.tags,
    documentation: module.documentation,
    imports: module.imports.map((imp) => imp.items.map((item) => ({ path: item.path, glob: item.glob }))),
    declarations: module.body.map((node) => node.kind === "ModuleDecl" ? moduleInterface(node, declaration) : declaration(node)),
  };
}

function declarationInterface(declaration: DeclNode): unknown {
  switch (declaration.kind) {
    case "ModuleDecl":
      return moduleInterface(declaration, declarationInterface);
    case "AliasDecl":
      return {
        kind: declaration.kind,
        name: declaration.name,
        tags: declaration.tags,
        documentation: declaration.documentation,
        targetType: typeInterface(declaration.targetType),
      };
    case "PrimitiveDecl":
      return { kind: declaration.kind, name: declaration.name, tags: declaration.tags, documentation: declaration.documentation, genericParams: genericInterface(declaration.genericParams) };
    case "VarDecl":
      return variableInterface(declaration);
    case "FunctionDecl":
      // A generic body is checked again for each instance an importer names.
      return declaration.genericParams.length ? sourceExpressionInterface(declaration) : functionInterface(declaration);
    case "ClassDecl":
      if (declaration.genericParams.length) {
        return sourceExpressionInterface({ ...declaration, methods: declaration.methods.filter((method) => !method.generated) });
      }
      return {
        kind: declaration.kind,
        name: declaration.name,
        tags: declaration.tags,
        documentation: declaration.documentation,
        parent: declaration.parent && typeInterface(declaration.parent),
        fields: declaration.fields.map(variableInterface),
        methods: declaration.methods.filter((method) => !method.generated).map(functionInterface),
        onAlloc: declaration.onAlloc && functionInterface(declaration.onAlloc),
        onFree: declaration.onFree && functionInterface(declaration.onFree),
      };
    case "TypeDecl":
      return {
        kind: declaration.kind,
        name: declaration.name,
        tags: declaration.tags,
        documentation: declaration.documentation,
        parent: declaration.parent && typeInterface(declaration.parent),
        methods: declaration.methods.map(functionInterface),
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
  };
}

function sourceExpressionInterface(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sourceExpressionInterface);
  if (value instanceof Map) return [...value].map(([key, child]) => [key, sourceExpressionInterface(child)]);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !["range", "nameRange", "inferredType", "declaredType"].includes(key) && !key.endsWith("Range") && !key.endsWith("Ranges"))
    .map(([key, child]) => [key, sourceExpressionInterface(child)]));
}

function functionInterface(fn: FunctionDeclNode): unknown {
  return {
    kind: fn.kind,
    name: fn.name,
    tags: fn.tags,
    documentation: fn.documentation,
    returnType: fn.returnType && typeInterface(fn.returnType),
    params: fn.params.map((param) => ({
      name: param.name,
      type: typeInterface(param.typeExpr),
    })),
    isSkeleton: fn.isSkeleton,
    hasBody: fn.hasBody,
    variadic: fn.variadic,
  };
}

function genericInterface(params: GenericParamNode[]): unknown {
  return params.map((param) => ({ name: param.name, bound: param.bound && typeInterface(param.bound) }));
}

function typeInterface(type: TypeExprNode): unknown {
  return type.kind === "NamedType" ? { kind: type.kind, name: type.name, args: type.args.map(typeInterface) } : { kind: type.kind };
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
