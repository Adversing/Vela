import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  AliasDeclNode,
  AnalysisResult,
  AsmBlockNode,
  AssignmentStmtNode,
  BaseInitNode,
  BinaryExprNode,
  CallExprNode,
  ClassDeclNode,
  ClassFieldInfo,
  ClassType,
  DeclNode,
  ExprNode,
  F16,
  FunctionDeclNode,
  I16,
  I8,
  ImportItemNode,
  InitExprNode,
  InterfaceType,
  MallocExprNode,
  MethodCallExprNode,
  ModuleDeclNode,
  MultiDispatchExprNode,
  NULL_PTR,
  NamedArgumentNode,
  PRIMITIVE_TYPES,
  ParamDeclNode,
  ParseResult,
  StmtNode,
  TypeDeclNode,
  TypeExprNode,
  U0,
  U16,
  U8,
  UNKNOWN,
  UnaryExprNode,
  VarDeclNode,
  VelaDiagnostic,
  VelaRange,
  VelaReference,
  VelaSymbol,
  VelaType,
  isBoolLike,
  isFloat,
  isInteger,
  isNumeric,
  isObjectReference,
  isSubtype,
  typeEquals,
  typeSize,
  typeToString,
  typesCompatible,
} from "./model.js";
import { asmLabels, asmLines, asmNonlocalReferences, asmShiftProblems, collectAsmBlocks, type AsmProblem } from "./inlineAsm.js";
import { Lexer } from "./lexer.js";
import { parseVela } from "./parser.js";

/**
 * The compiler's checker (src/semantic/type_checker.py) for one file of the editor: modules are
 * namespaces keyed by their full path, files load on first use, and groups of modules advance
 * through the checker's phases together. Errors become diagnostics and checking goes on; a
 * name or type that failed resolves to UNKNOWN, which no later rule reports again.
 */

const PRIMITIVE_TO_BOXED: Record<string, string> = { I16: "Int", U16: "Int", I8: "Int", U8: "Char", F16: "Float" };

const BOOL_MODULE = ["stdlib", "types", "bool"];
const STOREABLE_MODULE = ["stdlib", "core", "storeable"];
const BOOL_KEY = "stdlib::types::bool::Bool";
const STOREABLE_KEY = "stdlib::core::storeable::Storeable";

/** Names usable in every module without import, and the stdlib module declaring each. */
export const PRELUDE: Record<string, string[]> = {
  true: BOOL_MODULE,
  false: BOOL_MODULE,
  Bool: BOOL_MODULE,
  Int: ["stdlib", "types", "int"],
  Char: ["stdlib", "types", "char"],
  Float: ["stdlib", "types", "float"],
  String: ["stdlib", "types", "string"],
  Array: ["stdlib", "types", "array"],
  Matrix: ["stdlib", "types", "matrix"],
  NULL: ["stdlib", "types", "null"],
  Storeable: STOREABLE_MODULE,
};

/** Tags each declaration position accepts (`ASM(...)` bindings are checked apart). */
const TAGS_BY_POSITION: Record<string, string[]> = {
  field: ["get", "set", "visible"],
  global: ["static", "visible"],
  function: ["visible"],
  method: ["visible"],
  class: ["visible"],
  type: ["visible"],
  alias: ["visible"],
  "nested module": ["visible"],
  OnAlloc: [],
  OnFree: [],
  "skeleton method": [],
  "top-level module": [],
};
const KNOWN_TAGS = ["get", "set", "visible", "static", "in", "out"];

const RUNTIME_SYMBOLS = ["__syscall", "__vdispatch", "__malloc", "__free", "__heap_start", "__free_list_head", "__syscall_param", "__syscall_id"];

const IMPLICIT_RECEIVER_NAME = "self";
const UNSUPPORTED_RECEIVER_NAME = "this";

/** Group phases, in order: a group reaches each phase for all its modules before the next. */
const DECLARED = 0;
const IMPORTED = 1;
const HEADERS = 2;
const LAYOUT = 3;
const SIGNATURES = 4;
const CHECKED = 5;

/** What a path names under the project and stdlib roots (`ModuleResolver.find`). */
export interface FoundPath {
  kind: "file" | "folder";
  uri: string;
}

/** A module file, parsed: `ModuleResolver.load` before its module checks. */
export interface LoadedFile {
  uri: string;
  /** The file system path the compiler's messages name. */
  path: string;
  parse: ParseResult;
}

/**
 * The files and folders of one analysis, with the compiler's roots (`ModuleResolver`).
 * `direct` says whether a lookup serves the analyzed file itself rather than a module it loaded.
 */
export interface SemanticEnvironment {
  findPath(segments: string[], direct: boolean): FoundPath | undefined;
  /** The module file named by `segments`, or undefined when there is none. */
  loadFile(segments: string[], direct: boolean): LoadedFile | undefined;
  /** Module names of the `.vl` files directly in a folder, sorted. */
  folderModules(segments: string[], direct: boolean): string[];
  /** The roots searched for `segments`, as the compiler lists them in messages. */
  searchedRoots(segments: string[]): string[];
  isDefaultLibraryUri(uri: string): boolean;
  /** The module path that names file `uri` from its roots, when it is under one. */
  modulePath(uri: string): string[] | undefined;
  requireMainDiagnostic: "off" | "currentFile" | "workspaceEntry";
}

/** What a diagnostic carries beyond its message: the private symbol to publish, or the declarations it relates to. */
type DiagnosticExtra = Pick<VelaDiagnostic, "privateSymbolId" | "related">;

type SymKind = "var" | "param" | "func" | "class" | "type" | "alias" | "module" | "folder" | "ambiguous";

/** A name binding of the checker (src/semantic/scope.py `Symbol`). */
interface Sym {
  name: string;
  kind: SymKind;
  type: VelaType;
  decl?: DeclNode | ParamDeclNode;
  /** The module a `module` symbol names. */
  ns?: Namespace;
  /** The path of a `folder` symbol. */
  folder?: string[];
  /** The symbols an `ambiguous` placeholder stands for. */
  candidates?: Sym[];
  /** The module declaring a module element, or a field's class. */
  owner?: Namespace;
  visible: boolean;
  isGlobal?: boolean;
  isStatic?: boolean;
  /** For a field seen by name inside a class: the key of the class declaring it. */
  classKey?: string;
  params?: VelaType[];
  returnType?: VelaType;
  /** The editor symbol references to this binding point at. */
  editor?: VelaSymbol;
}

/** A lexical scope; a module's scope also has the `*` import layer and its prelude parent. */
class Scope {
  readonly symbols = new Map<string, Sym>();
  /** Each entry maps names to symbols: a module's accessible members or a folder's modules. */
  readonly globs: Map<string, Sym>[] = [];
  readonly globModules: Namespace[] = [];

  constructor(readonly parent: Scope | undefined, private readonly prelude?: (name: string) => Sym | undefined) {}

  lookupLocal(name: string): Sym | undefined {
    return this.prelude ? this.prelude(name) : this.symbols.get(name);
  }

  globLookup(name: string): Sym | undefined {
    const found = [...new Set(this.globs.map((names) => names.get(name)).filter((sym): sym is Sym => sym !== undefined))];
    if (found.length > 1) {
      return { name, kind: "ambiguous", type: U0, candidates: found, visible: true };
    }
    return found[0];
  }

  lookup(name: string): Sym | undefined {
    return this.lookupLocal(name) ?? this.globLookup(name) ?? this.parent?.lookup(name);
  }

  /** Names visible here, nearest last: enclosing scopes, `*` imports, then own names. */
  visibleSymbols(): Map<string, Sym> {
    const symbols = this.parent ? this.parent.visibleSymbols() : new Map<string, Sym>();
    for (const names of this.globs) {
      for (const [name, sym] of names) symbols.set(name, sym);
    }
    for (const [name, sym] of this.symbols) symbols.set(name, sym);
    return symbols;
  }
}

/** One file's module tree, checked phase by phase together (the entry file's modules are one group). */
interface Group {
  namespaces: Namespace[];
  phase: number;
  uri: string;
  /** The entry file's group: only its bodies are checked and recorded. */
  root: boolean;
  /** The range of the analyzed file that made this group load. */
  trigger?: VelaRange;
}

interface Namespace {
  key: string;
  /** The full path from the roots, which names the module for the editor: entry modules have one too. */
  editorKey: string;
  /** The module's path inside its file (`geo::inner`): the stable part of its symbols' ids. */
  filePath: string;
  decl: ModuleDeclNode;
  parent?: Namespace;
  scope: Scope;
  group: Group;
  /** Own declarations and nested modules: what `mod::Name` and `mod::*` reach. */
  members: Map<string, Sym>;
  symbol: Sym;
}

interface VtableInfo {
  entries: { method: string; slot: number }[];
  size: number;
}

export function analyzeVela(parse: ParseResult, env: SemanticEnvironment): AnalysisResult {
  return new Analyzer(parse, env).analyze();
}

class Analyzer {
  private readonly diagnostics: VelaDiagnostic[] = [];
  private readonly diagnosticKeys = new Set<string>();
  private readonly symbols: VelaSymbol[] = [];
  private readonly symbolsById = new Map<string, VelaSymbol>();
  private readonly references: VelaReference[] = [];
  private readonly referenceKeys = new Set<string>();
  private readonly expressionTypes: { range: VelaRange; type: VelaType }[] = [];
  private readonly callEdges: { from: VelaSymbol; to: VelaSymbol; range: VelaRange }[] = [];
  private readonly dependencies: { uri: string; range: VelaRange }[] = [];

  private readonly groups: Group[] = [];
  private readonly running: Group[] = [];
  private readonly phaseStack: number[] = [];
  private readonly namespaces: Namespace[] = [];
  private readonly namespacesByKey = new Map<string, Namespace>();
  private readonly namespaceKeys = new Set<string>();
  private readonly fileModules = new Map<string, Namespace>();
  private readonly failedFiles = new Set<string>();
  private readonly loadedUris = new Set<string>();
  private readonly folders = new Map<string, Sym>();
  private readonly entryModules = new Map<string, Namespace>();
  private readonly prelude: Scope;
  private entryGroup!: Group;

  /** Declaration keys (full paths) and the keys of the parents the header phase found. */
  private readonly declKeys = new Map<object, string>();
  private readonly parentKeys = new Map<ClassDeclNode | TypeDeclNode, string>();
  /** Key of the class or `type` declaring each method, skeleton or lifecycle hook. */
  private readonly methodOwners = new Map<FunctionDeclNode, string>();
  private readonly classDecls = new Map<string, ClassDeclNode>();
  private readonly typeDecls = new Map<string, TypeDeclNode>();
  private readonly classTypes = new Map<string, ClassType>();
  private readonly interfaceTypes = new Map<string, InterfaceType>();
  private readonly registeredClasses = new Map<string, ClassDeclNode>();
  private readonly registeredTypes = new Map<string, TypeDeclNode>();
  private readonly vtables = new Map<string, VtableInfo>();
  private storeableRoot: string | undefined;
  private readonly editorSymbols = new Map<object, VelaSymbol>();
  private readonly pendingAliases = new Map<AliasDeclNode, { ns: Namespace; sym: Sym }>();
  private readonly activeAliases: { decl: AliasDeclNode; ns: Namespace }[] = [];
  private readonly resolvedTypes = new Map<TypeExprNode, VelaType>();
  private readonly booleanDeclarations = new Map<string, VarDeclNode>();
  private readonly resolvedDeclarations = new Map<ExprNode, DeclNode | ParamDeclNode>();
  private readonly identifierSymbols = new Map<ExprNode, Sym>();
  private readonly staticObjectExprs = new Set<ExprNode>();
  private readonly asmOperands: { name: string; range: VelaRange; error?: { message: string; hint?: string; code: string; privateSymbolId?: string }; callables: string[] }[] = [];
  private asmLabelCounts: Map<string, number> | undefined;

  private scope: Scope;
  private currentNs: Namespace | undefined;
  private currentFunction: FunctionDeclNode | undefined;
  private currentFunctionSymbol: VelaSymbol | undefined;
  private currentClass: string | undefined;

  constructor(
    private readonly parse: ParseResult,
    private readonly env: SemanticEnvironment,
  ) {
    this.prelude = new Scope(undefined, (name) => this.preludeSymbol(name));
    this.scope = this.prelude;
    this.diagnostics.push(...parse.diagnostics);
  }

  analyze(): AnalysisResult {
    const modules: ModuleDeclNode[] = [];
    for (const module of this.parse.program.modules) {
      this.rejectUnsupportedReceiverName(module.name, "module", module.nameRange);
      if (modules.some((seen) => seen.name === module.name)) {
        this.error("vela.sem.duplicateModule", `duplicate module '${module.name}' in the same source file`, module.nameRange,
          "rename one module; modules in the same file must have distinct names");
        continue;
      }
      modules.push(module);
    }
    this.checkSingleEntryPoint();
    this.entryGroup = this.newGroup(this.parse.uri, true);
    // The compiler keys entry modules by name; the editor names them by their path, like any module.
    const filePath = this.env.modulePath(this.parse.uri);
    for (const module of modules) {
      const editorKey = filePath?.at(-1) === module.name ? filePath.join("::") : module.name;
      // An importable file is analyzed as the module its importers load, keyed by its path: an
      // import cycle that leads back to it reaches this module, not a second copy (§3.3).
      const importable = editorKey !== module.name && this.parse.program.modules.length === 1;
      const ns = this.declareNamespace(module, importable ? editorKey : module.name, undefined, this.entryGroup, editorKey);
      this.entryModules.set(module.name, ns);
      if (importable) {
        this.fileModules.set(editorKey, ns);
      }
    }
    this.entryGroup.phase = DECLARED;
    this.advance(CHECKED);
    this.checkAsmOperands();
    if (this.env.requireMainDiagnostic !== "off") {
      this.checkMainPresent();
    }
    return {
      uri: this.parse.uri,
      // The phases run in the compiler's order; the editor lists errors in source order.
      diagnostics: this.diagnostics.sort((left, right) => left.range.start.offset - right.range.start.offset),
      symbols: this.symbols,
      references: this.references,
      expressionTypes: this.expressionTypes,
      visibleSymbols: this.visibleRootSymbols(),
      callEdges: this.callEdges,
      moduleScopes: this.namespaces.filter((ns) => ns.group === this.entryGroup).map((ns) => ({
        range: ns.decl.range,
        key: ns.editorKey,
        names: new Map([...ns.scope.visibleSymbols()].flatMap(([name, sym]) => sym.editor ? [[name, sym.editor] as const] : [])),
      })),
      dependencies: this.dependencies,
    };
  }

  private visibleRootSymbols(): VelaSymbol[] {
    const visible = new Map<string, VelaSymbol>();
    for (const ns of this.namespaces.filter((candidate) => candidate.group === this.entryGroup)) {
      for (const sym of ns.scope.visibleSymbols().values()) {
        if (sym.editor) visible.set(sym.editor.id, sym.editor);
      }
    }
    // Locals, parameters (`self` included) and fields of this file: completion scopes them by offset.
    for (const symbol of this.symbols) {
      if ((symbol.kind === "local" || symbol.kind === "param" || symbol.kind === "field") && symbol.uri === this.parse.uri) {
        visible.set(symbol.id, symbol);
      }
    }
    return [...visible.values()];
  }

  private checkSingleEntryPoint(): void {
    const mains = this.parse.program.modules.flatMap((module) => module.body)
      .filter((node): node is FunctionDeclNode => node.kind === "FunctionDecl" && node.name === "main" && !node.isSkeleton);
    if (mains.length > 1) {
      this.error("vela.sem.duplicateMain", "more than one entry point 'main' in the top-level modules of the entry file", mains[1]!.nameRange,
        "keep exactly one top-level function main; nested modules may declare their own");
    }
  }

  /** The editor setting that asks for a `main` in the entry file (the compiler needs one to link). */
  private checkMainPresent(): void {
    const hasMain = this.parse.program.modules.some((module) =>
      module.body.some((node) => node.kind === "FunctionDecl" && node.name === "main" && !node.isSkeleton));
    if (!hasMain) {
      const range = this.parse.program.modules[0]?.nameRange ?? this.parse.program.range;
      this.error("vela.sem.missingMain", "program entry point 'main' is not defined", range,
        "set vela.requireMainDiagnostic to off or currentFile/workspaceEntry according to project role");
    }
  }

  // ------------------------------------------------------------------ modules

  private newGroup(uri: string, root: boolean, trigger?: VelaRange): Group {
    const group: Group = { namespaces: [], phase: -1, uri, root, trigger };
    this.groups.push(group);
    return group;
  }

  /**
   * Create the namespace of `decl` and its nested modules, and declare their names. `editorKey`
   * is the module's full path from the roots, which names it for the editor in every analysis.
   */
  private declareNamespace(decl: ModuleDeclNode, key: string, parent: Namespace | undefined, group: Group, editorKey: string): Namespace {
    while (this.namespaceKeys.has(key)) {
      key = `${key}#`;
    }
    this.namespaceKeys.add(key);
    this.checkTags(decl, parent ? "nested module" : "top-level module", decl.name, decl.nameRange);
    const scope = new Scope(parent?.scope ?? this.prelude);
    const filePath = parent ? `${parent.filePath}::${decl.name}` : decl.name;
    const ns: Namespace = {
      key, editorKey, filePath, decl, parent, scope, group, members: new Map(),
      symbol: { name: decl.name, kind: "module", type: U0, visible: true },
    };
    ns.symbol.ns = ns;
    ns.symbol.editor = this.addSymbol({
      id: elementId(group.uri, filePath, "module"),
      name: decl.name,
      kind: "module",
      type: UNKNOWN,
      uri: group.uri,
      range: decl.range,
      selectionRange: decl.nameRange,
      key: editorKey,
      moduleName: editorKey,
      visible: !parent || decl.tags.includes("visible"),
      defaultLibrary: this.env.isDefaultLibraryUri(group.uri),
      decl,
    });
    this.namespacesByKey.set(key, ns);
    group.namespaces.push(ns);
    this.namespaces.push(ns);
    const declared = this.checkDuplicateTopLevelDeclarations(decl);
    for (const node of declared) {
      const sym = this.declareMember(ns, node);
      sym.owner = ns;
      sym.visible = node.tags.includes("visible");
      if (sym.editor && node.kind !== "ModuleDecl") sym.editor.visible = sym.visible;
      ns.members.set(node.name, sym);
      ns.scope.symbols.set(node.name, sym);
    }
    return ns;
  }

  /** `_check_duplicate_top_level_declarations`: the declarations to declare, the first of each name. */
  private checkDuplicateTopLevelDeclarations(module: ModuleDeclNode): DeclNode[] {
    const seen = new Map<string, string>();
    const declared: DeclNode[] = [];
    for (const node of module.body) {
      const kind = declKind(node);
      this.rejectUnsupportedReceiverName(node.name, `top-level ${kind}`, node.nameRange);
      if (node.name.startsWith("__") && node.kind !== "ModuleDecl") {
        this.error("vela.sem.reservedName", `top-level declaration '${node.name}' uses reserved internal prefix '__'`, node.nameRange,
          "rename the declaration; labels beginning with '__' are reserved for generated CPU code");
      }
      const previous = seen.get(node.name);
      if (previous !== undefined) {
        if (kind === "module" || previous === "module") {
          this.error("vela.sem.moduleNameConflict",
            `'${node.name}' is declared both as a module and as a ${kind !== "module" ? kind : previous} in module '${module.name}'`,
            node.nameRange, "a module and another declaration of one module cannot share a name");
        } else {
          this.error("vela.sem.duplicateTopLevel", `duplicate top-level declaration '${node.name}'`, node.nameRange,
            `'${node.name}' was already declared as a ${previous} in this module`);
        }
        continue;
      }
      seen.set(node.name, kind);
      declared.push(node);
    }
    return declared;
  }

  /** `_check_tags`: repeated tags and tags the declaration position does not accept. */
  private checkTags(node: { tags: string[]; tagRanges: VelaRange[] }, position: string, name: string, location: VelaRange): void {
    const allowed = TAGS_BY_POSITION[position] ?? [];
    const where = position === "OnAlloc" || position === "OnFree" ? `${position} of class '${name}'` : `${position} '${name}'`;
    const accepts = `${where} accepts ${allowed.length ? [...allowed].sort().join(", ") : "no tags"}`;
    const seen = new Set<string>();
    node.tags.forEach((tag, index) => {
      const tagRange = node.tagRanges[index];
      const range = tagRange && tagRange.start.line === location.start.line ? tagRange : location;
      if (seen.has(tag)) {
        this.error("vela.sem.duplicateTag", `duplicate tag '${tag}' on ${where}`, range, "list each tag once");
        return;
      }
      seen.add(tag);
      if (allowed.includes(tag)) {
        return;
      }
      if (KNOWN_TAGS.includes(tag)) {
        this.error("vela.sem.tagNotAllowed", `tag '${tag}' is not allowed on ${where}`, range, accepts);
      } else {
        this.error("vela.sem.unknownTag", `unknown tag '${tag}' on ${where}`, range, didYouMean(tag, allowed.length ? allowed : KNOWN_TAGS) ?? accepts);
      }
    });
  }

  private declareMember(ns: Namespace, node: DeclNode): Sym {
    const path = `${ns.key}::${node.name}`;
    const uri = ns.group.uri;
    const defaultLibrary = this.env.isDefaultLibraryUri(uri);
    const filePath = `${ns.filePath}::${node.name}`;
    const editorKey = `${ns.editorKey}::${node.name}`;
    const base = { uri, range: node.range, selectionRange: node.nameRange, key: editorKey, moduleName: ns.editorKey, defaultLibrary, decl: node };
    switch (node.kind) {
      case "ModuleDecl":
        return this.declareNamespace(node, path, ns, ns.group, editorKey).symbol;
      case "ClassDecl": {
        this.checkTags(node, "class", node.name, node.nameRange);
        for (const field of node.fields) this.checkTags(field, "field", field.name, typeLocation(field.typeExpr));
        for (const method of node.methods.filter((candidate) => !candidate.generated)) this.checkTags(method, "method", method.name, typeLocation(method.returnType));
        if (node.onAlloc) this.checkTags(node.onAlloc, "OnAlloc", node.name, node.onAlloc.nameRange);
        if (node.onFree) this.checkTags(node.onFree, "OnFree", node.name, node.onFree.nameRange);
        this.declKeys.set(node, path);
        this.classDecls.set(path, node);
        const type: ClassType = {
          kind: "class", key: path, name: node.name, ancestors: [], fields: [], methods: [], size: 2, vtable: {},
          canonicalBool: path === BOOL_KEY,
        };
        this.classTypes.set(path, type);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "class"), name: node.name, kind: "class", type });
        for (const field of node.fields) {
          this.addSymbol({
            id: memberId(uri, filePath, field.name, "field"), name: field.name, kind: "field", type: UNKNOWN, uri,
            range: field.range, selectionRange: field.nameRange, key: `${editorKey}.${field.name}`, moduleName: ns.editorKey,
            className: node.name, ownerId: editor.id, visible: fieldIsPublic(field), defaultLibrary, decl: field,
          });
        }
        this.keyClassFunctions(node, ns);
        return { name: node.name, kind: "class", type, decl: node, visible: false, editor };
      }
      case "TypeDecl": {
        this.checkTags(node, "type", node.name, node.nameRange);
        for (const method of node.methods) this.checkTags(method, "skeleton method", method.name, typeLocation(method.returnType));
        this.declKeys.set(node, path);
        this.typeDecls.set(path, node);
        const type: InterfaceType = { kind: "interface", key: path, name: node.name, methods: node.methods.map((method) => method.name), ancestors: [] };
        this.interfaceTypes.set(path, type);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "type"), name: node.name, kind: "type", type });
        for (const method of node.methods) {
          this.methodOwners.set(method, path);
          this.declKeys.set(method, `${path}.${method.name}`);
          this.addMethodSymbol(method, ns, node, filePath);
        }
        return { name: node.name, kind: "type", type, decl: node, visible: false, editor };
      }
      case "AliasDecl": {
        this.checkTags(node, "alias", node.name, node.nameRange);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "alias"), name: node.name, kind: "alias", type: UNKNOWN });
        const sym: Sym = { name: node.name, kind: "alias", type: U0, decl: node, visible: false, editor };
        this.pendingAliases.set(node, { ns, sym });
        return sym;
      }
      case "FunctionDecl": {
        this.checkTags(node, "function", node.name, typeLocation(node.returnType));
        const entryMain = node.name === "main" && !ns.parent && ns.group === this.entryGroup;
        this.declKeys.set(node, entryMain ? "main" : path);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "function"), name: node.name, kind: "function", type: UNKNOWN });
        return { name: node.name, kind: "func", type: U0, decl: node, visible: false, params: [], returnType: UNKNOWN, editor };
      }
      case "VarDecl": {
        this.checkTags(node, "global", node.name, typeLocation(node.typeExpr));
        this.declKeys.set(node, path);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "global"), name: node.name, kind: "global", type: UNKNOWN });
        return { name: node.name, kind: "var", type: U0, decl: node, visible: false, isGlobal: true, isStatic: node.tags.includes("static"), editor };
      }
    }
  }

  /** Keys and editor symbols of a class's methods and hooks; run again after tags add accessors. */
  private keyClassFunctions(cls: ClassDeclNode, ns: Namespace): void {
    const key = this.declKeys.get(cls)!;
    const filePath = `${ns.filePath}::${cls.name}`;
    for (const method of [...cls.methods, ...[cls.onAlloc, cls.onFree].filter((hook): hook is FunctionDeclNode => hook !== undefined)]) {
      this.methodOwners.set(method, key);
      this.declKeys.set(method, `${key}.${method.name}`);
      if (!this.editorSymbols.has(method)) this.addMethodSymbol(method, ns, cls, filePath);
    }
  }

  private addMethodSymbol(method: FunctionDeclNode, ns: Namespace, owner: ClassDeclNode | TypeDeclNode, ownerFilePath: string): void {
    const uri = ns.group.uri;
    this.addSymbol({
      id: memberId(uri, ownerFilePath, method.name, "method"), name: method.name, kind: "method", type: UNKNOWN, uri,
      range: method.range, selectionRange: method.nameRange, key: `${ns.editorKey}::${owner.name}.${method.name}`, moduleName: ns.editorKey,
      className: owner.name, ownerId: this.editorSymbols.get(owner)?.id, defaultLibrary: this.env.isDefaultLibraryUri(uri),
      generated: method.generated, decl: method,
    });
  }

  /**
   * `_load_file_module`: the namespace of the module file `segments`, loading it once. A file
   * that cannot load reports the resolver's error, or `wrap` with that error as its hint.
   */
  private loadFileModule(segments: string[], trigger: VelaRange, wrap?: { code: string; message: string }): Namespace | undefined {
    const spelled = segments.join("::");
    const existing = this.fileModules.get(spelled);
    if (existing || this.failedFiles.has(spelled)) {
      return existing;
    }
    const loaded = this.env.loadFile(segments, trigger.uri === this.parse.uri);
    const rootTrigger = this.rootTrigger(trigger);
    const fail = (code: string, reason: string, hint: string): undefined => {
      this.failedFiles.add(spelled);
      if (wrap) this.error(wrap.code, wrap.message, rootTrigger, reason);
      else this.error(code, reason, rootTrigger, hint);
      return undefined;
    };
    if (!loaded) {
      return fail("vela.import.unresolved", `cannot resolve import ${spelled}: file not found under: ${this.env.searchedRoots(segments).join(", ")}`,
        "check the path, the project roots and the stdlib path");
    }
    const modules = loaded.parse.program.modules;
    const name = segments.at(-1)!;
    if (modules.length !== 1) {
      return fail("vela.import.fileModule", `imported file ${loaded.path} must declare exactly one top-level module named '${name}', found ${modules.length}`,
        "declare one top-level module per imported file, named like the file");
    }
    if (modules[0]!.name !== name) {
      return fail("vela.import.fileModule", `imported file ${loaded.path} declares module '${modules[0]!.name}'; a file's module must be named like the file ('${name}')`,
        "rename the module or the file");
    }
    // The compiler parses each loaded file on its own: a file reached twice under different
    // paths, or an analyzed file that is not importable as it stands, is a separate module.
    const parse = this.loadedUris.has(loaded.uri) || loaded.uri === this.parse.uri ? reparse(loaded.parse) : loaded.parse;
    this.loadedUris.add(loaded.uri);
    if (loaded.uri !== this.parse.uri && !this.dependencies.some((dependency) => dependency.uri === loaded.uri)) {
      this.dependencies.push({ uri: loaded.uri, range: rootTrigger });
    }
    const group = this.newGroup(loaded.uri, false, rootTrigger);
    const ns = this.declareNamespace(parse.program.modules[0]!, spelled, undefined, group, spelled);
    group.phase = DECLARED;
    this.fileModules.set(spelled, ns);
    if (this.phaseStack.at(-1) === CHECKED) {
      // A body reached a new file: what it uses needs the signatures.
      this.advance(SIGNATURES);
    }
    return ns;
  }

  /** The range of the analyzed file a load is attributed to: its own, or the one that loaded the current group. */
  private rootTrigger(range: VelaRange): VelaRange {
    if (range.uri === this.parse.uri) {
      return range;
    }
    return this.currentNs?.group.trigger ?? this.parse.program.modules[0]?.nameRange ?? this.parse.program.range;
  }

  private folderSymbol(segments: string[], uri: string): Sym {
    const spelled = segments.join("::");
    let sym = this.folders.get(spelled);
    if (!sym) {
      const start = { line: 1, column: 1, offset: 0 };
      const range = { uri, start, end: start };
      const editor = this.addSymbol({
        id: `folder:${spelled}`, name: segments.at(-1)!, kind: "folder", type: UNKNOWN, uri, range, selectionRange: range,
        key: spelled, moduleName: spelled, defaultLibrary: segments[0] === "stdlib",
      });
      sym = { name: segments.at(-1)!, kind: "folder", type: U0, folder: segments, visible: true, editor };
      this.folders.set(spelled, sym);
    }
    return sym;
  }

  /** `_prelude_symbol`: a prelude name, loading its stdlib module on first use. */
  private preludeSymbol(name: string): Sym | undefined {
    if (!Object.hasOwn(PRELUDE, name)) {
      return undefined;
    }
    const segments = PRELUDE[name]!;
    const ns = this.loadFileModule(segments, this.preludeTrigger(),
      { code: "vela.sem.prelude", message: `prelude names such as '${name}' require ${segments.join("::")} source definitions` });
    if (!ns) {
      this.unloadedPrelude.add(name);
    }
    const member = ns?.members.get(name);
    if (ns && member && !member.visible) {
      this.privateError(`prelude name '${name}'`, ns, this.preludeTrigger(), member);
    }
    return member;
  }

  /** Prelude names whose stdlib module could not be loaded: that error is their only one. */
  private readonly unloadedPrelude = new Set<string>();

  /** The name being looked up, where a prelude load is reported. */
  private lookupRange: VelaRange | undefined;

  /** Where a prelude load is reported: the name being looked up, else the current module. */
  private preludeTrigger(): VelaRange {
    return this.lookupRange ?? this.currentNs?.decl.nameRange ?? this.parse.program.range;
  }

  /** `_require`: bring `group` to `phase` before its declarations are used from outside it. */
  private require(group: Group, phase: number): void {
    if (group.phase < phase) {
      this.advance(phase);
    }
  }

  /**
   * `_advance`: bring every loaded group to `upto`, the lowest phase first. Groups move through
   * each phase together, so imports may form any cycle. Only the analyzed file's bodies are
   * checked: the other groups stop at their signatures.
   */
  private advance(upto: number): void {
    for (;;) {
      const pending = this.groups.filter((group) => group.phase < (group.root ? upto : Math.min(upto, SIGNATURES)) && !this.running.includes(group));
      if (pending.length === 0) {
        return;
      }
      const low = Math.min(...pending.map((group) => group.phase));
      this.runPhase(pending.filter((group) => group.phase === low), low + 1);
    }
  }

  private runPhase(batch: Group[], phase: number): void {
    const saved = { scope: this.scope, ns: this.currentNs, fn: this.currentFunction, fnSymbol: this.currentFunctionSymbol, cls: this.currentClass };
    this.running.push(...batch);
    this.phaseStack.push(phase);
    try {
      if (phase === LAYOUT) {
        this.layoutGroups(batch);
      } else {
        for (const group of batch) {
          for (const ns of [...group.namespaces]) {
            this.enterNamespace(ns);
            if (phase === IMPORTED) this.importPhase(ns);
            else if (phase === HEADERS) this.headerPhase(ns);
            else if (phase === SIGNATURES) this.signaturePhase(ns);
            else if (phase === CHECKED) this.bodyPhase(ns);
          }
        }
      }
      for (const group of batch) {
        group.phase = phase;
      }
    } finally {
      this.phaseStack.pop();
      this.running.splice(this.running.length - batch.length, batch.length);
      this.scope = saved.scope;
      this.currentNs = saved.ns;
      this.currentFunction = saved.fn;
      this.currentFunctionSymbol = saved.fnSymbol;
      this.currentClass = saved.cls;
    }
  }

  private enterNamespace(ns: Namespace): void {
    this.scope = ns.scope;
    this.currentNs = ns;
    this.currentFunction = undefined;
    this.currentFunctionSymbol = undefined;
    this.currentClass = undefined;
  }

  // -------------------------------------------------------------- name lookup

  /** A bare name found lexically; an ambiguous `*` name is reported and returned as such. */
  private lookupName(name: string, range: VelaRange): Sym | undefined {
    this.lookupRange = range;
    try {
      const sym = this.scope.lookup(name);
      if (sym?.kind === "ambiguous") {
        const paths = sym.candidates!.map((candidate) => symbolPath(candidate)).sort().join(", ");
        this.error("vela.sem.ambiguousName", `'${name}' is ambiguous: more than one '*' import brings it (${paths})`, range,
          "import the one you mean explicitly, or write its path");
      }
      return sym;
    } finally {
      this.lookupRange = undefined;
    }
  }

  /**
   * `_lookup_name` for a name as written, with a reference per segment: undefined when a bare
   * name is not found, null when the lookup failed with a reported error.
   */
  private lookupPath(path: { segments: string[]; segmentRanges: VelaRange[] }, location: VelaRange, write = false): Sym | null | undefined {
    if (path.segments.some((segment) => segment === "")) {
      return null;
    }
    if (path.segments.length > 1) {
      return this.resolvePath(path.segments, path.segmentRanges, location);
    }
    const range = path.segmentRanges[0] ?? location;
    const sym = this.lookupName(path.segments[0]!, range);
    if (sym?.kind === "ambiguous") {
      return null;
    }
    if (sym) {
      this.reference(sym, path.segments[0]!, range, write);
    }
    return sym;
  }

  private resolvePath(segments: string[], ranges: VelaRange[], location: VelaRange): Sym | null {
    let sym = this.firstSegment(segments[0]!, ranges[0] ?? location, location);
    if (!sym) {
      return null;
    }
    this.reference(sym, segments[0]!, ranges[0] ?? location);
    for (let index = 1; index < segments.length; index++) {
      const range = ranges[index] ?? location;
      const first = ranges[0];
      const last = ranges[index - 1];
      const prefixRange = first && last ? { uri: first.uri, start: first.start, end: last.end } : undefined;
      sym = this.pathMember(sym, segments[index]!, segments.slice(0, index).join("::"), location, range, prefixRange);
      if (!sym) {
        return null;
      }
      this.reference(sym, segments[index]!, range);
    }
    return sym;
  }

  private firstSegment(name: string, range: VelaRange, location: VelaRange): Sym | undefined {
    const sym = this.lookupName(name, range);
    if (sym?.kind === "ambiguous") {
      return undefined;
    }
    if (sym && sym.kind !== "var" && sym.kind !== "param") {
      return sym;
    }
    const root = this.rootNamespace();
    if (root?.group === this.entryGroup && this.entryModules.has(name)) {
      return this.entryModules.get(name)!.symbol;
    }
    if (root && root.group !== this.entryGroup && root.decl.name === name) {
      return root.symbol;
    }
    const found = this.env.findPath([name], range.uri === this.parse.uri);
    if (found?.kind === "file") {
      return this.loadFileModule([name], range)?.symbol;
    }
    if (found?.kind === "folder") {
      return this.folderSymbol([name], found.uri);
    }
    this.error("vela.sem.undefinedPath", `undefined module or folder '${name}'`, sameLine(range, location),
      "start a path at an imported or enclosing module, a module of this file, or a folder of the project or stdlib roots");
    return undefined;
  }

  /** `prefixRange` spans the path already resolved, which a missing folder member relates to. */
  private pathMember(sym: Sym, segment: string, prefix: string, location: VelaRange, range: VelaRange, prefixRange?: VelaRange): Sym | undefined {
    if (sym.kind === "module") {
      const ns = sym.ns!;
      const member = ns.members.get(segment);
      if (!member) {
        this.error("vela.sem.unknownPathElement", `module '${prefix}' has no element '${segment}'`, sameLine(range, location),
          didYouMean(segment, ns.members.keys()));
        return undefined;
      }
      if (!this.accessible(member)) {
        this.privateError(`'${prefix}::${segment}'`, ns, sameLine(range, location), member);
      }
      return member;
    }
    if (sym.kind === "folder") {
      const segments = [...sym.folder!, segment];
      const found = this.env.findPath(segments, range.uri === this.parse.uri);
      if (found?.kind === "file") {
        return this.loadFileModule(segments, range)?.symbol;
      }
      if (found?.kind === "folder") {
        return this.folderSymbol(segments, found.uri);
      }
      this.error("vela.sem.unknownPathElement", `folder '${prefix}' has no module or folder '${segment}'`, sameLine(range, location), undefined,
        prefixRange && { related: [{ message: "import package path", range: prefixRange }] });
      return undefined;
    }
    this.error("vela.sem.notANamespace", `'${prefix}' is a ${symbolKindName(sym)}, not a module; '::' reaches only into modules and folders`,
      sameLine(range, location), "classes are not namespaces: use '.' on an object for its fields and methods");
    return undefined;
  }

  private rootNamespace(): Namespace | undefined {
    let root = this.currentNs;
    while (root?.parent) {
      root = root.parent;
    }
    return root;
  }

  // --------------------------------------------------------------- visibility

  /** Whether the current module is `ns` or nested in it, and so uses its private names. */
  private seesPrivatesOf(ns: Namespace): boolean {
    for (let current = this.currentNs; current; current = current.parent) {
      if (current === ns) {
        return true;
      }
    }
    return false;
  }

  private accessible(sym: Sym): boolean {
    return sym.visible || !sym.owner || this.seesPrivatesOf(sym.owner);
  }

  /** The module declaring the class, `type` or function with full path `key`. */
  private namespaceOf(key: string): Namespace {
    return this.namespacesByKey.get(key.slice(0, key.lastIndexOf("::")))!;
  }

  private privateError(subject: string, ns: Namespace, range: VelaRange, sym?: Sym | VelaSymbol): void {
    const editor = sym && "id" in sym ? sym : sym?.editor;
    this.error("vela.sem.privateAccess", `${subject} is private to module '${ns.key}'`, range, `mark it [[visible]] in module ${ns.key}`,
      editor ? { privateSymbolId: editor.id } : undefined);
  }

  /** `_field_declaration`: the class declaring field `name` of class `classKey`, nearest first. */
  private fieldDeclaration(classKey: string, name: string): { cls: ClassDeclNode; field: VarDeclNode } | undefined {
    const seen = new Set<string>();
    for (let cls = this.classDecls.get(classKey); cls && !seen.has(this.declKeys.get(cls)!);) {
      seen.add(this.declKeys.get(cls)!);
      const field = cls.fields.find((candidate) => candidate.name === name);
      if (field) {
        return { cls, field };
      }
      const parent = this.classParent(cls);
      cls = parent ? this.classDecls.get(parent) : undefined;
    }
    return undefined;
  }

  /** `[[visible]]`, a skeleton of a visible `type`, or the implementation of a public inherited method. */
  private methodIsPublic(method: FunctionDeclNode, seen = new Set<FunctionDeclNode>()): boolean {
    const ownerKey = this.methodOwners.get(method)!;
    const type = this.typeDecls.get(ownerKey);
    if (type) {
      return type.tags.includes("visible");
    }
    if (method.tags.includes("visible")) {
      return true;
    }
    seen.add(method);
    for (const ancestor of this.ancestorKeys(ownerKey)) {
      const declaration = this.classDecls.get(ancestor) ?? this.typeDecls.get(ancestor);
      const inherited = declaration?.methods.find((candidate) => candidate.name === method.name);
      if (inherited && !seen.has(inherited)) {
        return this.methodIsPublic(inherited, seen);
      }
    }
    return false;
  }

  private checkMethodAccess(method: FunctionDeclNode, range: VelaRange): void {
    const ownerKey = this.methodOwners.get(method)!;
    const ns = this.namespaceOf(ownerKey);
    if (!this.methodIsPublic(method) && !this.seesPrivatesOf(ns)) {
      const isClass = this.classTypes.has(ownerKey);
      const owner = isClass ? this.classTypes.get(ownerKey)!.name : this.typeDecls.get(ownerKey)!.name;
      this.privateError(`method '${method.name}' of ${isClass ? "class" : "type"} ${owner}`, ns, range, this.editorSymbols.get(method));
    }
  }

  // ------------------------------------------------------------------- phases

  private importPhase(ns: Namespace): void {
    for (const imp of ns.decl.imports) {
      for (const item of imp.items) {
        const location = importItemLocation(item);
        let rejected = false;
        item.path.forEach((segment, index) => {
          rejected = this.rejectUnsupportedReceiverName(segment, index === item.path.length - 1 ? "import module" : "import package", location) || rejected;
        });
        if (rejected) {
          continue;
        }
        const target = this.lookupImportTarget(item, location);
        if (!target) {
          continue;
        }
        if (item.glob) {
          this.bindGlob(ns, target, item, location);
        } else {
          this.bindImport(ns, item.path.at(-1)!, target, location);
        }
      }
    }
  }

  private lookupImportTarget(item: ImportItemNode, location: VelaRange): Sym | null {
    if (item.path.some((segment) => segment === "")) {
      return null;
    }
    return this.resolvePath(item.path, item.pathRanges, location);
  }

  private bindGlob(ns: Namespace, target: Sym, item: ImportItemNode, location: VelaRange): void {
    const spelled = item.path.join("::");
    if (target.kind === "module") {
      const members = target.ns!.members;
      ns.scope.globs.push(new Map([...members].filter(([, sym]) => this.accessible(sym))));
      ns.scope.globModules.push(target.ns!);
    } else if (target.kind === "folder") {
      const names = new Map<string, Sym>();
      for (const name of this.env.folderModules(target.folder!, location.uri === this.parse.uri)) {
        const member = this.pathMember(target, name, spelled, location, location);
        if (member) names.set(name, member);
      }
      ns.scope.globs.push(names);
    } else {
      this.error("vela.import.globTarget", `cannot import '${spelled}::*': '${spelled}' is a ${symbolKindName(target)}`, location,
        "'*' imports the elements of a module or the modules of a folder");
    }
  }

  private bindImport(ns: Namespace, name: string, target: Sym, location: VelaRange): void {
    const existing = ns.scope.symbols.get(name);
    if (!existing) {
      ns.scope.symbols.set(name, target);
      return;
    }
    if (existing === target) {
      return;
    }
    if (ns.members.get(name) === existing) {
      this.error("vela.import.conflict", `import of '${name}' conflicts with the ${symbolKindName(existing)} '${name}' declared in module '${ns.decl.name}'`,
        location, "rename the declaration, or refer to the imported element by its path");
      return;
    }
    this.error("vela.import.duplicate", `'${name}' is imported more than once`, location, "import each name once; refer to the other one by its path");
  }

  private headerPhase(ns: Namespace): void {
    for (const node of ns.decl.body) {
      if (node.kind === "ClassDecl") {
        // Storeable is the root of every class: lay it out with them.
        this.loadFileModule(STOREABLE_MODULE, node.nameRange);
        this.processTags(node);
        this.keyClassFunctions(node, ns); // tags may have added accessors
        if (node.parentPath) {
          const parent = this.lookupPath(node.parentPath, node.nameRange);
          if (parent === undefined || (parent !== null && parent.kind !== "class" && parent.kind !== "type")) {
            this.error("vela.sem.unknownParent", `class '${node.name}' extends unknown class or type '${node.parent}'`,
              sameLine(node.parentRange ?? node.nameRange, node.nameRange), didYouMean(node.parent ?? "", this.inheritableNames()));
          } else if (parent) {
            const parentKey = (parent.type as ClassType | InterfaceType).key;
            if (parentKey === STOREABLE_KEY) {
              this.error("vela.sem.explicitStoreable", `class '${node.name}' must not explicitly extend Storeable; all classes inherit Storeable implicitly`,
                node.nameRange, "remove the parent; every class without one extends Storeable");
            } else {
              this.parentKeys.set(node, parentKey);
              if (parent.kind === "type") {
                this.classTypes.get(this.declKeys.get(node)!)!.interface = parentKey;
              }
            }
          }
        }
        const seenFields = new Map<string, VelaRange>();
        for (const field of node.fields) {
          const location = typeLocation(field.typeExpr);
          if (field.tags.includes("static")) {
            this.error("vela.sem.staticObjectScope", "[[static]] objects are only supported at module scope", location);
          }
          if (field.name === IMPLICIT_RECEIVER_NAME) {
            this.error("vela.sem.reservedReceiverName", `class '${node.name}': field name 'self' is reserved for the current object`, field.nameRange,
              "use a distinct field name; 'self' is the implicit receiver inside class methods");
          }
          this.rejectUnsupportedReceiverName(field.name, `class '${node.name}': field`, field.nameRange);
          const previousField = seenFields.get(field.name);
          if (previousField) {
            this.error("vela.sem.duplicateField", `class '${node.name}': duplicate field '${field.name}'`, field.nameRange, undefined,
              { related: [{ message: "previous field", range: previousField }] });
          } else {
            seenFields.set(field.name, field.nameRange);
          }
        }
        this.checkDuplicateMethods(`class '${node.name}'`, node.methods, "vela.sem.duplicateMethod", "previous method");
      } else if (node.kind === "TypeDecl") {
        this.checkDuplicateMethods(`type '${node.name}'`, node.methods, "vela.sem.duplicateTypeMethod", "previous type method");
        if (node.parentPath) {
          const parent = this.lookupPath(node.parentPath, node.nameRange);
          if (parent === undefined || (parent !== null && parent.kind !== "type")) {
            this.error("vela.sem.unknownParent", `type '${node.name}' extends unknown type '${node.parent}'`,
              sameLine(node.parentRange ?? node.nameRange, node.nameRange));
          } else if (parent) {
            const parentKey = (parent.type as InterfaceType).key;
            this.parentKeys.set(node, parentKey);
            this.interfaceTypes.get(this.declKeys.get(node)!)!.parent = parentKey;
          }
        }
      }
    }
  }

  /** `process_tags`: the accessors `[[get]]` and `[[set]]` generate, added once to the shared declaration. */
  private processTags(cls: ClassDeclNode): void {
    const explicit = new Map(cls.methods.filter((method) => !method.generated).map((method) => [method.name, method.nameRange]));
    for (const field of cls.fields) {
      for (const tag of field.tags) {
        if (tag !== "get" && tag !== "set") {
          continue;
        }
        const name = `${tag === "get" ? "Get" : "Set"}${field.name.charAt(0).toUpperCase()}${field.name.slice(1)}`;
        const explicitMethod = explicit.get(name);
        if (explicitMethod) {
          this.error("vela.sem.tagMethodCollision",
            `class '${cls.name}': tag [[${tag}]] on field '${field.name}' generates method '${name}()' which is already explicitly defined`,
            field.nameRange, undefined, { related: [{ message: "explicit method", range: explicitMethod }] });
          continue;
        }
        if (!cls.methods.some((method) => method.generated && method.name === name && method.nameRange === field.nameRange)) {
          cls.methods.push(tag === "get" ? makeGeneratedGetter(field, name) : makeGeneratedSetter(field, name));
        }
      }
    }
  }

  /** `_check_duplicate_methods`; `code` and `previous` name the owner kind for the editor. */
  private checkDuplicateMethods(owner: string, methods: FunctionDeclNode[], code: string, previous: string): void {
    const seen = new Map<string, VelaRange>();
    for (const method of methods) {
      this.rejectUnsupportedReceiverName(method.name, `${owner}: method`, method.nameRange);
      const previousMethod = seen.get(method.name);
      if (previousMethod) {
        this.error(code, `${owner}: duplicate method '${method.name}'`, method.nameRange, undefined, { related: [{ message: previous, range: previousMethod }] });
      } else {
        seen.set(method.name, method.nameRange);
      }
    }
  }

  /**
   * `_layout_groups`: register the batch's classes and types and compute every class layout.
   * Every parent of these classes was found by the header phase, so it is laid out already or
   * belongs to this batch.
   */
  private layoutGroups(batch: Group[]): void {
    const namespaces = batch.flatMap((group) => group.namespaces);
    // A duplicate declaration was reported and never declared: it has no key and no layout.
    const classes = namespaces.flatMap((ns) => ns.decl.body.filter((node): node is ClassDeclNode => node.kind === "ClassDecl" && this.declKeys.has(node)).map((cls) => ({ ns, cls })));
    const types = namespaces.flatMap((ns) => ns.decl.body.filter((node): node is TypeDeclNode => node.kind === "TypeDecl" && this.declKeys.has(node)));
    if (classes.length > 0) {
      this.ensureRoot(classes[0]!.cls.nameRange);
    }
    for (const { ns, cls } of classes) {
      this.enterNamespace(ns);
      for (const field of cls.fields) {
        const type = this.resolveType(field.typeExpr);
        this.checkValueStorageType(type, `field '${field.name}'`, field.nameRange);
        const editor = this.editorSymbols.get(field);
        if (editor) {
          editor.type = type;
        }
      }
    }
    for (const type of types) {
      this.registeredTypes.set(this.declKeys.get(type)!, type);
    }
    for (const { cls } of classes) {
      this.registeredClasses.set(this.declKeys.get(cls)!, cls);
    }
    this.resolveAll();
    this.checkInheritedFieldConflicts(classes.map(({ cls }) => cls));
    for (const type of types) {
      const key = this.declKeys.get(type)!;
      this.interfaceTypes.get(key)!.ancestors = this.ancestorKeys(key);
      this.setSuperIds(type, [this.parentKeys.get(type)]);
    }
    for (const { cls } of classes) {
      const key = this.declKeys.get(cls)!;
      const classType = this.classTypes.get(key)!;
      const vtable = this.vtables.get(key);
      classType.parent = this.classParent(cls);
      const parentKey = this.parentKeys.get(cls);
      classType.interface = parentKey && this.typeDecls.has(parentKey) ? parentKey : undefined;
      classType.fields = this.collectClassFields(key);
      classType.methods = cls.methods.map((method) => method.name);
      classType.vtable = Object.fromEntries((vtable?.entries ?? []).map((entry) => [entry.method, entry.slot]));
      classType.size = vtable?.size ?? 2;
      classType.ancestors = this.ancestorKeys(key);
      this.setSuperIds(cls, [parentKey, classType.parent === parentKey ? undefined : classType.parent]);
    }
  }

  private setSuperIds(decl: ClassDeclNode | TypeDeclNode, keys: (string | undefined)[]): void {
    const editor = this.editorSymbols.get(decl);
    if (editor) {
      editor.superIds = keys.flatMap((key) => {
        const parent = key ? this.classDecls.get(key) ?? this.typeDecls.get(key) : undefined;
        const id = parent ? this.editorSymbols.get(parent)?.id : undefined;
        return id ? [id] : [];
      });
    }
  }

  /** `_ensure_root`: Storeable, loaded by the header phase, is the root of every class. */
  private ensureRoot(trigger: VelaRange): void {
    const ns = this.loadFileModule(STOREABLE_MODULE, trigger);
    if (ns && !this.classDecls.has(STOREABLE_KEY)) {
      this.error("vela.sem.storeableRoot", "stdlib/core/storeable.vl must declare class Storeable", ns.decl.nameRange);
    }
    this.storeableRoot = this.classDecls.has(STOREABLE_KEY) ? STOREABLE_KEY : undefined;
  }

  /** `InheritanceResolver.resolve_all`: cycles, skeletons, then every vtable from scratch. */
  private resolveAll(): void {
    for (const key of this.registeredTypes.keys()) {
      this.checkCycle(key, this.registeredTypes, "type ");
    }
    for (const key of this.registeredClasses.keys()) {
      this.checkCycle(key, this.registeredClasses, "");
    }
    for (const cls of this.registeredClasses.values()) {
      this.validateSkeletons(cls);
    }
    this.vtables.clear();
    for (const key of this.registeredClasses.keys()) {
      this.buildVtable(key);
    }
  }

  /**
   * `_check_cycle`: a cycle of parents reached from `key`, reported on its member with the
   * smallest full path.
   */
  private checkCycle(key: string, declarations: Map<string, ClassDeclNode | TypeDeclNode>, kind: string): void {
    const chain: string[] = [];
    let current: string | undefined = key;
    while (current !== undefined && declarations.has(current) && !chain.includes(current)) {
      chain.push(current);
      current = this.parentKeys.get(declarations.get(current)!);
    }
    if (current === undefined || !chain.includes(current)) {
      return;
    }
    let cycle = chain.slice(chain.indexOf(current));
    const smallest = [...cycle].sort()[0]!;
    cycle = [...cycle.slice(cycle.indexOf(smallest)), ...cycle.slice(0, cycle.indexOf(smallest))];
    const names = cycle.map((member) => `${kind}'${declarations.get(member)!.name}'`);
    const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    this.error("vela.sem.inheritanceCycle", `inheritance cycle detected involving ${listed}`, declarations.get(cycle[0]!)!.nameRange,
      "a class or type cannot be its own ancestor; break the cycle of parents");
    // The compiler stops here; the editor drops only the parent that closes the cycle, so the
    // other members keep their parents and no later walk loops.
    this.parentKeys.delete(declarations.get(cycle.at(-1)!)!);
  }

  /** `_validate_skeletons`: a class with a `type` parent implements every skeleton of its type chain. */
  private validateSkeletons(cls: ClassDeclNode): void {
    const parentKey = this.parentKeys.get(cls);
    if (!parentKey || !this.registeredTypes.has(parentKey)) {
      return;
    }
    const implemented = new Set(cls.methods.map((method) => method.name));
    for (const type of this.typeChain(parentKey)) {
      for (const method of type.methods) {
        if (method.isSkeleton && !implemented.has(method.name)) {
          this.error("vela.sem.missingSkeleton", `class '${cls.name}' must implement skeleton method '${method.name}' from type '${type.name}'`, cls.nameRange);
        }
      }
    }
  }

  /** The `type` `key` and the types it extends, from the root down. */
  private typeChain(key: string): TypeDeclNode[] {
    const chain: TypeDeclNode[] = [];
    for (let type = this.typeDecls.get(key); type && !chain.includes(type);) {
      chain.push(type);
      const parent = this.parentKeys.get(type);
      type = parent ? this.typeDecls.get(parent) : undefined;
    }
    return chain.reverse();
  }

  private buildVtable(key: string): VtableInfo {
    const existing = this.vtables.get(key);
    if (existing) {
      return existing;
    }
    const cls = this.registeredClasses.get(key)!;
    const parentKey = this.parentKeys.get(cls);
    let parent: VtableInfo | undefined;
    if (parentKey && this.registeredClasses.has(parentKey)) {
      parent = this.buildVtable(parentKey);
    } else if (key !== this.storeableRoot && this.storeableRoot && this.registeredClasses.has(this.storeableRoot)) {
      // Storeable's slots first, then the `type` chain from its root down.
      parent = this.buildVtable(this.storeableRoot);
      if (parentKey && this.registeredTypes.has(parentKey)) {
        parent = this.extendWithType(parent, parentKey);
      }
    }
    const entries = (parent?.entries ?? []).map((entry) => ({ ...entry }));
    for (const method of cls.methods) {
      if (!entries.some((entry) => entry.method === method.name)) {
        entries.push({ method: method.name, slot: entries.length });
      }
    }
    // The parent layout already includes the vtable pointer and inherited fields.
    let size = parent?.size ?? 2;
    for (const field of cls.fields) {
      size += Math.max(typeSize(this.resolveType(field.typeExpr)), 1);
    }
    const vtable = { entries, size };
    this.vtables.set(key, vtable);
    return vtable;
  }

  /** `base` followed by the skeleton slots of the chain of type `key`, root first. */
  private extendWithType(base: VtableInfo, key: string): VtableInfo {
    const entries = [...base.entries];
    for (const type of this.typeChain(key)) {
      for (const method of type.methods) {
        if (!entries.some((entry) => entry.method === method.name)) {
          entries.push({ method: method.name, slot: entries.length });
        }
      }
    }
    return { entries, size: base.size };
  }

  /** `class_parent`: the declared parent class, else the Storeable root (also under a `type` parent). */
  private classParent(cls: ClassDeclNode): string | undefined {
    const parentKey = this.parentKeys.get(cls);
    if (parentKey && this.classDecls.has(parentKey)) {
      return parentKey;
    }
    return this.declKeys.get(cls) === this.storeableRoot ? undefined : this.storeableRoot;
  }

  /** `_ancestors` without the class or type itself: its `type` chain, then its parent class and theirs. */
  private ancestorKeys(key: string): string[] {
    const ancestors: string[] = [];
    const addTypes = (typeKey: string | undefined): void => {
      for (let current = typeKey; current && this.typeDecls.has(current) && !ancestors.includes(current) && current !== key;) {
        ancestors.push(current);
        current = this.parentKeys.get(this.typeDecls.get(current)!);
      }
    };
    const type = this.typeDecls.get(key);
    if (type) {
      addTypes(this.parentKeys.get(type));
      return ancestors;
    }
    for (let cls = this.classDecls.get(key); cls;) {
      const clsKey = this.declKeys.get(cls)!;
      if (clsKey !== key) {
        if (ancestors.includes(clsKey)) break;
        ancestors.push(clsKey);
      }
      addTypes(this.parentKeys.get(cls));
      const parent = this.classParent(cls);
      cls = parent && parent !== key ? this.classDecls.get(parent) : undefined;
    }
    return ancestors;
  }

  /** `_collect_class_fields`: the declared parent chain's fields, then the class's own, with offsets from 2. */
  private collectClassFields(key: string): ClassFieldInfo[] {
    const chain: ClassDeclNode[] = [];
    for (let cls = this.classDecls.get(key); cls && !chain.includes(cls);) {
      chain.unshift(cls);
      const parentKey = this.parentKeys.get(cls);
      cls = parentKey ? this.classDecls.get(parentKey) : undefined;
    }
    let offset = 2;
    return chain.flatMap((cls) => cls.fields.map((field) => {
      const type = this.resolveType(field.typeExpr);
      const info = { name: field.name, type, declaredType: field.typeExpr, range: field.nameRange, offset };
      offset += Math.max(typeSize(type), 1);
      return info;
    }));
  }

  private checkInheritedFieldConflicts(classes: ClassDeclNode[]): void {
    for (const cls of classes) {
      const parentKey = this.parentKeys.get(cls);
      if (!parentKey || !this.classDecls.has(parentKey)) {
        continue;
      }
      const inherited = new Map(this.collectClassFields(parentKey).map((field) => [field.name, field.range]));
      for (const field of cls.fields) {
        const inheritedField = inherited.get(field.name);
        if (inheritedField) {
          this.error("vela.sem.inheritedFieldDuplicate", `class '${cls.name}': field '${field.name}' duplicates inherited field`, field.nameRange,
            "use a distinct field name; inherited fields are already present", { related: [{ message: "inherited field", range: inheritedField }] });
        }
      }
    }
  }

  private signaturePhase(ns: Namespace): void {
    for (const node of ns.decl.body) {
      if (node.kind === "AliasDecl" && this.pendingAliases.has(node)) {
        this.resolveAlias(node);
      }
    }
    // Resolve every callable signature in its declaration's module, even when a method is
    // called before its body is visited or inherited by a consumer that cannot name its types.
    for (const node of ns.decl.body) {
      const signatures = node.kind === "FunctionDecl" ? [node]
        : node.kind === "ClassDecl" ? [...node.methods, ...[node.onAlloc, node.onFree].filter((hook): hook is FunctionDeclNode => hook !== undefined)]
        : node.kind === "TypeDecl" ? node.methods : [];
      for (const signature of signatures) {
        const returnType = this.resolveType(signature.returnType);
        this.checkSignatureValueTypes(signature);
        const editor = this.editorSymbols.get(signature);
        if (editor) {
          editor.type = returnType;
          editor.returnType = returnType;
          editor.params = signature.params.map((param) => ({ name: param.name, type: this.resolveType(param.typeExpr), declaredType: param.typeExpr, range: param.nameRange }));
          if (editor.kind === "method") editor.visible = this.methodIsPublic(signature);
        }
      }
    }
    for (const node of ns.decl.body) {
      if (node.kind !== "VarDecl" || !ns.members.has(node.name) || ns.members.get(node.name)!.decl !== node) {
        continue;
      }
      const type = this.resolveType(node.typeExpr);
      this.checkValueStorageType(type, `global variable '${node.name}'`, node.nameRange);
      const sym = ns.members.get(node.name)!;
      sym.type = type;
      sym.editor!.type = type;
      if (node.tags.includes("static")) {
        this.validateStaticObject(node, type);
      }
    }
    if (ns.key === BOOL_MODULE.join("::")) {
      this.validateBooleanDeclarations(ns);
    }
    for (const node of ns.decl.body) {
      if (node.kind !== "FunctionDecl" || ns.members.get(node.name)?.decl !== node) {
        continue;
      }
      const returnType = this.resolveType(node.returnType);
      const sym = ns.members.get(node.name)!;
      sym.type = returnType;
      sym.returnType = returnType;
      sym.params = node.params.map((param) => this.resolveType(param.typeExpr));
    }
  }

  private bodyPhase(ns: Namespace): void {
    for (const node of ns.decl.body) {
      if (ns.members.get(node.name)?.decl !== node && node.kind !== "ModuleDecl") {
        continue;
      }
      if (node.kind === "FunctionDecl") {
        this.checkFunction(node, this.editorSymbols.get(node));
      } else if (node.kind === "ClassDecl") {
        this.checkClass(node);
      } else if (node.kind === "VarDecl") {
        this.checkGlobal(node);
      }
    }
  }

  private checkGlobal(node: VarDeclNode): void {
    const type = this.resolveType(node.typeExpr);
    if (!node.initializer) {
      return;
    }
    const initType = this.checkExpr(node.initializer);
    this.checkInitializerCompatible(type, initType, node.initializer);
    if (node.tags.includes("static") && node.initializer.kind === "InitExpr") {
      for (const argument of node.initializer.kwargs) {
        if (argument.value.kind === "IdentifierExpr" && !this.staticObjectExprs.has(argument.value)) {
          this.error("vela.sem.staticObjectArgument", `static object '${node.name}' requires static literal or static-object arguments`, argument.value.range);
        }
      }
    }
    if (!node.tags.includes("static") && type.kind !== "unknown" && initType.kind !== "unknown" && !this.isStaticGlobalInitializer(type, node.initializer)) {
      this.error("vela.sem.dynamicGlobalInitializer", `global initializer for '${node.name}' must be a static literal`, node.initializer.range,
        "use an integer, char, float, or null literal; initialize dynamic values in a function");
    }
  }

  /** `_validate_static_object`: a class Init whose arguments are literals or names. */
  private validateStaticObject(node: VarDeclNode, type: VelaType): void {
    const init = node.initializer;
    const location = typeLocation(node.typeExpr);
    if (type.kind === "unknown") {
      return;
    }
    const named = init?.kind === "InitExpr" ? this.lookupPath(init.classPath, init.classNameRange) : undefined;
    if (!(type.kind === "ptr" && type.inner.kind === "class" && init?.kind === "InitExpr" && named && typeEquals(named.type, type.inner))) {
      this.error("vela.sem.staticObjectInitializer", `static object '${node.name}' requires a concrete class Init initializer`, location);
      return;
    }
    if (init.kwargs.some((argument) => !isStaticSourceValue(argument.value))) {
      this.error("vela.sem.staticObjectArgument", `static object '${node.name}' requires static literal or static-object arguments`, location);
    }
  }

  /** `_validate_boolean_declarations`: the canonical Bool class and its static `true` and `false`. */
  private validateBooleanDeclarations(ns: Namespace): void {
    const classType = this.classTypes.get(BOOL_KEY);
    if (!classType?.fields.some((field) => field.name === "value" && typeEquals(field.type, I8))) {
      this.error("vela.sem.canonicalBoolDefinition", "stdlib::types::bool requires class Bool with an I8 value field", ns.decl.nameRange);
      return;
    }
    for (const name of ["true", "false"]) {
      const sym = ns.members.get(name);
      if (!(sym?.isStatic && sym.decl?.kind === "VarDecl" && isBoolLike(sym.type))) {
        this.error("vela.sem.canonicalBoolDefinition", `stdlib::types::bool must declare [[static]] Bool ${name} = Init<Bool>(...)`, ns.decl.nameRange);
        return;
      }
      this.booleanDeclarations.set(name, sym.decl);
    }
  }

  /** `_boolean_type`: the canonical stdlib Bool, loaded on first use. */
  private booleanType(range: VelaRange): VelaType {
    const ns = this.loadFileModule(BOOL_MODULE, range,
      { code: "vela.sem.canonicalBoolDefinition", message: "boolean expressions require stdlib::types::bool source definitions" });
    if (!ns) {
      return UNKNOWN;
    }
    this.require(ns.group, SIGNATURES);
    const classType = this.classTypes.get(BOOL_KEY);
    // validateBooleanDeclarations reported why in bool.vl; importers see it as an imported module error.
    if (!classType?.canonicalBool || !this.booleanDeclarations.has("true") || !this.booleanDeclarations.has("false")) {
      return UNKNOWN;
    }
    return classReference(classType, "Bool");
  }

  // ------------------------------------------------------------------ classes

  private checkClass(cls: ClassDeclNode): void {
    const key = this.declKeys.get(cls)!;
    const classType = this.classTypes.get(key)!;
    this.currentClass = key;
    this.pushScope();
    const selfType = classReference(classType, cls.name);
    this.scope.symbols.set(IMPLICIT_RECEIVER_NAME, { name: IMPLICIT_RECEIVER_NAME, kind: "param", type: selfType, visible: true, editor: this.selfSymbol(cls, selfType) });
    for (const field of this.collectClassFields(key)) {
      const declaration = this.fieldDeclaration(key, field.name)!;
      const ownerKey = this.declKeys.get(declaration.cls)!;
      this.scope.symbols.set(field.name, {
        name: field.name, kind: "var", type: field.type, classKey: ownerKey, visible: fieldIsPublic(declaration.field),
        owner: this.namespaceOf(ownerKey), editor: this.editorSymbols.get(declaration.field),
      });
    }
    this.checkClassMethodOverrides(cls);
    this.checkSkeletonSignatures(cls);
    for (const fn of [cls.onAlloc, cls.onFree, ...cls.methods]) {
      // Generated accessors only read or write their own field.
      if (fn && !fn.generated) {
        this.checkFunction(fn, this.editorSymbols.get(fn));
      }
    }
    this.popScope();
    this.currentClass = undefined;
  }

  private checkClassMethodOverrides(cls: ClassDeclNode): void {
    const parent = this.classParent(cls);
    if (!parent) {
      return;
    }
    for (const method of cls.methods) {
      const parentMethod = this.findMethodDecl(parent, method.name);
      if (!parentMethod) {
        continue;
      }
      const parentOwner = this.methodOwners.get(parentMethod)!;
      if (!this.methodIsPublic(parentMethod) && !this.seesPrivatesOf(this.namespaceOf(parentOwner))) {
        // It would silently take over the slot of a method this module cannot see.
        this.error("vela.sem.invalidOverride",
          `method '${method.name}' of class '${cls.name}' has the name of the private method '${parentMethod.name}' of class ${this.classTypes.get(parentOwner)!.name}, which module '${this.currentNs!.key}' cannot see`,
          method.nameRange, "rename the method, or mark the parent's method [[visible]]");
        continue;
      }
      const expected = this.signatureTypes(parentMethod);
      if (!sameSignature(this.signatureTypes(method), expected)) {
        this.error("vela.sem.invalidOverride", `class '${cls.name}' method '${method.name}' must match inherited signature ${signatureText(expected)}`,
          method.nameRange, "overridden methods must keep the same return type and parameter types");
      }
    }
  }

  private checkSkeletonSignatures(cls: ClassDeclNode): void {
    const parentKey = this.parentKeys.get(cls);
    const type = parentKey ? this.typeDecls.get(parentKey) : undefined;
    if (!type) {
      return;
    }
    const methods = new Map(cls.methods.map((method) => [method.name, method]));
    for (const skeleton of type.methods.filter((method) => method.isSkeleton)) {
      const implementation = methods.get(skeleton.name);
      if (!implementation) {
        continue;
      }
      const expected = this.signatureTypes(skeleton);
      if (!sameSignature(this.signatureTypes(implementation), expected)) {
        this.error("vela.sem.invalidSkeletonSignature",
          `class '${cls.name}' method '${implementation.name}' must match skeleton signature ${signatureText(expected)} from type '${type.name}'`,
          implementation.nameRange, "use the same return type and parameter types as the skeleton method");
      }
    }
  }

  private signatureTypes(fn: FunctionDeclNode): { returnType: VelaType; params: VelaType[] } {
    return { returnType: this.resolveType(fn.returnType), params: fn.params.map((param) => this.resolveType(param.typeExpr)) };
  }

  private checkFunction(fn: FunctionDeclNode, editor: VelaSymbol | undefined): void {
    if (fn.isSkeleton) {
      return;
    }
    this.currentFunction = fn;
    this.currentFunctionSymbol = editor;
    this.pushScope();
    const seen = new Map<string, VelaRange>();
    for (const param of fn.params) {
      if (this.currentClass && param.name === IMPLICIT_RECEIVER_NAME) {
        this.error("vela.sem.reservedReceiverName", `function '${fn.name}': parameter name 'self' is reserved for the current object`, param.nameRange,
          "rename the parameter; 'self' is the implicit receiver inside class methods");
        continue;
      }
      if (this.rejectUnsupportedReceiverName(param.name, `function '${fn.name}': parameter`, param.nameRange)) {
        continue;
      }
      const previous = seen.get(param.name);
      if (previous) {
        this.error("vela.sem.duplicateParameter", `function '${fn.name}': duplicate parameter '${param.name}'`, param.nameRange, undefined,
          { related: [{ message: "previous parameter", range: previous }] });
      } else {
        seen.set(param.name, param.nameRange);
      }
      const type = this.resolveType(param.typeExpr);
      this.checkValueStorageType(type, `parameter '${param.name}'`, param.nameRange);
      const symbol = this.addSymbol({
        id: localId(this.parse.uri, fn.name, "param", param.name, param.nameRange.start.offset), name: param.name, kind: "param", type,
        uri: this.parse.uri, range: param.range, selectionRange: param.nameRange, moduleName: this.currentNs?.editorKey, decl: param,
        className: this.currentClass ? this.classTypes.get(this.currentClass)?.name : undefined,
      });
      this.scope.symbols.set(param.name, { name: param.name, kind: "param", type, decl: param, visible: true, editor: symbol });
    }
    const currentClass = this.currentClass ? this.classDecls.get(this.currentClass) : undefined;
    if (currentClass && fn === currentClass.onAlloc) {
      this.checkBaseInitializer(currentClass, fn);
    }
    for (const stmt of fn.body) {
      this.checkStmt(stmt);
    }
    const expected = this.resolveType(fn.returnType);
    if (expected.kind !== "void" && expected.kind !== "unknown" && !this.blockAlwaysReturns(fn.body)) {
      this.error("vela.sem.missingReturn", `function '${fn.name}' must return ${typeToString(expected)} on all paths`, fn.nameRange,
        "add a return statement or change the function return type to U0");
    }
    this.popScope();
    this.currentFunction = undefined;
    this.currentFunctionSymbol = undefined;
  }

  private blockAlwaysReturns(stmts: StmtNode[]): boolean {
    return stmts.some((stmt) => this.stmtAlwaysReturns(stmt));
  }

  private stmtAlwaysReturns(stmt: StmtNode): boolean {
    switch (stmt.kind) {
      case "ReturnStmt":
        return true;
      case "IfStmt":
        return stmt.thenBody.length > 0 && stmt.elseBody.length > 0 && this.blockAlwaysReturns(stmt.thenBody) && this.blockAlwaysReturns(stmt.elseBody);
      case "WhileStmt":
        return this.isCanonicalTrue(stmt.condition) && this.blockAlwaysReturns(stmt.body);
      case "ForStmt":
        return (!stmt.condition || this.isCanonicalTrue(stmt.condition)) && this.blockAlwaysReturns(stmt.body);
      case "BlockStmt":
        return this.blockAlwaysReturns(stmt.body);
      default:
        return false;
    }
  }

  /** `_is_canonical_true`: a bounded source proof that a condition is the canonical true, never its name. */
  private isCanonicalTrue(expr: ExprNode): boolean {
    const declaration = this.resolvedDeclarations.get(expr);
    if (!declaration || ![...this.booleanDeclarations.values()].includes(declaration as VarDeclNode)) {
      return false;
    }
    const constructor = this.classDecls.get(BOOL_KEY)?.onAlloc;
    if (!constructor || constructor.body.length !== 1) {
      return false;
    }
    const assignment = constructor.body[0]!;
    if (assignment.kind !== "Assignment" || assignment.op !== "=" || assignment.value.kind !== "IdentifierExpr") {
      return false;
    }
    const target = assignment.target;
    const payloadTarget = target.kind === "IdentifierExpr" && target.name === "value"
      || target.kind === "FieldAccessExpr" && target.fieldName === "value" && target.obj.kind === "IdentifierExpr" && target.obj.name === "self";
    const parameter = assignment.value.name;
    const initializer = (declaration as VarDeclNode).initializer;
    // dict(kwargs): a repeated argument name keeps its last value.
    const value = initializer?.kind === "InitExpr" ? [...initializer.kwargs].reverse().find((argument) => argument.name === parameter)?.value : undefined;
    const payload = value ? intLiteralValue(value) : undefined;
    return payloadTarget && payload !== undefined && payload !== 0;
  }

  /** `_check_base_initializer`: how an OnAlloc passes arguments to its direct parent's OnAlloc. */
  private checkBaseInitializer(cls: ClassDeclNode, onAlloc: FunctionDeclNode): void {
    const parentKey = this.parentKeys.get(cls);
    const parent = parentKey && this.classDecls.has(parentKey) ? parentKey : undefined;
    const initializer = onAlloc.baseInit;
    if (!initializer) {
      const params = this.effectiveOnAllocParams(parent);
      if (params.length > 0) {
        const expected = params.map((param) => `${param.name}: ${typeToString(this.resolveType(param.typeExpr))}`).join(", ");
        this.error("vela.sem.missingBaseInitializer", `OnAlloc of class '${cls.name}' requires an initializer for its parent: : ${cls.parent}(${expected})`,
          onAlloc.nameRange, "write the initializer between the parameter list and the body");
      }
      return;
    }
    if (!parent) {
      const reason = parentKey && this.typeDecls.has(parentKey) ? `'${cls.name}' extends type '${cls.parent}'` : `'${cls.name}' has no explicit parent`;
      this.error("vela.sem.unexpectedBaseInitializer", `OnAlloc initializer requires an explicit parent class; ${reason}`, initializer.range,
        "remove the initializer; only a parent class has an OnAlloc to call");
      initializer.kwargs.forEach((argument) => this.checkExpr(argument.value));
      return;
    }
    const named = this.lookupPath(initializer, initializer.range);
    if (named === null) {
      return;
    }
    if (!named || named.kind !== "class" || (named.type as ClassType).key !== parent) {
      this.error("vela.sem.baseInitializerParent", `OnAlloc initializer names '${initializer.className}'; the direct parent class '${cls.parent}' must be initialized here`,
        initializer.range, `write : ${cls.parent}(...)`);
      return;
    }
    this.checkNamedArgs(initializer.className, parent, initializer.kwargs, initializer.range);
  }

  /** `effective_on_alloc`: the class whose OnAlloc constructs `classKey`, its own or the nearest ancestor's. */
  private effectiveOnAlloc(classKey: string | undefined): ClassDeclNode | undefined {
    const seen = new Set<ClassDeclNode>();
    for (let cls = classKey ? this.classDecls.get(classKey) : undefined; cls && !seen.has(cls);) {
      if (cls.onAlloc) {
        return cls;
      }
      seen.add(cls);
      const parent = this.classParent(cls);
      cls = parent ? this.classDecls.get(parent) : undefined;
    }
    return undefined;
  }

  private effectiveOnAllocParams(classKey: string | undefined): ParamDeclNode[] {
    return this.effectiveOnAlloc(classKey)?.onAlloc?.params ?? [];
  }

  /** `_check_named_args`: `name: value` arguments against the effective OnAlloc of `classKey`, in order. */
  private checkNamedArgs(callable: string, classKey: string | undefined, kwargs: NamedArgumentNode[], range: VelaRange): void {
    const owner = this.effectiveOnAlloc(classKey);
    const params = owner?.onAlloc?.params ?? [];
    const onAllocSymbol = owner?.onAlloc ? this.editorSymbols.get(owner.onAlloc) : undefined;
    if (onAllocSymbol) {
      this.addCallEdge(onAllocSymbol, range);
    }
    this.checkArity(callable, params.length, kwargs.length, range);
    const expectedNames = params.map((param) => param.name);
    kwargs.forEach((argument, index) => {
      const param = params[index];
      const named = params.find((candidate) => candidate.name === argument.name);
      if (named && owner) {
        this.addReference({ id: localId(this.uriOfClass(owner), "OnAlloc", "param", named.name, named.nameRange.start.offset) }, argument.name, argument.nameRange);
      }
      const actual = this.checkExpr(argument.value);
      if (!param) {
        return;
      }
      if (argument.name !== param.name) {
        this.error("vela.sem.initArgName", `argument ${index + 1} of ${callable} is named '${argument.name}', expected '${param.name}'`, argument.value.range,
          didYouMean(argument.name, expectedNames) ?? "named arguments follow the OnAlloc parameter order");
      }
      // The compiler stops at the name; the editor also checks the value against the parameter in that place.
      const expected = this.resolveType(param.typeExpr);
      if (!this.argumentCompatible(expected, actual, argument.value)) {
        this.error("vela.sem.initArgType", `argument '${argument.name}' of ${callable} expects ${typeToString(expected)}, got ${mismatchSourceName(expected, actual)}`,
          argument.value.range, conversionHint(expected, actual));
      }
    });
  }

  private uriOfClass(cls: ClassDeclNode): string {
    return this.namespaceOf(this.declKeys.get(cls)!).group.uri;
  }

  // --------------------------------------------------------------- statements

  private checkStmt(stmt: StmtNode): void {
    switch (stmt.kind) {
      case "VarDecl":
        this.checkLocal(stmt);
        break;
      case "Assignment":
        this.checkAssignment(stmt);
        break;
      case "ReturnStmt": {
        const fn = this.currentFunction;
        const name = fn?.name ?? "<unknown>";
        const expected = fn ? this.resolveType(fn.returnType) : U0;
        if (stmt.value) {
          const actual = this.checkExpr(stmt.value);
          if (expected.kind === "void") {
            this.error("vela.sem.returnValueInVoid", `function '${name}' returns U0 and must not return a value`, stmt.value.range,
              "use 'ret;' or change the function return type");
          } else if (!this.argumentCompatible(expected, actual, stmt.value)) {
            this.error("vela.sem.incompatibleReturn", `function '${name}' returns ${typeToString(expected)}, got ${mismatchSourceName(expected, actual)}`,
              stmt.value.range, conversionHint(expected, actual, "return a value compatible with the function declaration"));
          }
        } else if (expected.kind !== "void" && expected.kind !== "unknown") {
          this.error("vela.sem.returnMissingValue", `function '${name}' must return ${typeToString(expected)}`, stmt.range,
            "return a value or change the function return type to U0");
        }
        break;
      }
      case "IfStmt":
        this.checkCondition("if", stmt.condition, "x != 0");
        this.checkScoped(stmt.thenBody);
        this.checkScoped(stmt.elseBody);
        break;
      case "ForStmt":
        this.pushScope();
        if (stmt.init) this.checkStmt(stmt.init);
        if (stmt.condition) this.checkCondition("for", stmt.condition, "i < n");
        if (stmt.update) this.checkStmt(stmt.update);
        stmt.body.forEach((child) => this.checkStmt(child));
        this.popScope();
        break;
      case "WhileStmt":
        this.checkCondition("while", stmt.condition, "x != 0");
        this.checkScoped(stmt.body);
        break;
      case "ExprStmt":
        this.warnUnusedValue(stmt.expr, this.checkExpr(stmt.expr));
        break;
      case "FreeStmt": {
        const type = this.checkExpr(stmt.expr);
        if (type.kind !== "unknown" && type.kind !== "ptr") {
          this.error("vela.sem.freeNonPointer", `Free expects a pointer, got ${typeToString(type)}`, stmt.expr.range,
            "only values returned by Malloc, Init<T>, null, or pointer expressions can be freed");
        } else if (type.kind === "ptr" && type.inner.kind === "class" && !this.staticObjectExprs.has(stmt.expr)) {
          const onFree = this.effectiveOnFree(type.inner.key);
          if (onFree) this.addCallEdge(onFree, stmt.range);
        }
        break;
      }
      case "PrintStmt":
        if (stmt.fmt) {
          this.error("vela.sem.printArity", "Print expects 1 argument, got 2", stmt.fmt.range, "Print currently supports only Print(value)");
        }
        this.checkExpr(stmt.value);
        break;
      case "AsmBlock":
        this.checkAsm(stmt);
        break;
      case "BlockStmt":
        this.checkScoped(stmt.body);
        break;
    }
  }

  private checkScoped(statements: StmtNode[]): void {
    this.pushScope();
    statements.forEach((statement) => this.checkStmt(statement));
    this.popScope();
  }

  private checkCondition(kind: string, condition: ExprNode, example: string): void {
    const type = this.checkExpr(condition);
    if (type.kind !== "unknown" && !isBoolLike(type)) {
      this.error(`vela.sem.${kind}Condition`, `${kind} condition must be Bool, got ${typeToString(type)}; use a comparison (e.g. ${example})`, condition.range);
    }
  }

  private checkLocal(node: VarDeclNode): void {
    let reserved = false;
    if (this.currentClass && node.name === IMPLICIT_RECEIVER_NAME) {
      this.error("vela.sem.reservedReceiverName", "local variable name 'self' is reserved for the current object", node.nameRange,
        "rename the local; 'self' is the implicit receiver inside class methods");
      reserved = true;
    }
    reserved = this.rejectUnsupportedReceiverName(node.name, "local variable", node.nameRange) || reserved;
    const type = this.resolveType(node.typeExpr);
    this.checkValueStorageType(type, `local variable '${node.name}'`, node.nameRange);
    if (node.initializer) {
      const initType = this.checkExpr(node.initializer);
      if (isBoolLike(type) && initType.kind !== "unknown" && !isBoolLike(initType) && !this.argumentCompatible(type, initType, node.initializer)) {
        this.error("vela.sem.boolInitializer", `cannot initialise Bool from ${typeToString(initType)}; use true, false, or a comparison`, node.initializer.range);
      } else {
        this.checkInitializerCompatible(type, initType, node.initializer);
      }
    }
    const previousLocal = this.scope.symbols.get(node.name);
    if (previousLocal) {
      this.error("vela.sem.duplicateLocal", `duplicate local declaration '${node.name}'`, node.nameRange, `'${node.name}' is already declared in this scope`,
        { related: [{ message: "previous declaration in this scope", range: previousLocal.editor?.selectionRange ?? node.nameRange }] });
    }
    if (reserved) {
      return;
    }
    const symbol = this.addSymbol({
      id: localId(this.parse.uri, this.currentFunction?.name ?? "<module>", "local", node.name, node.nameRange.start.offset), name: node.name,
      kind: "local", type, uri: this.parse.uri, range: node.range, selectionRange: node.nameRange, moduleName: this.currentNs?.editorKey, decl: node,
      className: this.currentClass ? this.classTypes.get(this.currentClass)?.name : undefined,
    });
    this.scope.symbols.set(node.name, { name: node.name, kind: "var", type, decl: node, visible: true, editor: symbol });
  }

  private checkAssignment(stmt: AssignmentStmtNode): void {
    if (!isLvalue(stmt.target)) {
      this.error("vela.sem.invalidAssignmentTarget", `assignment '${stmt.op}' requires an assignable target`, stmt.target.range,
        "assign to a variable, field, pointer dereference, or indexed pointer element");
    }
    const targetType = this.checkExpr(stmt.target, { objectOk: true, write: true });
    if (targetType.kind === "class" || targetType.kind === "interface") {
      this.checkObjectCopy(stmt, targetType);
      return;
    }
    this.rejectStaticWrite(stmt.target);
    const valueType = this.checkExpr(stmt.value);
    if (targetType.kind === "unknown" || valueType.kind === "unknown") {
      return;
    }
    if (isBoolLike(targetType) && !isBoolLike(valueType) && !this.argumentCompatible(targetType, valueType, stmt.value)) {
      this.error("vela.sem.boolAssignment", `cannot assign ${typeToString(valueType)} to Bool; use true, false, or a comparison`, stmt.value.range);
      return;
    }
    if (!this.argumentCompatible(targetType, valueType, stmt.value)) {
      this.error("vela.sem.incompatibleAssignment", `cannot assign ${mismatchSourceName(targetType, valueType)} to ${typeToString(targetType)}`, stmt.value.range,
        conversionHint(targetType, valueType));
    }
  }

  /** `_check_object_copy`: `*y = *x;` copies the fields of two objects of the same static class. */
  private checkObjectCopy(stmt: AssignmentStmtNode, targetType: ClassType | InterfaceType): void {
    const shown = typeToString(targetType);
    if (stmt.op !== "=") {
      this.error("vela.sem.objectOperator", `operator '${stmt.op}' cannot be applied to a ${shown} object`, stmt.target.range,
        "objects are used by reference; only `*y = *x;` copies an object");
      return;
    }
    if (targetType.kind === "interface") {
      this.error("vela.sem.typeCopy", `cannot copy through type '${shown}': a type has no fields`, stmt.target.range, "copy through references of the objects' class");
      return;
    }
    const operand = stmt.target.kind === "DerefExpr" ? stmt.target.operand : undefined;
    if (operand?.kind === "IdentifierExpr" && this.staticObjectExprs.has(operand)) {
      this.error("vela.sem.staticObjectWrite", `static object '${operand.name}' is immutable and has no writable binding address`, stmt.target.range);
      return;
    }
    const valueType = this.checkExpr(stmt.value, { objectOk: true });
    if (valueType.kind === "unknown") {
      return;
    }
    if (valueType.kind !== "class") {
      this.error("vela.sem.objectAssignment", `cannot assign ${typeToString(valueType)} to a ${shown} object; objects are used by reference`, stmt.value.range,
        "copy an object with `*y = *x;`, or assign the reference itself");
      return;
    }
    if (!typeEquals(valueType, targetType)) {
      this.error("vela.sem.objectCopyClass", `cannot copy a ${typeToString(valueType)} object into a ${shown} object; an object copy requires the same class`,
        stmt.value.range, "copy between references of the same static class (no slicing)");
    }
  }

  /** A write to a static object, or `&` of one (`code` tells them apart; the compiler's message is shared). */
  private rejectStaticWrite(expr: ExprNode, code = "vela.sem.staticObjectWrite"): void {
    let root = expr;
    while (root.kind === "FieldAccessExpr") {
      root = root.obj;
    }
    if (root.kind === "IdentifierExpr" && this.staticObjectExprs.has(root)) {
      this.error(code, `static object '${root.name}' is immutable and has no writable binding address`, expr.range);
    }
  }

  /** Compiler warning for an expression statement whose value is thrown away. */
  private warnUnusedValue(expr: ExprNode, type: VelaType): void {
    if (type.kind === "unknown") {
      return;
    }
    if (expr.kind === "CallExpr" || expr.kind === "MethodCallExpr" || expr.kind === "InitExpr" || expr.kind === "MallocExpr") {
      if (type.kind !== "void") {
        this.warning("vela.sem.unusedResult", `return value of ${callDisplay(expr)} is ignored`, expr.range,
          "store the result in a variable, or remove the call if it is not needed");
      }
    } else if (!hasSideEffect(expr)) {
      this.warning("vela.sem.noEffect", "statement has no effect", expr.range, "the expression computes a value that is never used");
    }
  }

  // ---------------------------------------------------------------------- ASM

  private checkAsm(stmt: AsmBlockNode): void {
    for (const binding of stmt.bindings) {
      if (binding.tags.length === 0) {
        this.error("vela.sem.invalidAsmTag", "ASM binding must have an 'in' or 'out' direction tag", binding.range, "use [[in]] for an input or [[out]] for an output");
      }
      binding.tags.forEach((tag, at) => {
        if (tag !== "in" && tag !== "out") {
          this.error("vela.sem.invalidAsmTag", `ASM binding tag must be 'in' or 'out', got '${tag}'`, binding.tagRanges[at] ?? binding.range,
            "use [[in]] for an input or [[out]] for an output");
        }
      });
      if (!/^R\d+$/u.test(binding.register) || Number(binding.register.slice(1)) > 9) {
        this.error("vela.sem.invalidAsmRegister", `ASM binding register must be R0..R9, got '${binding.register}'`, binding.registerRange,
          "use a concrete general-purpose register such as R0 or R1");
      }
      if (this.rejectUnsupportedReceiverName(binding.variable, "ASM binding variable", binding.variableRange)) {
        continue;
      }
      const sym = this.lookupName(binding.variable, binding.variableRange);
      if (sym?.kind === "ambiguous") {
        continue;
      }
      if (!sym || (sym.kind !== "var" && sym.kind !== "param")) {
        this.undefinedName("ASM binding variable", binding.variable, binding.variableRange, this.visibleNames(["var", "param"]));
        continue;
      }
      if (binding.tags.includes("in") || !binding.tags.includes("out")) this.reference(sym, binding.variable, binding.variableRange);
      if (binding.tags.includes("out")) this.reference(sym, binding.variable, binding.variableRange, true);
    }
    const lines = asmLines(stmt.bodyTokens);
    const problems: AsmProblem[] = [];
    const local = asmLabels(lines, problems);
    lines.forEach((line) => asmShiftProblems(line, problems));
    const references = asmNonlocalReferences(lines, local);
    for (const reference of references) {
      if ((this.asmLabelDefinitions().get(reference.name) ?? 0) > 1) {
        problems.push({ message: `ambiguous nonlocal inline ASM label '${reference.name}'`, range: reference.range });
      }
    }
    for (const problem of problems) {
      this.error("vela.sem.invalidInlineAsm", problem.message, problem.range);
    }
    // ASM names a Vela function or global like a bare name in this scope; any other name
    // must be a label of another block or a runtime symbol.
    const location = prefixRange(stmt.range, 3);
    for (const name of [...new Set(references.map((reference) => reference.name))].sort()) {
      const sym = this.lookupName(name, location);
      if (sym?.kind === "ambiguous") {
        continue;
      }
      if (sym && (sym.kind === "func" || sym.kind === "var" && sym.isGlobal)) {
        if (!this.accessible(sym)) {
          this.privateError(`'${symbolPath(sym)}'`, sym.owner!, location, sym);
        }
        for (const reference of references.filter((candidate) => candidate.name === name)) {
          this.reference(sym, name, reference.range);
        }
        continue;
      }
      const callables = [...this.scope.visibleSymbols()].filter(([, candidate]) => candidate.kind === "func" || candidate.kind === "var" && candidate.isGlobal).map(([visible]) => visible);
      this.asmOperands.push({ name, range: location, error: this.asmOperandError(name, sym), callables });
    }
  }

  /** Why an ASM operand that is not a label cannot name `sym`; undefined for an unknown name. */
  private asmOperandError(name: string, sym: Sym | undefined): { code: string; message: string; hint?: string; privateSymbolId?: string } | undefined {
    if (!sym) {
      const hidden = this.privateGlobMember(name);
      return hidden ? this.privateProblem(`'${symbolPath(hidden)}'`, hidden.owner!, hidden) : undefined;
    }
    if (sym.kind === "var" || sym.kind === "param") {
      let subject = sym.kind === "param" ? "parameter" : "local variable";
      if (sym.classKey) {
        if (!this.accessible(sym)) {
          return this.privateProblem(`field '${name}' of class ${this.classTypes.get(sym.classKey)!.name}`, sym.owner!, sym);
        }
        subject = "field";
      }
      return {
        code: "vela.sem.asmOperand",
        message: `${subject} '${name}' cannot be named inside ASM; bind it with [[in]] or [[out]]`,
        hint: `add [[in]] R1 = ${name}; to the bindings and use the register in the body`,
      };
    }
    return { code: "vela.sem.asmOperand", message: `'${name}' is a ${symbolKindName(sym)}; ASM operands can name only functions, globals, labels and runtime symbols` };
  }

  private privateProblem(subject: string, ns: Namespace, sym: Sym): { code: string; message: string; hint: string; privateSymbolId?: string } {
    return {
      code: "vela.sem.privateAccess",
      message: `${subject} is private to module '${ns.key}'`,
      hint: `mark it [[visible]] in module ${ns.key}`,
      privateSymbolId: sym.editor?.id,
    };
  }

  /** A private element `name` of a module that a `*` import in scope reaches. */
  private privateGlobMember(name: string): Sym | undefined {
    for (let scope: Scope | undefined = this.scope; scope; scope = scope.parent) {
      for (const ns of scope.globModules) {
        const member = ns.members.get(name);
        if (member && !this.accessible(member)) {
          return member;
        }
      }
    }
    return undefined;
  }

  /** `_check_asm_operands`: every ASM operand that is no function or global is a label or a runtime symbol. */
  private checkAsmOperands(): void {
    if (this.asmOperands.length === 0) {
      return;
    }
    const known = new Set([...this.asmLabelDefinitions().keys(), ...RUNTIME_SYMBOLS]);
    for (const operand of this.asmOperands) {
      if (known.has(operand.name)) {
        continue;
      }
      if (operand.error) {
        const { code, message, hint, privateSymbolId } = operand.error;
        this.error(code, message, operand.range, hint, privateSymbolId ? { privateSymbolId } : undefined);
        continue;
      }
      this.error("vela.sem.asmOperand", `ASM operand '${operand.name}' is neither a label of an ASM block, a runtime symbol, nor a function or global visible in this module`,
        operand.range, didYouMean(operand.name, [...operand.callables, ...[...known].sort()])
          ?? "import the function or global into this module, or bind a value with [[in]] or [[out]]");
    }
  }

  /** How many ASM blocks of the loaded modules define each label. */
  private asmLabelDefinitions(): Map<string, number> {
    if (!this.asmLabelCounts) {
      this.asmLabelCounts = new Map();
      for (const block of collectAsmBlocks(this.namespaces.filter((ns) => !ns.parent).map((ns) => ns.decl))) {
        for (const name of asmLabels(asmLines(block.bodyTokens), []).keys()) {
          this.asmLabelCounts.set(name, (this.asmLabelCounts.get(name) ?? 0) + 1);
        }
      }
    }
    return this.asmLabelCounts;
  }

  // -------------------------------------------------------------- expressions

  /** The type of `expr`; an object (`*x` of a class) is a value only where `objectOk`. */
  private checkExpr(expr: ExprNode, options: { objectOk?: boolean; write?: boolean } = {}): VelaType {
    const type = this.inferExpr(expr, options.write ?? false);
    expr.inferredType = type;
    this.expressionTypes.push({ range: expr.range, type });
    if ((type.kind === "class" || type.kind === "interface") && !options.objectOk) {
      this.error("vela.sem.objectValue", `a ${typeToString(type)} object cannot be used as a value; objects are used by reference`, expr.range,
        "use the reference itself, or copy fields with `*y = *x;`");
      return UNKNOWN;
    }
    return type;
  }

  private inferExpr(expr: ExprNode, write: boolean): VelaType {
    switch (expr.kind) {
      case "IntLiteral":
        if (expr.value < 0 || expr.value > 0xffff) {
          this.error("vela.sem.integerOutOfRange", `integer literal ${expr.value} is outside the 16-bit range`, expr.range, "use a value between 0 and 65535");
          return UNKNOWN;
        }
        return expr.value <= 0x7fff ? I16 : U16;
      case "FloatLiteral":
        return F16;
      case "StringLiteral":
        return { kind: "ptr", inner: U8 };
      case "CharLiteral": {
        const code = expr.value.codePointAt(0) ?? 0;
        if (code > 0xff) {
          this.error("vela.sem.charOutOfRange", `char literal U+${code.toString(16).toUpperCase().padStart(4, "0")} is outside the U8 range`, expr.range,
            "Char is U8; use a character with codepoint 0..255");
          return UNKNOWN;
        }
        return U8;
      }
      case "NullLiteral":
        return NULL_PTR;
      case "IdentifierExpr":
        return this.inferIdentifier(expr, write);
      case "BinaryExpr":
        return this.inferBinary(expr);
      case "UnaryExpr":
        return this.inferUnary(expr);
      case "CallExpr":
        return this.inferCall(expr);
      case "MethodCallExpr":
        return this.inferMethodCall(expr);
      case "FieldAccessExpr": {
        if (this.rejectModuleMemberAccess(expr.obj, expr.fieldName)) {
          return UNKNOWN;
        }
        const objType = this.checkExpr(expr.obj, { objectOk: true });
        const actual = objType.kind === "ptr" ? objType.inner : objType;
        const boxed = PRIMITIVE_TO_BOXED[typeToString(actual)];
        if ((actual.kind === "int" || actual.kind === "float") && boxed) {
          this.error("vela.sem.primitiveField", `primitive type '${typeToString(actual)}' has no fields; use the boxed type '${boxed}' instead`, expr.fieldRange);
          return UNKNOWN;
        }
        if (objType.kind === "unknown") {
          return UNKNOWN;
        }
        if (objType.kind === "ptr" && objType.inner.kind === "class") {
          const classType = objType.inner;
          const field = classType.fields.find((candidate) => candidate.name === expr.fieldName);
          if (!field) {
            this.undefinedName("field", expr.fieldName, expr.fieldRange, classType.fields.map((candidate) => candidate.name), `type '${typeToString(classType)}'`);
            return UNKNOWN;
          }
          const declaration = this.fieldDeclaration(classType.key, field.name);
          if (declaration) {
            const ownerKey = this.declKeys.get(declaration.cls)!;
            const ns = this.namespaceOf(ownerKey);
            const editor = this.editorSymbols.get(declaration.field);
            if (!fieldIsPublic(declaration.field) && !this.seesPrivatesOf(ns)) {
              this.privateError(`field '${field.name}' of class ${this.classTypes.get(ownerKey)!.name}`, ns, expr.fieldRange, editor);
            }
            if (editor) this.addReference(editor, expr.fieldName, expr.fieldRange, write);
          }
          return field.type;
        }
        this.error("vela.sem.fieldNonClass", `field access requires a class instance, got ${typeToString(objType)}`, expr.obj.range,
          "use fields only on class values or Ptr<Class> values");
        return UNKNOWN;
      }
      case "IndexExpr": {
        const objType = this.checkExpr(expr.obj);
        const indexType = this.checkExpr(expr.index);
        if (objType.kind === "unknown") {
          return UNKNOWN;
        }
        if (objType.kind !== "ptr") {
          this.error("vela.sem.indexNonPointer", `indexing requires a pointer, got ${typeToString(objType)}`, expr.obj.range, "index only Ptr<T> values");
          return UNKNOWN;
        }
        if (objType.inner.kind === "void") {
          this.error("vela.sem.indexVoidPointer", "cannot index Ptr<U0>", expr.obj.range, "cast the pointer to Ptr<T> with a concrete element type first");
          return UNKNOWN;
        }
        if (indexType.kind !== "unknown" && indexType.kind !== "int") {
          this.error("vela.sem.pointerIndexType", `pointer index must be an integer, got ${typeToString(indexType)}`, expr.index.range, "use an integer byte or element offset");
        }
        return objType.inner;
      }
      case "DerefExpr": {
        const operandType = this.checkExpr(expr.operand);
        if (operandType.kind === "unknown") {
          return UNKNOWN;
        }
        if (operandType.kind !== "ptr") {
          this.error("vela.sem.derefNonPointer", `dereference requires a pointer, got ${typeToString(operandType)}`, expr.operand.range, "use '*' only on Ptr<T> values");
          return UNKNOWN;
        }
        if (operandType.inner.kind === "void") {
          this.error("vela.sem.derefVoidPointer", "cannot dereference Ptr<U0>", expr.operand.range, "cast the pointer to Ptr<T> with a concrete element type first");
          return UNKNOWN;
        }
        return operandType.inner;
      }
      case "AddressOfExpr": {
        const operandType = this.checkExpr(expr.operand, { objectOk: true });
        if (expr.operand.kind === "IdentifierExpr") {
          this.rejectStaticWrite(expr.operand, "vela.sem.staticObjectAddress");
          const sym = this.identifierSymbols.get(expr.operand);
          const currentField = sym?.classKey !== undefined && sym.classKey === this.currentClass;
          if (sym && !sym.isGlobal && !currentField) {
            this.error("vela.sem.addressOfLocal",
              `cannot take address of local or parameter '${expr.operand.name}'; only globals, fields, dereferences and indexed pointers are addressable`, expr.range);
            return UNKNOWN;
          }
        } else if (expr.operand.kind !== "DerefExpr" && expr.operand.kind !== "FieldAccessExpr" && expr.operand.kind !== "IndexExpr") {
          this.error("vela.sem.addressOfNonAddressable", "address-of requires an addressable expression", expr.range);
          return UNKNOWN;
        }
        return operandType.kind === "unknown" ? UNKNOWN : { kind: "ptr", inner: operandType };
      }
      case "InitExpr":
        return this.inferInit(expr);
      case "MallocExpr":
        return this.inferMalloc(expr);
      case "SizeOfExpr":
        this.resolveType(expr.targetType);
        return U16;
      case "CastExpr": {
        const source = this.checkExpr(expr.operand);
        const target = this.resolveType(expr.targetType);
        if (source.kind !== "unknown" && target.kind !== "unknown" && isFloat(source) !== isFloat(target)) {
          this.error("vela.sem.floatCast", `cannot cast ${typeToString(source)} to ${typeToString(target)}`, expr.range,
            "integer and pointer conversions to or from F16 are not supported by the CPU backend");
        }
        return target;
      }
      case "MultiDispatchExpr":
        return this.inferMultiDispatch(expr);
      case "MissingExpr":
        return UNKNOWN;
    }
  }

  private inferIdentifier(expr: ExprNode & { kind: "IdentifierExpr" }, write: boolean): VelaType {
    if (expr.segments.length === 1 && this.rejectUnsupportedReceiverName(expr.name, "receiver", expr.nameRange)) {
      return UNKNOWN;
    }
    const sym = this.lookupPath(expr, expr.nameRange, write);
    if (sym === null) {
      return UNKNOWN;
    }
    if (!sym) {
      this.undefinedName("identifier", expr.name, expr.nameRange, this.visibleNames());
      return UNKNOWN;
    }
    if (sym.kind === "module" || sym.kind === "folder") {
      this.error("vela.sem.notAValue", `'${expr.name}' is a ${sym.kind}, not a value`, expr.nameRange, `reach its elements with a path: ${expr.name}::Name`);
      return UNKNOWN;
    }
    if (sym.kind !== "var" && sym.kind !== "param") {
      this.error("vela.sem.notAValue", `'${expr.name}' is a ${sym.kind}, not a value`, expr.nameRange,
        "use variables, parameters, fields, or call functions with parentheses");
      return UNKNOWN;
    }
    if (sym.classKey !== undefined && !this.accessible(sym)) {
      this.privateError(`field '${expr.name}' of class ${this.classTypes.get(sym.classKey)!.name}`, sym.owner!, expr.nameRange, sym);
    }
    this.identifierSymbols.set(expr, sym);
    if (sym.decl) {
      this.resolvedDeclarations.set(expr, sym.decl);
    }
    if (sym.isStatic) {
      this.staticObjectExprs.add(expr);
    }
    return sym.type;
  }

  private inferBinary(expr: BinaryExprNode): VelaType {
    const left = this.checkExpr(expr.left);
    const right = this.checkExpr(expr.right);
    const known = left.kind !== "unknown" && right.kind !== "unknown";
    if (["==", "!=", "<", ">", "<=", ">="].includes(expr.op)) {
      if (known) {
        this.checkComparisonOperands(expr, left, right);
      } else if (["<", ">", "<=", ">="].includes(expr.op)) {
        this.checkKnownOperands(expr, left, right, "vela.sem.comparisonOperands");
      }
      return this.booleanType(expr.range);
    }
    if (expr.op === "&&" || expr.op === "||") {
      if (left.kind !== "unknown" && !isBoolLike(left)) {
        this.error("vela.sem.logicalOperand", `left operand of '${expr.op}' must be Bool, got ${typeToString(left)}`, expr.left.range);
      }
      if (right.kind !== "unknown" && !isBoolLike(right)) {
        this.error("vela.sem.logicalOperand", `right operand of '${expr.op}' must be Bool, got ${typeToString(right)}`, expr.right.range);
      }
      return this.booleanType(expr.range);
    }
    if (!known) {
      this.checkKnownOperands(expr, left, right, "vela.sem.arithmeticOperand");
      return UNKNOWN;
    }
    if (["+", "-", "*", "/", "%"].includes(expr.op)) {
      if (!isNumeric(left) || !isNumeric(right)) {
        this.error("vela.sem.arithmeticOperand", `operator '${expr.op}' requires numeric operands, got ${typeToString(left)} and ${typeToString(right)}`, expr.range,
          "use arithmetic only with integer or F16 values");
        return UNKNOWN;
      }
      if (expr.op === "%" && (isFloat(left) || isFloat(right))) {
        this.error("vela.sem.moduloFloat", "operator '%' requires integer operands", expr.range, "use '/' for F16 division; modulo is integer-only");
        return UNKNOWN;
      }
      const common = this.numericCommonType(left, right, expr.left, expr.right);
      if (!common) {
        this.error("vela.sem.incompatibleNumericOperands", `operator '${expr.op}' requires compatible numeric operands, got ${typeToString(left)} and ${typeToString(right)}`,
          expr.range, "use Cast<T>(expr) when signedness conversion is intentional");
        return UNKNOWN;
      }
      return common;
    }
    if (isFloat(left) || isFloat(right)) {
      return F16;
    }
    if (left.kind === "ptr") {
      return left;
    }
    return typeSize(left) >= typeSize(right) ? left : right;
  }

  /**
   * A numeric operator with one undefined operand: the compiler stops at the undefined name, the
   * editor still reports the other operand when no type would make the operation valid.
   */
  private checkKnownOperands(expr: BinaryExprNode, left: VelaType, right: VelaType, code: string): void {
    for (const [side, type, operand] of [["left", left, expr.left], ["right", right, expr.right]] as const) {
      if (type.kind === "unknown") {
        continue;
      }
      if (!isNumeric(type)) {
        this.error(code, `${side} operand of '${expr.op}' must be numeric, got ${typeToString(type)}`, operand.range);
      } else if (expr.op === "%" && isFloat(type)) {
        this.error("vela.sem.moduloFloat", "operator '%' requires integer operands", operand.range, "use '/' for F16 division; modulo is integer-only");
      }
    }
  }

  private checkComparisonOperands(expr: BinaryExprNode, left: VelaType, right: VelaType): void {
    const op = expr.op;
    const got = `got ${typeToString(left)} and ${typeToString(right)}`;
    if (["<", ">", "<=", ">="].includes(op)) {
      if (isNumeric(left) && isNumeric(right)) {
        if (!this.numericCommonType(left, right, expr.left, expr.right)) {
          this.error("vela.sem.comparisonOperands", `operator '${op}' requires compatible numeric operands, ${got}`, expr.range,
            "use Cast<T>(expr) when signedness conversion is intentional");
        }
        return;
      }
      this.error("vela.sem.comparisonOperands", `operator '${op}' requires numeric operands, ${got}`, expr.range,
        "ordered comparisons are only defined for integer and F16 values");
      return;
    }
    if (isBoolLike(left) || isBoolLike(right)) {
      if (!(isBoolLike(left) && isBoolLike(right))) {
        this.error("vela.sem.equalityOperands", `operator '${op}' requires compatible operands, ${got}`, expr.range, "Bool values only compare with Bool values");
      }
      return;
    }
    if (isNumeric(left) && isNumeric(right)) {
      if (!this.numericCommonType(left, right, expr.left, expr.right)) {
        this.error("vela.sem.equalityOperands", `operator '${op}' requires compatible operands, ${got}`, expr.range,
          "use Cast<T>(expr) when signedness conversion is intentional");
      }
      return;
    }
    if (!this.argumentCompatible(left, right, expr.right) && !this.argumentCompatible(right, left, expr.left)) {
      this.error("vela.sem.equalityOperands", `operator '${op}' requires compatible operands, ${got}`, expr.range,
        "compare values of compatible types or use Cast<T>(expr) intentionally");
    }
  }

  private numericCommonType(left: VelaType, right: VelaType, leftExpr: ExprNode, rightExpr: ExprNode): VelaType | undefined {
    if (isFloat(left) && isFloat(right)) {
      return F16;
    }
    if (isInteger(left) && isInteger(right)) {
      if (this.argumentCompatible(left, right, rightExpr)) return left;
      if (this.argumentCompatible(right, left, leftExpr)) return right;
    }
    return undefined;
  }

  private inferUnary(expr: UnaryExprNode): VelaType {
    const operand = this.checkExpr(expr.operand);
    if (expr.op === "!") {
      if (operand.kind !== "unknown" && !isBoolLike(operand)) {
        this.error("vela.sem.notOperand", `operand of '!' must be Bool, got ${typeToString(operand)}`, expr.operand.range);
      }
      return this.booleanType(expr.range);
    }
    if (expr.op === "post++" || expr.op === "post--") {
      const shown = expr.op.slice(-2);
      this.rejectStaticWrite(expr.operand);
      if (!isLvalue(expr.operand)) {
        this.error("vela.sem.incrementTarget", `operator '${shown}' requires an assignable target`, expr.operand.range,
          "use increment or decrement on variables, fields, dereferences, or indexed elements");
        return UNKNOWN;
      }
      if (operand.kind !== "unknown" && operand.kind !== "int") {
        this.error("vela.sem.incrementInteger", `operator '${shown}' requires an integer target, got ${typeToString(operand)}`, expr.operand.range,
          "increment and decrement are integer-only");
        return UNKNOWN;
      }
      return operand;
    }
    if (operand.kind === "unknown") {
      return UNKNOWN;
    }
    if (expr.op === "-" && !isNumeric(operand)) {
      this.error("vela.sem.unaryMinus", `operator '-' requires a numeric operand, got ${typeToString(operand)}`, expr.operand.range,
        "use unary '-' only with integer or F16 values");
      return UNKNOWN;
    }
    if (expr.op === "-" && expr.operand.kind === "IntLiteral") {
      const value = -expr.operand.value;
      if (!intFits(value, I16)) {
        this.error("vela.sem.integerOutOfRange", `integer literal ${value} is outside the I16 range`, expr.range, "use a value between -32768 and 32767");
        return UNKNOWN;
      }
      return I16;
    }
    return operand;
  }

  private inferCall(expr: CallExprNode): VelaType {
    const callee = expr.callee;
    if (callee.kind !== "IdentifierExpr") {
      this.error("vela.sem.nonIdentifierCall", "call target must be a function name", callee.range);
      expr.args.forEach((argument) => this.checkExpr(argument));
      return UNKNOWN;
    }
    if (callee.segments.length === 1 && this.rejectUnsupportedReceiverName(callee.name, "function", callee.nameRange)) {
      return UNKNOWN;
    }
    const sym = this.lookupPath(callee, callee.nameRange);
    const argTypes = expr.args.map((argument) => this.checkExpr(argument));
    if (sym === null) {
      return UNKNOWN;
    }
    if (!sym) {
      this.undefinedName("function", callee.name, callee.nameRange, this.visibleNames(["func"]));
      return UNKNOWN;
    }
    if (sym.kind !== "func") {
      this.error("vela.sem.notFunction", `'${callee.name}' is a ${sym.kind}, not a function`, callee.nameRange);
      return UNKNOWN;
    }
    if (sym.editor) {
      this.addCallEdge(sym.editor, callee.nameRange);
    }
    if (this.checkArity(callee.name, sym.params!.length, expr.args.length, expr.range)) {
      this.checkArgumentTypes(callee.name, sym.params!, argTypes, expr.args);
    }
    return sym.returnType ?? UNKNOWN;
  }

  private inferMethodCall(expr: MethodCallExprNode): VelaType {
    if (this.rejectModuleMemberAccess(expr.obj, `${expr.method}()`)) {
      expr.args.forEach((argument) => this.checkExpr(argument));
      return UNKNOWN;
    }
    const objType = this.checkExpr(expr.obj, { objectOk: true });
    const argTypes = expr.args.map((argument) => this.checkExpr(argument));
    const actual = objType.kind === "ptr" ? objType.inner : objType;
    const boxed = PRIMITIVE_TO_BOXED[typeToString(actual)];
    if ((actual.kind === "int" || actual.kind === "float") && boxed) {
      this.error("vela.sem.primitiveMethod", `primitive type '${typeToString(actual)}' has no methods; use the boxed type '${boxed}' instead`, expr.methodRange);
      return UNKNOWN;
    }
    if (objType.kind === "unknown") {
      return UNKNOWN;
    }
    const owner = objType.kind === "ptr" && (objType.inner.kind === "class" || objType.inner.kind === "interface") ? objType.inner
      : objType.kind === "class" ? objType : undefined;
    if (!owner) {
      this.error("vela.sem.methodNonClass", `method call requires a class instance, got ${typeToString(objType)}`, expr.obj.range,
        "use methods only on class values or Ptr<Class> values");
      return UNKNOWN;
    }
    const method = this.findMethodDecl(owner.key, expr.method);
    if (!method) {
      this.undefinedName("method", expr.method, expr.methodRange, this.visibleMethods(owner.key).map((candidate) => candidate.name), `type '${typeToString(owner)}'`);
      return UNKNOWN;
    }
    const callable = `${typeToString(owner)}.${expr.method}`;
    const params = method.params.map((param) => this.resolveType(param.typeExpr));
    if (this.checkArity(callable, params.length, expr.args.length, expr.range)) {
      this.checkArgumentTypes(callable, params, argTypes, expr.args);
    }
    this.checkMethodAccess(method, expr.methodRange);
    const editor = this.editorSymbols.get(method);
    if (editor) {
      this.addReference(editor, expr.method, expr.methodRange);
      this.addCallEdge(editor, expr.methodRange);
    }
    return this.resolveType(method.returnType);
  }

  /** `_reject_module_member_access`: `.` after a module or folder name, which `::` reaches. */
  private rejectModuleMemberAccess(obj: ExprNode, member: string): boolean {
    if (obj.kind !== "IdentifierExpr") {
      return false;
    }
    const sym = this.lookupPath(obj, obj.nameRange);
    if (sym?.kind !== "module" && sym?.kind !== "folder") {
      return false;
    }
    this.error("vela.sem.moduleMemberAccess", `'${obj.name}' is a ${sym.kind}, not an object; '.' reaches fields and methods of objects`, obj.nameRange,
      `use ${obj.name}::${member}`);
    return true;
  }

  private inferInit(expr: InitExprNode): VelaType {
    const sym = this.lookupPath(expr.classPath, expr.classNameRange);
    if (sym === null) {
      expr.kwargs.forEach((argument) => this.checkExpr(argument.value));
      return UNKNOWN;
    }
    if (!sym || sym.kind !== "class") {
      this.undefinedName("class", expr.className, expr.classNameRange, this.visibleNames(["class"]));
      expr.kwargs.forEach((argument) => this.checkExpr(argument.value));
      return UNKNOWN;
    }
    const classType = sym.type as ClassType;
    this.checkNamedArgs(`Init<${expr.className}>`, classType.key, expr.kwargs, expr.range);
    if (classType.canonicalBool && this.currentNs?.key !== BOOL_MODULE.join("::")) {
      this.warning("vela.sem.explicitBoolInit", "explicit Init<Bool> creates a separate mutable Bool; use true or false", expr.range,
        "use the shared true or false objects (Bool flag = true;) or a comparison");
    }
    return classReference(classType, expr.className);
  }

  private inferMalloc(expr: MallocExprNode): VelaType {
    const size = this.checkExpr(expr.size);
    if (size.kind !== "unknown" && size.kind !== "int") {
      this.error("vela.sem.mallocSize", `Malloc size must be an integer, got ${typeToString(size)}`, expr.size.range,
        "pass the allocation size in bytes as an integer expression");
    } else {
      const literal = intLiteralValue(expr.size);
      if (literal !== undefined && literal < 0) {
        this.error("vela.sem.mallocNegative", `Malloc size must be non-negative, got ${literal}`, expr.size.range, "pass a non-negative byte count");
      }
    }
    return { kind: "ptr", inner: U0 };
  }

  private inferMultiDispatch(expr: MultiDispatchExprNode): VelaType {
    const argTypes = expr.args.map((argument) => this.checkExpr(argument));
    const targets: (ClassType | InterfaceType)[] = [];
    for (const target of expr.targets) {
      let type = this.checkExpr(target, { objectOk: true });
      if (isObjectReference(type)) {
        type = type.inner;
      }
      if (type.kind === "unknown") {
        return U0;
      }
      if (type.kind !== "class" && type.kind !== "interface") {
        this.error("vela.sem.multiDispatchTarget", `multi-dispatch target must be a class instance, got ${typeToString(type)}`, target.range,
          "use {a, b}.method(...) only with class values");
        return U0;
      }
      targets.push(type);
    }
    if (targets.length === 0) {
      return U0;
    }
    const ownerKey = this.dispatchOwner(targets.map((target) => target.key), expr.method);
    if (!ownerKey) {
      const names = [...new Map(targets.map((target) => [target.key, typeToString(target)])).values()];
      const listed = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]!;
      this.error("vela.sem.multiDispatchOwner", `multi-dispatch targets ${listed} have no common ancestor other than Storeable with a method '${expr.method}'`,
        expr.range, "the targets must share a class or type ancestor that declares or inherits the method");
      return U0;
    }
    const method = this.findMethodDecl(ownerKey, expr.method)!;
    this.checkMethodAccess(method, expr.range);
    const owner = this.classTypes.get(ownerKey)?.name ?? this.typeDecls.get(ownerKey)!.name;
    const returnType = this.resolveType(method.returnType);
    if (returnType.kind !== "void" && returnType.kind !== "unknown") {
      this.error("vela.sem.multiDispatchReturn", `multi-dispatch method '${owner}.${expr.method}' must return U0, got ${typeToString(returnType)}`, expr.range,
        "a multi-dispatch call discards results, so its method shall return U0");
      return U0;
    }
    const callable = `${owner}.${expr.method}`;
    const params = method.params.map((param) => this.resolveType(param.typeExpr));
    if (this.checkArity(callable, params.length, expr.args.length, expr.range)) {
      this.checkArgumentTypes(callable, params, argTypes, expr.args);
    }
    // Each target runs the method its own class has: navigation lists every one of them.
    const implementations = new Set(targets.map((target) => this.findMethodDecl(target.key, expr.method) ?? method));
    for (const implementation of implementations) {
      const editor = this.editorSymbols.get(implementation);
      if (editor) {
        this.addReference(editor, expr.method, expr.methodRange);
        this.addCallEdge(editor, expr.methodRange);
      }
    }
    return U0;
  }

  /** `_dispatch_owner`: the nearest ancestor of every target, other than Storeable, with `method`. */
  private dispatchOwner(targets: string[], method: string): string | undefined {
    const lineage = (key: string): string[] => [key, ...this.ancestorKeys(key)];
    const shared = targets.length > 1
      ? targets.slice(1).map((key) => new Set(lineage(key))).reduce((left, right) => new Set([...left].filter((key) => right.has(key))))
      : undefined;
    return lineage(targets[0]!).find((candidate) =>
      candidate !== STOREABLE_KEY && (!shared || shared.has(candidate)) && this.findMethodDecl(candidate, method) !== undefined);
  }

  /** `_visible_methods`: methods callable on a reference to `owner`, nearest first. */
  private visibleMethods(owner: string): FunctionDeclNode[] {
    const methods: FunctionDeclNode[] = [];
    let classKey: string | undefined = owner;
    if (this.typeDecls.has(owner)) {
      for (const type of this.typeChain(owner).reverse()) methods.push(...type.methods);
      classKey = this.storeableRoot;
    }
    const seen = new Set<ClassDeclNode>();
    for (let cls = classKey ? this.classDecls.get(classKey) : undefined; cls && !seen.has(cls);) {
      seen.add(cls);
      methods.push(...cls.methods);
      const parent = this.classParent(cls);
      cls = parent ? this.classDecls.get(parent) : undefined;
    }
    return methods;
  }

  private findMethodDecl(owner: string, name: string): FunctionDeclNode | undefined {
    return this.visibleMethods(owner).find((method) => method.name === name);
  }

  /** The OnFree that `Free` runs for an object of class `classKey`: its own or the nearest ancestor's. */
  private effectiveOnFree(classKey: string): VelaSymbol | undefined {
    const seen = new Set<ClassDeclNode>();
    for (let cls = this.classDecls.get(classKey); cls && !seen.has(cls);) {
      if (cls.onFree) {
        return this.editorSymbols.get(cls.onFree);
      }
      seen.add(cls);
      const parent = this.classParent(cls);
      cls = parent ? this.classDecls.get(parent) : undefined;
    }
    return undefined;
  }

  /** `_check_call_arity`; true when the counts match and the argument types are worth checking. */
  private checkArity(callable: string, expected: number, actual: number, range: VelaRange): boolean {
    if (expected === actual) {
      return true;
    }
    this.error("vela.sem.arity", `${callable} expects ${expected} ${expected === 1 ? "argument" : "arguments"}, got ${actual}`, range,
      "adjust the argument list to match the declaration");
    return false;
  }

  private checkArgumentTypes(callable: string, expected: VelaType[], actual: VelaType[], args: ExprNode[]): void {
    expected.forEach((expectedType, index) => {
      const actualType = actual[index];
      const argument = args[index];
      if (!actualType || !argument || this.argumentCompatible(expectedType, actualType, argument)) {
        return;
      }
      this.error("vela.sem.argumentType", `argument ${index + 1} of ${callable} expects ${typeToString(expectedType)}, got ${mismatchSourceName(expectedType, actualType)}`,
        argument.range, conversionHint(expectedType, actualType));
    });
  }

  /** `_argument_compatible`: an integer literal that fits, a compatible type, or the `null` literal for any pointer. */
  private argumentCompatible(expected: VelaType, actual: VelaType, expr: ExprNode): boolean {
    const literal = intLiteralValue(expr);
    if (expected.kind === "int" && actual.kind === "int" && literal !== undefined) {
      return intFits(literal, expected);
    }
    return typesCompatible(expected, actual) || expr.kind === "NullLiteral" && expected.kind === "ptr";
  }

  private checkInitializerCompatible(target: VelaType, source: VelaType, expr: ExprNode): void {
    if (target.kind === "unknown" || source.kind === "unknown" || this.initializerCompatible(target, source, expr)) {
      return;
    }
    this.error("vela.sem.incompatibleInitializer", `cannot initialise ${typeToString(target)} from ${mismatchSourceName(target, source)}`, expr.range,
      conversionHint(target, source));
  }

  /** `_initializer_compatible`: also `P p = 5;` when the effective OnAlloc of P takes exactly that one value. */
  private initializerCompatible(target: VelaType, source: VelaType, expr: ExprNode): boolean {
    if (this.argumentCompatible(target, source, expr)) {
      return true;
    }
    if (isBoolLike(target)) {
      return isBoolLike(source);
    }
    if (!(target.kind === "ptr" && target.inner.kind === "class" && source.kind !== "ptr")) {
      return false;
    }
    const params = this.effectiveOnAllocParams(target.inner.key);
    return params.length === 1 && this.argumentCompatible(this.resolveType(params[0]!.typeExpr), source, expr);
  }

  private isStaticGlobalInitializer(type: VelaType, expr: ExprNode): boolean {
    if (type.kind === "int") {
      return intLiteralValue(expr) !== undefined;
    }
    if (type.kind === "float") {
      return floatLiteralValue(expr) !== undefined;
    }
    if (type.kind === "ptr") {
      return expr.kind === "NullLiteral" || expr.kind === "IdentifierExpr" && this.staticObjectExprs.has(expr);
    }
    return false;
  }

  // ------------------------------------------------------------------- types

  /** `_resolve_type`: once per type expression, in the scope where it is first resolved. */
  private resolveType(texpr: TypeExprNode): VelaType {
    const cached = this.resolvedTypes.get(texpr);
    if (cached) {
      return cached;
    }
    const resolved = this.resolveTypeUncached(texpr);
    this.resolvedTypes.set(texpr, resolved);
    return resolved;
  }

  private resolveTypeUncached(texpr: TypeExprNode): VelaType {
    if (texpr.kind === "MissingType") {
      return UNKNOWN;
    }
    if (texpr.kind === "PtrType") {
      let inner = this.resolveType(texpr.inner);
      if (inner.kind === "unknown") {
        return UNKNOWN;
      }
      if (inner.kind === "ptr" && inner.implicitClassReference && (inner.inner.kind === "class" || inner.inner.kind === "interface")) {
        inner = inner.inner;
      }
      return { kind: "ptr", inner, sourceName: sourceTypeName(texpr) };
    }
    if (texpr.segments.length === 1 && Object.hasOwn(PRIMITIVE_TYPES, texpr.name)) {
      return PRIMITIVE_TYPES[texpr.name]!;
    }
    const sym = this.lookupPath(texpr, texpr.nameRange);
    if (sym === null) {
      return UNKNOWN;
    }
    if (sym?.kind === "alias") {
      const decl = sym.decl as AliasDeclNode;
      const alias = this.pendingAliases.has(decl) ? this.resolveAlias(decl) : sym.type;
      return alias.kind === "ptr" ? { ...alias, sourceName: texpr.name } : alias;
    }
    if (sym?.kind === "class" || sym?.kind === "type") {
      return classReference(sym.type as ClassType | InterfaceType, texpr.name);
    }
    if (!this.unloadedPrelude.has(texpr.name)) {
      this.error("vela.sem.unknownType", `unknown type '${texpr.name}'`, texpr.nameRange,
        didYouMean(texpr.name, this.visibleNames(["class", "type", "alias"])) ?? "use a primitive type, class name, type declaration, alias, or Ptr<T>");
    }
    return UNKNOWN;
  }

  /** `_resolve_alias`: an alias resolved once, in its own module; a cycle is reported from its smallest path. */
  private resolveAlias(decl: AliasDeclNode): VelaType {
    const pending = this.pendingAliases.get(decl)!;
    const { ns, sym } = pending;
    this.require(ns.group, IMPORTED);
    const active = this.activeAliases.findIndex((entry) => entry.decl === decl);
    if (active >= 0) {
      const cycle = this.activeAliases.slice(active);
      const paths = cycle.map((entry) => `${entry.ns.key}::${entry.decl.name}`);
      const start = paths.indexOf([...paths].sort()[0]!);
      const rotated = [...cycle.slice(start), ...cycle.slice(0, start)];
      const names = rotated.map((entry) => `'${entry.decl.name}'`);
      const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      this.error("vela.sem.unknownType", `cyclic alias involving ${listed}`, rotated[0]!.decl.nameRange, "break the alias cycle by naming a concrete type");
      return UNKNOWN;
    }
    this.activeAliases.push({ decl, ns });
    const saved = { scope: this.scope, ns: this.currentNs };
    this.scope = ns.scope;
    this.currentNs = ns;
    let resolved: VelaType;
    try {
      resolved = this.resolveType(decl.targetType);
    } finally {
      this.scope = saved.scope;
      this.currentNs = saved.ns;
      this.activeAliases.pop();
    }
    sym.type = resolved;
    if (sym.editor) sym.editor.type = resolved;
    this.pendingAliases.delete(decl);
    return resolved;
  }

  private checkSignatureValueTypes(fn: FunctionDeclNode): void {
    for (const param of fn.params) {
      this.rejectUnsupportedReceiverName(param.name, `function '${fn.name}': parameter`, param.nameRange);
      this.checkValueStorageType(this.resolveType(param.typeExpr), `parameter '${param.name}'`, param.nameRange);
    }
  }

  private checkValueStorageType(type: VelaType, subject: string, range: VelaRange): void {
    if (type.kind === "void") {
      this.error("vela.sem.voidStorage", `${subject} cannot have type U0`, range, "use U0 only as a function return type or inside Ptr<U0>");
    }
  }

  /** `_reject_unsupported_receiver_name`: true when `name` is `this`, which Vela does not have. */
  private rejectUnsupportedReceiverName(name: string, subject: string, range: VelaRange): boolean {
    if (name !== UNSUPPORTED_RECEIVER_NAME) {
      return false;
    }
    this.error("vela.sem.unsupportedReceiverName", `${subject} name 'this' is reserved; use 'self' for the current object`, range,
      "'self' is the implicit receiver inside class methods; 'this' is not part of Vela");
    return true;
  }

  // ------------------------------------------------------------- bookkeeping

  private pushScope(): void {
    this.scope = new Scope(this.scope);
  }

  private popScope(): void {
    this.scope = this.scope.parent ?? this.scope;
  }

  private visibleNames(kinds?: SymKind[]): string[] {
    return [...this.scope.visibleSymbols()].filter(([, sym]) => !kinds || kinds.includes(sym.kind)).map(([name]) => name);
  }

  private inheritableNames(): string[] {
    return this.visibleNames(["class", "type"]);
  }

  private undefinedName(kind: string, name: string, range: VelaRange, candidates: Iterable<string>, owner?: string): void {
    if (!owner && this.unloadedPrelude.has(name)) {
      return;
    }
    const subject = `${kind} '${name}'`;
    this.error("vela.sem.unknownIdentifier", owner ? `${owner} has no ${subject}` : `undefined ${subject}`, range,
      didYouMean(name, candidates) ?? "check the spelling, declaration order, and imports");
  }

  private selfSymbol(cls: ClassDeclNode, type: VelaType): VelaSymbol {
    return this.addSymbol({
      id: localId(this.parse.uri, cls.name, "self", IMPLICIT_RECEIVER_NAME, cls.nameRange.start.offset), name: IMPLICIT_RECEIVER_NAME, kind: "param",
      type, uri: this.parse.uri, range: cls.nameRange, selectionRange: cls.nameRange, moduleName: this.currentNs?.editorKey, className: cls.name, generated: true,
    });
  }

  /** The editor symbol of `symbol.id`, recorded once; a declaration reached again keeps its first symbol. */
  private addSymbol(symbol: VelaSymbol): VelaSymbol {
    const existing = this.symbolsById.get(symbol.id);
    if (existing) {
      if (symbol.decl) this.editorSymbols.set(symbol.decl, existing);
      return existing;
    }
    if (symbol.decl?.kind === "VarDecl") {
      symbol.staticObject = symbol.decl.tags.includes("static");
    }
    const decl = symbol.decl;
    symbol.declaredType = decl?.kind === "FunctionDecl" ? decl.returnType
      : decl?.kind === "ParamDecl" || decl?.kind === "VarDecl" ? decl.typeExpr
      : decl?.kind === "AliasDecl" ? decl.targetType : symbol.declaredType;
    symbol.documentation = sourceDocumentationForSymbol(symbol);
    this.symbols.push(symbol);
    this.symbolsById.set(symbol.id, symbol);
    if (symbol.decl) this.editorSymbols.set(symbol.decl, symbol);
    return symbol;
  }

  /** A reference to the binding `sym` at `range` of the analyzed file. */
  private reference(sym: Sym, name: string, range: VelaRange, write = false): void {
    if (sym.editor) {
      this.addReference(sym.editor, name, range, write);
    }
  }

  private addReference(symbol: Pick<VelaSymbol, "id">, name: string, range: VelaRange, write = false): void {
    if (range.uri !== this.parse.uri) {
      return;
    }
    const key = `${symbol.id}\u0000${range.start.offset}:${range.end.offset}\u0000${write ? "write" : "read"}`;
    if (this.referenceKeys.has(key)) {
      return;
    }
    this.referenceKeys.add(key);
    this.references.push({ symbolId: symbol.id, name, range, uri: range.uri, write });
  }

  private addCallEdge(to: VelaSymbol, range: VelaRange): void {
    if (this.currentFunctionSymbol && range.uri === this.parse.uri) {
      this.callEdges.push({ from: this.currentFunctionSymbol, to, range });
    }
  }

  private error(code: string, message: string, range: VelaRange, hint?: string, extra?: DiagnosticExtra): void {
    this.report(DiagnosticSeverity.Error, code, message, range, hint, extra);
  }

  private warning(code: string, message: string, range: VelaRange, hint?: string): void {
    this.report(DiagnosticSeverity.Warning, code, message, range, hint);
  }

  /** Only the analyzed file's problems: each loaded file reports its own in its own analysis. */
  private report(severity: DiagnosticSeverity, code: string, message: string, range: VelaRange, hint?: string, extra?: DiagnosticExtra): void {
    if (range.uri !== this.parse.uri) {
      return;
    }
    const key = `${range.start.offset}:${range.end.offset}\u0000${code}\u0000${message}`;
    if (this.diagnosticKeys.has(key)) {
      return;
    }
    this.diagnosticKeys.add(key);
    this.diagnostics.push({ code, message, severity, range, hint, source: "vela-lsp", ...extra });
  }
}

// --------------------------------------------------------------------- helpers

/** Id of a module element: its file and its path inside the file, stable across analyses. */
/** The id of a module or module element: its file and its path within the file. */
export function elementId(uri: string, filePath: string, kind: string): string {
  return `${uri}#${filePath}:${kind}`;
}

function memberId(uri: string, ownerFilePath: string, name: string, kind: string): string {
  return `${uri}#${ownerFilePath}.${name}:${kind}`;
}

function localId(uri: string, owner: string, kind: string, name: string, offset: number): string {
  return `${uri}#${owner}.${kind}.${name}@${offset}`;
}

/** The kind a declaration has in the compiler's messages about module members. */
function declKind(node: DeclNode): string {
  switch (node.kind) {
    case "ModuleDecl":
      return "module";
    case "AliasDecl":
      return "alias";
    case "ClassDecl":
      return "class";
    case "TypeDecl":
      return "type";
    case "FunctionDecl":
      return "function";
    case "VarDecl":
      return "variable";
  }
}

function symbolKindName(sym: Sym): string {
  return sym.kind === "func" ? "function" : sym.kind === "var" ? "variable" : sym.kind === "param" ? "parameter" : sym.kind;
}

/** The full path of a module element or module, as messages name it. */
function symbolPath(sym: Sym): string {
  return sym.editor?.key ?? sym.name;
}

/** Where the compiler locates a function, field or global: the start of its type. */
function typeLocation(texpr: TypeExprNode): VelaRange {
  return texpr.range;
}

/** Where the compiler locates an import item: its last segment, or its `*`. */
function importItemLocation(item: ImportItemNode): VelaRange {
  return item.glob ? item.tree.globRange ?? item.range : item.pathRanges.at(-1) ?? item.range;
}

/** `range` when it is on the line the compiler reports, else that location. */
function sameLine(range: VelaRange, location: VelaRange): VelaRange {
  return range.start.line === location.start.line ? range : location;
}

function prefixRange(range: VelaRange, length: number): VelaRange {
  const start = range.start;
  return { uri: range.uri, start, end: { line: start.line, column: start.column + length, offset: start.offset + length } };
}

/** A fresh AST of a parsed file, for a file that one analysis declares twice. */
function reparse(parse: ParseResult): ParseResult {
  const lexed = new Lexer(parse.text, parse.uri).tokenize();
  return parseVela(parse.text, parse.uri, lexed.tokens, lexed.diagnostics);
}

/** A field is public when `[[visible]]` and without accessors; `get`/`set` publish the accessors instead. */
function fieldIsPublic(field: VarDeclNode): boolean {
  return field.tags.includes("visible") && !field.tags.includes("get") && !field.tags.includes("set");
}

function classReference(type: ClassType | InterfaceType, sourceName: string): VelaType {
  return { kind: "ptr", inner: type, implicitClassReference: true, sourceName };
}

function sourceTypeName(texpr: TypeExprNode): string {
  if (texpr.kind === "PtrType") {
    return `Ptr<${sourceTypeName(texpr.inner)}>`;
  }
  return texpr.name;
}

function sameSignature(left: { returnType: VelaType; params: VelaType[] }, right: { returnType: VelaType; params: VelaType[] }): boolean {
  return typeEquals(left.returnType, right.returnType)
    && left.params.length === right.params.length
    && left.params.every((param, index) => typeEquals(param, right.params[index]!));
}

function signatureText(signature: { returnType: VelaType; params: VelaType[] }): string {
  return `${typeToString(signature.returnType)}(${signature.params.map((param) => typeToString(param)).join(", ")})`;
}

/** `_mismatch_source_name`: the actual type as a message shows it, with its path when the spellings collide. */
function mismatchSourceName(expected: VelaType, actual: VelaType): string {
  if (expected.kind === "ptr" && expected.inner.kind === "class" && actual.kind === "class") {
    return `${typeToString(actual)} class value`;
  }
  if (typeToString(actual) === typeToString(expected) && !typeEquals(actual, expected)) {
    const inner = actual.kind === "ptr" ? actual.inner : actual;
    if (inner.kind === "class" || inner.kind === "interface") {
      return `${typeToString(actual)} (${inner.key})`;
    }
  }
  return typeToString(actual);
}

function conversionHint(expected: VelaType, actual: VelaType, fallback = "use Cast<T>(expr) only when the conversion is intentional"): string {
  if (expected.kind === "ptr" && expected.inner.kind === "class" && actual.kind === "class") {
    return "pass an object reference, not a dereferenced class layout";
  }
  if (isObjectReference(expected) && typeEquals(actual, NULL_PTR)) {
    return `a Ptr<U0> value becomes an object reference only through Cast<${typeToString(expected)}>(expr)`;
  }
  if (isObjectReference(expected) && isObjectReference(actual)) {
    const shown = typeToString(expected);
    return `only references to ${shown} or to its descendants convert implicitly; use Cast<${shown}>(expr) to convert a reference to an ancestor or an unrelated class`;
  }
  return fallback;
}

function sourceDocumentationForSymbol(symbol: VelaSymbol): string | undefined {
  const decl = symbol.decl;
  return decl && decl.name === symbol.name ? decl.documentation : undefined;
}

/** `process_tags` accessors: the getter returns the field, the setter assigns `value` to it. */
function makeGeneratedGetter(field: VarDeclNode, name: string): FunctionDeclNode {
  return {
    kind: "FunctionDecl", documentation: field.documentation, returnType: field.typeExpr, name, nameRange: field.nameRange,
    tags: field.tags.includes("visible") ? ["visible"] : [], tagRanges: [], params: [],
    body: [{ kind: "ReturnStmt", value: selfField(field), range: field.range }],
    isSkeleton: false, generated: true, range: field.range,
  };
}

function makeGeneratedSetter(field: VarDeclNode, name: string): FunctionDeclNode {
  const range = field.nameRange;
  return {
    kind: "FunctionDecl", documentation: field.documentation,
    returnType: { kind: "NamedType", name: "U0", segments: ["U0"], segmentRanges: [range], nameRange: range, range },
    name, nameRange: range, tags: field.tags.includes("visible") ? ["visible"] : [], tagRanges: [],
    params: [{ kind: "ParamDecl", typeExpr: field.typeExpr, name: "value", nameRange: range, range: field.range }],
    body: [{
      kind: "Assignment", target: selfField(field), op: "=", range: field.range,
      value: { kind: "IdentifierExpr", name: "value", segments: ["value"], segmentRanges: [range], nameRange: range, range },
    }],
    isSkeleton: false, generated: true, range: field.range,
  };
}

function selfField(field: VarDeclNode): ExprNode {
  const range = field.nameRange;
  return {
    kind: "FieldAccessExpr", fieldName: field.name, fieldRange: range, range,
    obj: { kind: "IdentifierExpr", name: IMPLICIT_RECEIVER_NAME, segments: [IMPLICIT_RECEIVER_NAME], segmentRanges: [range], nameRange: range, range },
  };
}

function isLvalue(expr: ExprNode): boolean {
  return expr.kind === "IdentifierExpr" || expr.kind === "FieldAccessExpr" || expr.kind === "DerefExpr" || expr.kind === "IndexExpr";
}

/** `_validate_static_object` arguments: literals, a negated numeric literal, or a name. */
function isStaticSourceValue(expr: ExprNode): boolean {
  return ["IntLiteral", "FloatLiteral", "CharLiteral", "StringLiteral", "NullLiteral", "IdentifierExpr"].includes(expr.kind)
    || expr.kind === "UnaryExpr" && expr.op === "-" && (expr.operand.kind === "IntLiteral" || expr.operand.kind === "FloatLiteral");
}

function intLiteralValue(expr: ExprNode): number | undefined {
  if (expr.kind === "IntLiteral") {
    return expr.value;
  }
  if (expr.kind === "CharLiteral") {
    return expr.value.codePointAt(0) ?? 0;
  }
  if (expr.kind === "UnaryExpr" && expr.op === "-" && expr.operand.kind === "IntLiteral") {
    return -expr.operand.value;
  }
  return undefined;
}

function floatLiteralValue(expr: ExprNode): number | undefined {
  if (expr.kind === "FloatLiteral") {
    return expr.value;
  }
  if (expr.kind === "UnaryExpr" && expr.op === "-" && expr.operand.kind === "FloatLiteral") {
    return -expr.operand.value;
  }
  return undefined;
}

function intFits(value: number, type: VelaType): boolean {
  if (type.kind !== "int") {
    return false;
  }
  const low = type.signed ? -(2 ** (type.bits - 1)) : 0;
  const high = type.signed ? 2 ** (type.bits - 1) - 1 : 2 ** type.bits - 1;
  return low <= value && value <= high;
}

export function didYouMean(name: string, candidates: Iterable<string>): string | undefined {
  const candidate = closestName(name, candidates);
  return candidate ? `did you mean '${candidate}'?` : undefined;
}

function closestName(name: string, candidates: Iterable<string>): string | undefined {
  const unique = [...new Set([...candidates].filter(Boolean))].sort();
  const threshold = Math.max(2, Math.floor(name.length / 3));
  let best: { distance: number; candidate: string } | undefined;
  for (const candidate of unique) {
    const distance = levenshtein(name.toLowerCase(), candidate.toLowerCase());
    if (distance <= threshold && (!best || distance < best.distance)) {
      best = { distance, candidate };
    }
  }
  return best?.candidate;
}

function levenshtein(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + cost);
    }
    previous = current;
  }
  return previous[right.length]!;
}

/** `_has_side_effect`; a missing expression counts, so a parse error never adds a warning. */
function hasSideEffect(expr: ExprNode): boolean {
  switch (expr.kind) {
    case "CallExpr":
    case "MethodCallExpr":
    case "MultiDispatchExpr":
    case "InitExpr":
    case "MallocExpr":
    case "MissingExpr":
      return true;
    case "UnaryExpr":
      return expr.op === "post++" || expr.op === "post--" || hasSideEffect(expr.operand);
    case "BinaryExpr":
      return hasSideEffect(expr.left) || hasSideEffect(expr.right);
    case "FieldAccessExpr":
      return hasSideEffect(expr.obj);
    case "IndexExpr":
      return hasSideEffect(expr.obj) || hasSideEffect(expr.index);
    case "DerefExpr":
    case "AddressOfExpr":
    case "CastExpr":
      return hasSideEffect(expr.operand);
    default:
      return false;
  }
}

function callDisplay(expr: CallExprNode | MethodCallExprNode | InitExprNode | MallocExprNode): string {
  switch (expr.kind) {
    case "MethodCallExpr": {
      const receiver = expr.obj.inferredType?.kind === "ptr" ? expr.obj.inferredType.inner : expr.obj.inferredType;
      return `${receiver?.kind === "class" ? `${receiver.name}.` : ""}${expr.method}()`;
    }
    case "CallExpr":
      return expr.callee.kind === "IdentifierExpr" ? `${expr.callee.name}()` : "the call";
    case "InitExpr":
      return `Init<${expr.className}>()`;
    case "MallocExpr":
      return "Malloc()";
  }
}
