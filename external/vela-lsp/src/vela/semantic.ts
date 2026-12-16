import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  AliasDeclNode,
  AnalysisResult,
  ArgumentNode,
  AsmBlockNode,
  AssignmentStmtNode,
  B8,
  BinaryExprNode,
  CallExprNode,
  ClassDeclNode,
  ClassType,
  DeclNode,
  ExprNode,
  F16,
  FunctionDeclNode,
  GenericParamNode,
  I16,
  I8,
  IdentifierExprNode,
  ImportItemNode,
  InterfaceType,
  MethodCallExprNode,
  ModuleDeclNode,
  MultiDispatchExprNode,
  NULL_PTR,
  NamedTypeNode,
  ParamDeclNode,
  ParseResult,
  PrimitiveDeclNode,
  ReturnStmtNode,
  SELF,
  StmtNode,
  TypeDeclNode,
  TypeExprNode,
  TypeParamType,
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
  containsSelf,
  isFloat,
  isNumeric,
  isObject,
  isSubtype,
  spelled,
  substituteSelf,
  typeEquals,
  typeExprText,
  typeToString,
  typesCompatible,
  unspelled,
} from "./model.js";
import { asmLabels, asmLines, asmNonlocalReferences, asmShiftProblems, collectAsmBlocks, type AsmProblem } from "./inlineAsm.js";
import { Lexer } from "./lexer.js";
import { parseVela } from "./parser.js";

/**
 * The compiler's checker (src/semantic/type_checker.py) for one file of the editor: modules are
 * namespaces keyed by their full path, files load on first use, and groups of modules advance
 * through the checker's phases together. The compiler stops at its first error; here an error
 * ends only the declaration or statement it belongs to, and a name or type that failed resolves
 * to UNKNOWN, which ends the statements that use it without a second report.
 */

/** Declarations the compiler gives a meaning, by full path. */
const PRELUDE_PATH = ["stdlib", "core", "prelude"];
const PRELUDE_KEY = PRELUDE_PATH.join("::");
const STOREABLE_PATH = ["stdlib", "core", "storeable"];
const STOREABLE_KEY = "stdlib::core::storeable::Storeable";
/** Print records a String through its text. */
const STRING_KEY = "stdlib::types::string::String";

const PRIMITIVES = new Map<string, VelaType>(
  ([["U0", U0], ["U8", U8], ["I8", I8], ["U16", U16], ["I16", I16], ["F16", F16], ["B8", B8]] as const)
    .map(([name, type]) => [`${PRELUDE_KEY}::${name}`, type]),
);
const PTR_KEY = `${PRELUDE_KEY}::Ptr`;
const REF_KEY = `${PRELUDE_KEY}::Ref`;
export const INIT_KEY = `${PRELUDE_KEY}::Init`;
const CAST_KEY = `${PRELUDE_KEY}::Cast`;
const SIZEOF_KEY = `${PRELUDE_KEY}::SizeOf`;
const FREE_KEY = `${PRELUDE_KEY}::Free`;
const PRINT_KEY = `${PRELUDE_KEY}::Print`;
const INTRINSICS = [INIT_KEY, CAST_KEY, SIZEOF_KEY, FREE_KEY, PRINT_KEY];

/** Text of the "primitive type has no methods" hint only: it decides no rule. */
const BOX_CLASS_HINT: Record<string, string> = {
  I16: "stdlib::types::int::Int",
  U16: "stdlib::types::int::Int",
  I8: "stdlib::types::int::Int",
  U8: "stdlib::types::char::Char",
  F16: "stdlib::types::float::Float",
  B8: "stdlib::types::bool::Bool",
};

const MAX_INSTANTIATION_DEPTH = 32;

/** Tags each declaration position accepts (`ASM(...)` bindings are checked apart). */
const TAGS_BY_POSITION: Record<string, string[]> = {
  field: ["get", "set", "visible", "static"],
  global: ["visible"],
  function: ["visible"],
  "prelude function": ["intrinsic", "visible"],
  primitive: ["visible"],
  method: ["visible", "static"],
  class: ["visible"],
  type: ["visible"],
  alias: ["visible"],
  "nested module": ["visible"],
  OnAlloc: [],
  OnFree: [],
  "skeleton method": [],
  "top-level module": [],
};
const KNOWN_TAGS = ["get", "set", "visible", "static", "intrinsic", "in", "out"];

const RUNTIME_SYMBOLS = ["__syscall", "__vdispatch", "__malloc", "__free", "__heap_start", "__free_list_head", "__syscall_param", "__syscall_id"];

const IMPLICIT_RECEIVER_NAME = "self";
const UNSUPPORTED_RECEIVER_NAME = "this";
const SELF_TYPE_NAME = "Self";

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
type DiagnosticExtra = Pick<VelaDiagnostic, "privateSymbolId" | "related" | "castTarget">;

/** An error of the compiler's checker: it ends the declaration or statement being checked. */
class SemanticError extends Error {
  constructor(
    readonly code: string,
    override readonly message: string,
    readonly range: VelaRange,
    readonly hint?: string,
    readonly extra?: DiagnosticExtra,
    /** An error of a generic instance (`InstantiationError`): reported as it is, never wrapped. */
    readonly instantiation = false,
  ) {
    super(message);
  }
}

/** Ends a statement that uses a value whose error was reported already. */
class Silent extends Error {}

type SymKind = "var" | "param" | "func" | "class" | "type" | "alias" | "module" | "folder" | "ambiguous" | "primitive" | "typeparam" | "noself";

/** A name binding of the checker (src/semantic/scope.py `Symbol`). */
interface Sym {
  name: string;
  kind: SymKind;
  type: VelaType;
  decl?: DeclNode | ParamDeclNode | GenericParamNode;
  /** The module a `module` symbol names. */
  ns?: Namespace;
  /** The path of a `folder` symbol. */
  folder?: string[];
  /** The symbols an `ambiguous` placeholder stands for. */
  candidates?: Sym[];
  /** The module declaring a module element, or a member's class. */
  owner?: Namespace;
  visible: boolean;
  isGlobal?: boolean;
  isStatic?: boolean;
  /** The implicit receiver `self` of a method. */
  receiver?: boolean;
  /** For a field seen by name inside a class, or a static member: the key of its class. */
  classKey?: string;
  /** The editor symbol references to this binding point at. */
  editor?: VelaSymbol;
}

/** A name an import item binds in a module, and whether a lookup used it. */
interface ImportBinding {
  target: Sym;
  item: ImportItemNode;
  used: boolean;
}

/** The names a `*` import brings: a module's members or a folder's modules. */
interface GlobImport {
  names: Map<string, Sym>;
  item: ImportItemNode;
  module?: Namespace;
  used: boolean;
}

/**
 * A lexical scope. A module's scope holds its own names, then its explicit imports, over a lower
 * layer of `*` imports; the outermost scope is the prelude's visible names.
 */
class Scope {
  readonly symbols = new Map<string, Sym>();
  readonly imports = new Map<string, ImportBinding>();
  readonly globs: GlobImport[] = [];

  constructor(readonly parent: Scope | undefined, private readonly prelude?: () => Map<string, Sym>) {}

  lookupLocal(name: string): Sym | undefined {
    if (this.prelude) {
      const sym = this.prelude().get(name);
      return sym?.visible ? sym : undefined;
    }
    return this.symbols.get(name) ?? this.imports.get(name)?.target;
  }

  globLookup(name: string): Sym | undefined {
    const matches = this.globs.filter((glob) => glob.names.has(name));
    const found = [...new Set(matches.map((glob) => glob.names.get(name)!))];
    if (found.length > 1) {
      return { name, kind: "ambiguous", type: U0, candidates: found, visible: true };
    }
    for (const glob of matches) glob.used = true;
    return found[0];
  }

  lookup(name: string): Sym | undefined {
    if (this.prelude) {
      return this.lookupLocal(name);
    }
    const own = this.symbols.get(name);
    if (own) {
      return own;
    }
    const binding = this.imports.get(name);
    if (binding) {
      binding.used = true;
      return binding.target;
    }
    return this.globLookup(name) ?? this.parent?.lookup(name);
  }

  /** Names visible here, nearest last: enclosing scopes, `*` imports, imports, then own names. */
  visibleSymbols(): Map<string, Sym> {
    if (this.prelude) {
      return new Map([...this.prelude()].filter(([, sym]) => sym.visible));
    }
    const symbols = this.parent ? this.parent.visibleSymbols() : new Map<string, Sym>();
    for (const glob of this.globs) {
      for (const [name, sym] of glob.names) symbols.set(name, sym);
    }
    for (const [name, binding] of this.imports) symbols.set(name, binding.target);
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

/** Where a declaration's names resolve: its module, and for an instance the type arguments. */
interface Home {
  scope: Scope;
  ns: Namespace;
  instance?: Instance;
}

/** One instance of a generic class or function: the template with its type arguments. */
interface Instance {
  key: string;
  template: string;
  args: VelaType[];
  decl: ClassDeclNode | FunctionDeclNode;
  scope: Scope;
  ns: Namespace;
  display: string;
  /** An argument contains type parameters: the instance is only checked, never built. */
  abstract: boolean;
  /** The template seen with its own parameters: the generic body's single check, on the template itself. */
  identity: boolean;
  /** Instances whose checking created this one, outermost first. */
  chain: string[];
  /** Where the outermost instance is named. */
  site?: VelaRange;
  checked: boolean;
}

interface FieldInfo {
  name: string;
  type: VelaType;
  /** Key of the declaring class. */
  owner: string;
  decl: VarDeclNode;
}

interface VtableEntry {
  method: string;
  slot: number;
}

type Signature = { returnType: VelaType; params: VelaType[] };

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
  private preludeNs: Namespace | undefined;
  private entryGroup!: Group;

  /** Full path of each declaration (an instance's copy has its instance key). */
  private readonly keys = new Map<object, string>();
  /** Key of the class or `type` declaring each method, skeleton or lifecycle hook. */
  private readonly methodOwners = new Map<FunctionDeclNode, string>();
  /** Key of the parent the header phase found for a class or `type`. */
  private readonly parentKeys = new Map<ClassDeclNode | TypeDeclNode, string>();
  private readonly homes = new Map<object, Home>();
  private readonly classTypes = new Map<string, ClassType>();
  private readonly classDecls = new Map<string, ClassDeclNode>();
  private readonly typeDecls = new Map<string, TypeDeclNode>();
  private readonly typeTypes = new Map<string, InterfaceType>();
  private readonly vtables = new Map<string, VtableEntry[]>();
  private readonly pendingAliases = new Map<AliasDeclNode, { ns: Namespace; sym: Sym }>();
  private readonly activeAliases: { decl: AliasDeclNode; ns: Namespace }[] = [];
  private readonly resolvedTypes = new Map<TypeExprNode, VelaType>();
  /** Generic declarations by key; `Ref` too, whose bound `bound` resolves. */
  private readonly templates = new Map<string, { decl: ClassDeclNode | FunctionDeclNode | PrimitiveDeclNode; ns: Namespace }>();
  private readonly instances = new Map<string, Instance>();
  private readonly pendingInstances: Instance[] = [];
  private readonly headersDone = new Set<string>();
  private readonly headersActive: string[] = [];
  private readonly layoutActive: string[] = [];
  private readonly fields = new Map<string, FieldInfo[]>();
  private readonly signatures = new Map<FunctionDeclNode, Signature>();
  private readonly varTypes = new Map<VarDeclNode, VelaType>();
  private readonly staticMembers = new Map<string, Map<string, Sym>>();
  private readonly destructible = new Map<string, boolean>();
  private readonly bounds = new Map<string, ClassType | InterfaceType | undefined>();
  /** The declaration an instance's copy was made from, for its editor symbol. */
  private readonly origins = new Map<object, object>();
  /** What checking found on expressions (the compiler's annotations on the AST). */
  private readonly refKinds = new Map<IdentifierExprNode, "global" | "field" | "self" | "param" | "local">();
  private readonly paramIndexes = new Map<ArgumentNode, number>();
  private readonly intrinsicCalls = new Map<CallExprNode, string>();
  private readonly typeValues = new Map<CallExprNode, VelaType[]>();
  private readonly methodCallOwners = new Map<MethodCallExprNode, string>();
  private readonly editorSymbols = new Map<object, VelaSymbol>();
  private readonly asmOperands: { name: string; range: VelaRange; error?: SemanticError; callables: string[] }[] = [];
  private asmLabelCounts: Map<string, number> | undefined;

  private scope: Scope;
  private currentNs: Namespace | undefined;
  private currentFunction: FunctionDeclNode | undefined;
  private currentFunctionSymbol: VelaSymbol | undefined;
  private currentClass: string | undefined;
  private currentInstance: Instance | undefined;
  private currentStatic = false;
  /** Locals holding the address of local memory: symbol -> the local it points into. */
  private localAddresses = new Map<Sym, string>();
  /** Off while a concrete instance or a generated accessor is checked: its nodes are not the editor's. */
  private recording = true;
  /** On while a statement holding a parse error is checked: its problems are cascades of that error. */
  private muted = false;
  /** The errors of the concrete instance being checked: its first one is reported wrapped. */
  private instanceErrors: SemanticError[] | undefined;

  constructor(
    private readonly parse: ParseResult,
    private readonly env: SemanticEnvironment,
  ) {
    this.prelude = new Scope(undefined, () => this.preludeNs?.members ?? new Map<string, Sym>());
    this.scope = this.prelude;
    this.diagnostics.push(...parse.diagnostics);
  }

  analyze(): AnalysisResult {
    const modules: ModuleDeclNode[] = [];
    for (const module of this.parse.program.modules) {
      this.attempt(() => this.rejectUnsupportedReceiverName(module.name, "module", module.nameRange));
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
      // import cycle that leads back to it reaches this module, not a second copy.
      const importable = editorKey !== module.name && this.parse.program.modules.length === 1;
      const ns = this.declareNamespace(module, importable ? editorKey : module.name, undefined, this.entryGroup, editorKey);
      this.entryModules.set(module.name, ns);
      if (importable) {
        this.fileModules.set(editorKey, ns);
      }
    }
    this.entryGroup.phase = DECLARED;
    if (this.loadPrelude()) {
      this.advance(CHECKED);
      this.drainInstances();
      this.checkAsmOperands();
      this.warnUnusedImports();
    }
    if (this.env.requireMainDiagnostic !== "off") {
      this.checkMainPresent();
    }
    return {
      uri: this.parse.uri,
      // The phases run in the compiler's order; the editor lists problems in source order.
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
    // Locals, parameters (`self` included), fields and type parameters of this file: completion scopes them by offset.
    for (const symbol of this.symbols) {
      if (["local", "param", "field", "typeParam"].includes(symbol.kind) && symbol.uri === this.parse.uri) {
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
   * `_load_prelude`: load `stdlib::core::prelude`, whose visible names every module sees, and
   * check it is complete. False when it cannot load: nothing else can be checked then.
   */
  private loadPrelude(): boolean {
    const trigger = this.parse.program.modules[0]?.nameRange ?? this.parse.program.range;
    const ns = this.loadFileModule(PRELUDE_PATH, trigger, { code: "vela.sem.prelude", message: "the prelude stdlib/core/prelude.vl cannot be loaded" });
    if (!ns) {
      return false;
    }
    this.preludeNs = ns;
    const declared = new Set(ns.decl.body.filter((node) => node.kind === "PrimitiveDecl" || node.kind === "FunctionDecl").map((node) => this.keys.get(node)));
    const expected = [...[...PRIMITIVES.keys(), PTR_KEY, REF_KEY].map((key) => [key, "primitive"] as const), ...INTRINSICS.map((key) => [key, "intrinsic"] as const)];
    for (const [key, kind] of expected) {
      if (!declared.has(key)) {
        this.error("vela.sem.prelude", `stdlib::core::prelude must declare the ${kind} '${key.slice(key.lastIndexOf("::") + 2)}'`, ns.decl.nameRange,
          "restore the declaration in stdlib/core/prelude.vl");
      }
    }
    return true;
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
    for (const node of this.checkDuplicateTopLevelDeclarations(decl)) {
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
      this.attempt(() => this.rejectUnsupportedReceiverName(node.name, `top-level ${kind}`, node.nameRange));
      if (node.name === SELF_TYPE_NAME) {
        this.error("vela.sem.reservedName", "'Self' is a reserved type name", node.nameRange,
          "Self stands for the class of the receiver in a method's return type; rename the declaration");
        continue;
      }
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
    const shown = position === "prelude function" ? "function" : position;
    const where = position === "OnAlloc" || position === "OnFree" ? `${position} of class '${name}'` : `${shown} '${name}'`;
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
    if (position === "field" && seen.has("static")) {
      for (const tag of ["get", "set"].filter((candidate) => seen.has(candidate))) {
        this.error("vela.sem.tagNotAllowed", `tag '${tag}' is not allowed on static field '${name}'`, location,
          "a static field is reached by name, as in Counter::created");
      }
    }
  }

  private declareMember(ns: Namespace, node: DeclNode): Sym {
    const path = `${ns.key}::${node.name}`;
    const uri = ns.group.uri;
    const defaultLibrary = this.env.isDefaultLibraryUri(uri);
    const filePath = `${ns.filePath}::${node.name}`;
    const editorKey = `${ns.editorKey}::${node.name}`;
    const base = { uri, range: node.range, selectionRange: node.nameRange, key: editorKey, moduleName: ns.editorKey, defaultLibrary, decl: node };
    const home: Home = { scope: ns.scope, ns };
    switch (node.kind) {
      case "ModuleDecl":
        return this.declareNamespace(node, path, ns, ns.group, editorKey).symbol;
      case "PrimitiveDecl": {
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "primitive"), name: node.name, kind: "primitive", type: PRIMITIVES.get(path) ?? UNKNOWN });
        this.declareGenericParams(node.genericParams, uri, filePath, ns.editorKey);
        const sym: Sym = { name: node.name, kind: "primitive", type: PRIMITIVES.get(path) ?? U0, decl: node, visible: false, editor };
        if (ns.key !== PRELUDE_KEY) {
          this.error("vela.sem.primitiveOutsidePrelude", "primitive declarations are reserved to stdlib::core::prelude", node.nameRange,
            "declare a class instead");
          return sym;
        }
        this.checkTags(node, "primitive", node.name, node.nameRange);
        if (!PRIMITIVES.has(path) && path !== PTR_KEY && path !== REF_KEY) {
          this.error("vela.sem.unknownPrimitive", `unknown primitive '${node.name}'`, node.nameRange,
            "the compiler provides U0, U8, I8, U16, I16, F16, B8, Ptr and Ref");
          return sym;
        }
        this.keys.set(node, path);
        if (path === REF_KEY) {
          this.templates.set(path, { decl: node, ns });
        }
        return sym;
      }
      case "ClassDecl": {
        this.checkClassTags(node);
        this.keys.set(node, path);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "class"), name: node.name, kind: "class", type: UNKNOWN });
        this.declareGenericParams(node.genericParams, uri, filePath, ns.editorKey);
        for (const field of node.fields) {
          this.addSymbol({
            id: memberId(uri, filePath, field.name, "field"), name: field.name, kind: "field", type: UNKNOWN, uri,
            range: field.range, selectionRange: field.nameRange, key: `${editorKey}.${field.name}`, moduleName: ns.editorKey,
            className: node.name, ownerId: editor.id, visible: fieldIsPublic(field), defaultLibrary, decl: field,
          });
        }
        if (node.genericParams.length > 0) {
          this.templates.set(path, { decl: node, ns });
          this.addMethodSymbols(node, ns, filePath);
          return { name: node.name, kind: "class", type: U0, decl: node, visible: false, editor };
        }
        this.processTags(node);
        const type = this.registerClass(node, path, node.name, home);
        this.addMethodSymbols(node, ns, filePath);
        editor.type = type;
        return { name: node.name, kind: "class", type, decl: node, visible: false, editor };
      }
      case "TypeDecl": {
        this.checkTags(node, "type", node.name, node.nameRange);
        for (const method of node.methods) this.checkTags(method, "skeleton method", method.name, method.nameRange);
        this.keys.set(node, path);
        for (const method of node.methods) {
          this.keys.set(method, `${path}.${method.name}`);
          this.methodOwners.set(method, path);
          this.homes.set(method, home);
        }
        this.homes.set(node, home);
        this.typeDecls.set(path, node);
        const type: InterfaceType = { kind: "interface", key: path, name: node.name, methods: node.methods.map((method) => method.name) };
        this.typeTypes.set(path, type);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "type"), name: node.name, kind: "type", type });
        this.addMethodSymbols(node, ns, filePath);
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
        this.checkTags(node, ns.key === PRELUDE_KEY ? "prelude function" : "function", node.name, node.nameRange);
        this.checkFunctionForm(node, node.tags.includes("intrinsic"), path);
        const entryMain = node.name === "main" && !ns.parent && ns.group === this.entryGroup;
        this.keys.set(node, entryMain ? "main" : path);
        this.homes.set(node, home);
        if (node.genericParams.length > 0) {
          this.templates.set(path, { decl: node, ns });
        }
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "function"), name: node.name, kind: "function", type: UNKNOWN });
        this.declareGenericParams(node.genericParams, uri, filePath, ns.editorKey);
        return { name: node.name, kind: "func", type: U0, decl: node, visible: false, editor };
      }
      case "VarDecl": {
        this.checkTags(node, "global", node.name, node.nameRange);
        this.keys.set(node, path);
        this.homes.set(node, home);
        const editor = this.addSymbol({ ...base, id: elementId(uri, filePath, "global"), name: node.name, kind: "global", type: UNKNOWN });
        return { name: node.name, kind: "var", type: U0, decl: node, visible: false, isGlobal: true, editor };
      }
    }
  }

  /** The editor symbols of a generic declaration's type parameters. */
  private declareGenericParams(params: GenericParamNode[], uri: string, ownerFilePath: string, moduleName: string): void {
    for (const param of params) {
      this.addSymbol({
        id: memberId(uri, ownerFilePath, param.name, "typeParam"), name: param.name, kind: "typeParam", type: UNKNOWN, uri,
        range: param.range, selectionRange: param.nameRange, moduleName, defaultLibrary: this.env.isDefaultLibraryUri(uri), decl: param,
      });
    }
  }

  /** `_check_function_form`: only an `[[intrinsic]]` prelude function has no body, and only it takes `...`. */
  private checkFunctionForm(fn: FunctionDeclNode, intrinsic: boolean, path: string): void {
    // The compiler reports the declaration where it starts: at its return type.
    const at = fn.returnType?.range ?? fn.nameRange;
    if (intrinsic) {
      if (!INTRINSICS.includes(path)) {
        this.error("vela.sem.unknownIntrinsic", `unknown intrinsic '${fn.name}'`, at, "the compiler provides Init, Cast, SizeOf, Free and Print");
      } else if (fn.hasBody) {
        this.error("vela.sem.intrinsicBody", `intrinsic function '${fn.name}' must not have a body`, at, "end the declaration with ';'");
      }
      return;
    }
    if (!fn.hasBody) {
      this.error("vela.sem.missingBody", `function '${fn.name}' has no body`, at, "add a body in braces");
    } else if (fn.variadic) {
      this.error("vela.sem.variadic", "'...' is only allowed in an [[intrinsic]] declaration", at, "declare each parameter");
    }
  }

  private checkClassTags(node: ClassDeclNode): void {
    this.checkTags(node, "class", node.name, node.nameRange);
    for (const field of node.fields) this.checkTags(field, "field", field.name, field.nameRange);
    for (const method of node.methods.filter((candidate) => !candidate.generated)) {
      this.checkTags(method, "method", method.name, method.nameRange);
      this.checkFunctionForm(method, false, "");
    }
    if (node.onAlloc) this.checkTags(node.onAlloc, "OnAlloc", node.name, node.onAlloc.nameRange);
    if (node.onFree) this.checkTags(node.onFree, "OnFree", node.name, node.onFree.nameRange);
  }

  /** `_register_class`: give the class `node` (a plain class or an instance's) its key, type, home and statics. */
  private registerClass(node: ClassDeclNode, key: string, display: string, home: Home): ClassType {
    this.keys.set(node, key);
    this.homes.set(node, home);
    this.keyClassFunctions(node, key, home);
    this.classDecls.set(key, node);
    // The class's only type object; header and layout complete it later.
    const type: ClassType = { kind: "class", key, name: display, fields: [], methods: [], size: 0, vtable: {}, destructible: false, laidOut: false, args: [] };
    this.classTypes.set(key, type);
    const statics = new Map<string, Sym>();
    for (const field of node.fields.filter((candidate) => candidate.tags.includes("static"))) {
      this.keys.set(field, `${key}::${field.name}`);
      this.homes.set(field, home);
      statics.set(field.name, {
        name: field.name, kind: "var", type: U0, isGlobal: true, isStatic: true, decl: field, classKey: key, owner: home.ns,
        visible: fieldIsPublic(field), editor: this.editorOf(field),
      });
    }
    for (const method of node.methods.filter((candidate) => candidate.tags.includes("static"))) {
      statics.set(method.name, {
        name: method.name, kind: "func", type: U0, isStatic: true, decl: method, classKey: key, owner: home.ns,
        visible: method.tags.includes("visible"), editor: this.editorOf(method),
      });
    }
    this.staticMembers.set(key, statics);
    return type;
  }

  private keyClassFunctions(cls: ClassDeclNode, key: string, home: Home): void {
    for (const method of cls.methods) {
      this.keys.set(method, `${key}${method.tags.includes("static") ? "::" : "."}${method.name}`);
      this.methodOwners.set(method, key);
      this.homes.set(method, home);
    }
    for (const [hook, label] of [[cls.onAlloc, "OnAlloc"], [cls.onFree, "OnFree"]] as const) {
      if (hook) {
        this.keys.set(hook, `${key}.${label}`);
        this.methodOwners.set(hook, key);
        this.homes.set(hook, home);
      }
    }
  }

  /** The editor symbols of a class's or `type`'s methods and hooks, accessors included. */
  private addMethodSymbols(owner: ClassDeclNode | TypeDeclNode, ns: Namespace, ownerFilePath: string): void {
    const uri = ns.group.uri;
    const hooks = owner.kind === "ClassDecl" ? [owner.onAlloc, owner.onFree].filter((hook): hook is FunctionDeclNode => hook !== undefined) : [];
    for (const method of [...owner.methods, ...hooks]) {
      this.addSymbol({
        id: memberId(uri, ownerFilePath, method.name, "method"), name: method.name, kind: "method", type: UNKNOWN, uri,
        range: method.range, selectionRange: method.nameRange, key: `${ns.editorKey}::${owner.name}.${method.name}`, moduleName: ns.editorKey,
        className: owner.name, ownerId: this.editorSymbols.get(owner)?.id, defaultLibrary: this.env.isDefaultLibraryUri(uri),
        generated: method.generated, decl: method,
      });
    }
  }

  /**
   * `_load_file_module`: the namespace of the module file `segments`, loading it once. A file
   * that cannot load reports the resolver's error, or `wrap` with that error as its hint.
   */
  private loadFileModule(segments: string[], trigger: VelaRange, wrap?: { code: string; message: string }): Namespace | undefined {
    const spelledPath = segments.join("::");
    const existing = this.fileModules.get(spelledPath);
    if (existing || this.failedFiles.has(spelledPath)) {
      return existing;
    }
    const loaded = this.env.loadFile(segments, trigger.uri === this.parse.uri);
    const rootTrigger = this.rootTrigger(trigger);
    const fail = (code: string, reason: string, hint: string): undefined => {
      this.failedFiles.add(spelledPath);
      if (wrap) this.error(wrap.code, wrap.message, rootTrigger, reason);
      else this.error(code, reason, rootTrigger, hint);
      return undefined;
    };
    if (!loaded) {
      return fail("vela.import.unresolved", `cannot resolve import ${spelledPath}: file not found under: ${this.env.searchedRoots(segments).join(", ")}`,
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
    const ns = this.declareNamespace(parse.program.modules[0]!, spelledPath, undefined, group, spelledPath);
    group.phase = DECLARED;
    this.fileModules.set(spelledPath, ns);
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
    const spelledPath = segments.join("::");
    let sym = this.folders.get(spelledPath);
    if (!sym) {
      const start = { line: 1, column: 1, offset: 0 };
      const range = { uri, start, end: start };
      const editor = this.addSymbol({
        id: `folder:${spelledPath}`, name: segments.at(-1)!, kind: "folder", type: UNKNOWN, uri, range, selectionRange: range,
        key: spelledPath, moduleName: spelledPath, defaultLibrary: segments[0] === "stdlib",
      });
      sym = { name: segments.at(-1)!, kind: "folder", type: U0, folder: segments, visible: true, editor };
      this.folders.set(spelledPath, sym);
    }
    return sym;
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
    const saved = this.saveContext();
    this.running.push(...batch);
    this.phaseStack.push(phase);
    try {
      for (const group of batch) {
        for (const ns of [...group.namespaces]) {
          this.enterNamespace(ns);
          if (phase === IMPORTED) this.importPhase(ns);
          else if (phase === HEADERS) this.headerPhase(ns);
          else if (phase === LAYOUT) this.layoutPhase(ns);
          else if (phase === SIGNATURES) this.signaturePhase(ns);
          else if (phase === CHECKED) this.bodyPhase(ns);
        }
      }
      for (const group of batch) {
        group.phase = phase;
      }
      if (phase === CHECKED) {
        this.drainInstances();
      }
    } finally {
      this.phaseStack.pop();
      this.running.splice(this.running.length - batch.length, batch.length);
      saved();
    }
  }

  private saveContext(): () => void {
    const saved = {
      scope: this.scope, ns: this.currentNs, fn: this.currentFunction, fnSymbol: this.currentFunctionSymbol, cls: this.currentClass,
      instance: this.currentInstance, isStatic: this.currentStatic, addresses: this.localAddresses,
    };
    return () => {
      this.scope = saved.scope;
      this.currentNs = saved.ns;
      this.currentFunction = saved.fn;
      this.currentFunctionSymbol = saved.fnSymbol;
      this.currentClass = saved.cls;
      this.currentInstance = saved.instance;
      this.currentStatic = saved.isStatic;
      this.localAddresses = saved.addresses;
    };
  }

  private enterNamespace(ns: Namespace): void {
    this.scope = ns.scope;
    this.currentNs = ns;
    this.currentFunction = undefined;
    this.currentFunctionSymbol = undefined;
    this.currentClass = undefined;
    this.currentInstance = undefined;
    this.currentStatic = false;
  }

  /** `_at_home`: run `work` resolving names as the declaration `node` does: in its module, with its type arguments. */
  private atHome<T>(node: object, work: (home: Home) => T): T {
    const home = this.homes.get(node)!;
    const restore = this.saveContext();
    this.scope = home.scope;
    this.currentNs = home.ns;
    this.currentInstance = home.instance;
    this.currentFunction = undefined;
    this.currentFunctionSymbol = undefined;
    this.currentClass = undefined;
    this.currentStatic = false;
    try {
      return work(home);
    } finally {
      restore();
    }
  }

  // -------------------------------------------------------------- name lookup

  /** `_lookup_name` for a bare name: found lexically; an ambiguous `*` name is an error. */
  private lookupName(name: string, range: VelaRange): Sym | undefined {
    const sym = this.scope.lookup(name);
    if (sym?.kind === "ambiguous") {
      const paths = sym.candidates!.map((candidate) => this.symbolPath(candidate)).sort().join(", ");
      throw semanticError("vela.sem.ambiguousName", `'${name}' is ambiguous: more than one '*' import brings it (${paths})`, range,
        "import the one you mean explicitly, or write its path");
    }
    return sym;
  }

  /**
   * A name as written, `x` or `a::b::C`, with a reference per segment: undefined when a bare name
   * is not found. `segmentArgs` are the type arguments written after a segment.
   */
  private lookupWritten(path: { segments: string[]; segmentRanges: VelaRange[] }, location: VelaRange, write = false,
    segmentArgs?: Map<number, TypeExprNode[]>): Sym | undefined {
    if (path.segments.some((segment) => segment === "")) {
      throw new Silent();
    }
    if (path.segments.length > 1) {
      return this.resolvePath(path.segments, path.segmentRanges, location, segmentArgs);
    }
    const range = path.segmentRanges[0] ?? location;
    const sym = this.lookupName(path.segments[0]!, range);
    if (sym) {
      this.reference(sym, path.segments[0]!, range, write);
    }
    return sym;
  }

  /** `_resolve_path`: the symbol a path names; type arguments after a segment instantiate a generic class. */
  private resolvePath(segments: string[], ranges: VelaRange[], location: VelaRange, segmentArgs?: Map<number, TypeExprNode[]>): Sym {
    const rangeOf = (index: number): VelaRange => sameLine(ranges[index] ?? location, location);
    let sym = this.firstSegment(segments[0]!, rangeOf(0), location);
    sym = this.applySegmentArgs(sym, segments[0]!, segmentArgs?.get(0), location);
    this.reference(sym, segments[0]!, ranges[0] ?? location);
    for (let index = 1; index < segments.length; index++) {
      const first = ranges[0];
      const last = ranges[index - 1];
      const prefixRange = first && last ? { uri: first.uri, start: first.start, end: last.end } : undefined;
      sym = this.pathMember(sym, segments[index]!, segments.slice(0, index).join("::"), rangeOf(index), prefixRange);
      sym = this.applySegmentArgs(sym, segments.slice(0, index + 1).join("::"), segmentArgs?.get(index), location);
      this.reference(sym, segments[index]!, ranges[index] ?? location);
    }
    return sym;
  }

  private firstSegment(name: string, range: VelaRange, location: VelaRange): Sym {
    const sym = this.lookupName(name, range);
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
      return this.loadFileModule([name], range)?.symbol ?? silent();
    }
    if (found?.kind === "folder") {
      return this.folderSymbol([name], found.uri);
    }
    throw semanticError("vela.sem.undefinedPath", `undefined module or folder '${name}'`, sameLine(range, location),
      "start a path at an imported or enclosing module, a module of this file, or a folder of the project or stdlib roots");
  }

  /** `_apply_segment_args`: `Array<I16>` in a path is the instance's class symbol. */
  private applySegmentArgs(sym: Sym, spelledPath: string, args: TypeExprNode[] | undefined, location: VelaRange): Sym {
    if (!args) {
      return sym;
    }
    const decl = sym.decl;
    if (sym.kind !== "class" || decl?.kind !== "ClassDecl" || decl.genericParams.length === 0) {
      throw semanticError("vela.sem.typeArgumentCount", `${spelledPath} expects 0 type arguments, got ${args.length}`, location,
        "only generic classes and functions take type arguments");
    }
    const type = this.classInstance(this.keys.get(decl)!, args, location);
    return { name: sym.name, kind: "class", type, decl: this.classDecls.get(type.key), owner: sym.owner, visible: sym.visible, editor: sym.editor };
  }

  /** `prefixRange` spans the path already resolved, which a missing folder member relates to. */
  private pathMember(sym: Sym, segment: string, prefix: string, range: VelaRange, prefixRange?: VelaRange): Sym {
    if (sym.kind === "module") {
      const ns = sym.ns!;
      const member = ns.members.get(segment);
      if (!member) {
        throw semanticError("vela.sem.unknownPathElement", `module '${prefix}' has no element '${segment}'`, range, didYouMean(segment, ns.members.keys()));
      }
      if (!this.accessible(member)) {
        throw this.privateError(`'${prefix}::${segment}'`, ns, range, member);
      }
      return member;
    }
    if (sym.kind === "folder") {
      const segments = [...sym.folder!, segment];
      const found = this.env.findPath(segments, range.uri === this.parse.uri);
      if (found?.kind === "file") {
        return this.loadFileModule(segments, range)?.symbol ?? silent();
      }
      if (found?.kind === "folder") {
        return this.folderSymbol(segments, found.uri);
      }
      throw semanticError("vela.sem.unknownPathElement", `folder '${prefix}' has no module or folder '${segment}'`, range, undefined,
        prefixRange && { related: [{ message: "import package path", range: prefixRange }] });
    }
    if (sym.kind === "class") {
      return this.staticPathMember(this.classOfSymbol(sym, prefix, range), segment, range);
    }
    throw semanticError("vela.sem.notANamespace",
      `'${prefix}' is a ${symbolKindName(sym)}, not a module; '::' reaches only into modules, folders and the static members of classes`,
      range, "use '.' on an object for its fields and methods");
  }

  private classOfSymbol(sym: Sym, spelledPath: string, range: VelaRange): ClassType {
    const decl = sym.decl;
    if (decl?.kind === "ClassDecl" && decl.genericParams.length > 0 && this.templates.has(this.keys.get(decl) ?? "")) {
      const count = decl.genericParams.length;
      throw semanticError("vela.sem.typeArgumentCount", `${spelledPath} expects ${count} type argument${count !== 1 ? "s" : ""}, got 0`, range,
        `write the type arguments, as in ${spelledPath}<...>`);
    }
    return sym.type.kind === "class" ? sym.type : silent();
  }

  /** `Counter::created`: a static member of the class or of an ancestor. */
  private staticPathMember(type: ClassType, name: string, range: VelaRange): Sym {
    const member = this.staticMember(type, name);
    if (member) {
      if (!this.accessible(member)) {
        const kind = member.kind === "func" ? "method" : "field";
        throw this.privateError(`static ${kind} '${name}' of class ${this.classDisplay(member.classKey!)}`, member.owner!, range, member);
      }
      return member;
    }
    const receiver = type.name.slice(0, 1).toLowerCase() || "x";
    if (this.findField(type, name)) {
      throw semanticError("vela.sem.instanceMemberPath", `'${name}' is an instance field of ${type.name}; use an object, as in ${receiver}.${name}`, range,
        "'::' after a class reaches its static members");
    }
    if (this.findMethod(type, name)) {
      throw semanticError("vela.sem.instanceMemberPath", `'${name}' is an instance method of ${type.name}; use an object, as in ${receiver}.${name}()`, range,
        "'::' after a class reaches its static members");
    }
    throw this.undefinedName("static member", name, range, this.staticMemberNames(type), `class ${type.name}`);
  }

  private rootNamespace(): Namespace | undefined {
    let root = this.currentNs;
    while (root?.parent) {
      root = root.parent;
    }
    return root;
  }

  /** `_symbol_path`: the full path of a declaration, as messages name it. */
  private symbolPath(sym: Sym): string {
    if (sym.kind === "module") {
      return sym.ns!.key;
    }
    return (sym.decl && this.keys.get(sym.decl)) ?? sym.name;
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

  /** The module declaring the class, `type` or function with key `key`. */
  private namespaceOf(key: string): Namespace {
    const decl = this.classDecls.get(key) ?? this.typeDecls.get(key);
    if (decl) {
      return this.homes.get(decl)!.ns;
    }
    return this.namespacesByKey.get(key.slice(0, key.lastIndexOf("::")))!;
  }

  private privateError(subject: string, ns: Namespace, range: VelaRange, sym?: Sym | VelaSymbol): SemanticError {
    const editor = sym && "id" in sym ? sym : sym?.editor;
    return semanticError("vela.sem.privateAccess", `${subject} is private to module '${ns.key}'`, range, `mark it [[visible]] in module ${ns.key}`,
      editor ? { privateSymbolId: editor.id } : undefined);
  }

  /** `[[visible]]`, a skeleton of a visible `type`, or the implementation of a public inherited method. */
  private methodIsPublic(method: FunctionDeclNode): boolean {
    const ownerKey = this.methodOwners.get(method)!;
    const type = this.typeDecls.get(ownerKey);
    if (type) {
      return type.tags.includes("visible");
    }
    if (method.tags.includes("visible")) {
      return true;
    }
    if (method.tags.includes("static")) {
      return false;
    }
    for (const ancestor of this.ancestors(this.classTypes.get(ownerKey)!).slice(1)) {
      const inherited = this.ownMethod(ancestor, method.name);
      if (inherited) {
        return this.methodIsPublic(inherited);
      }
    }
    return false;
  }

  private checkMethodAccess(method: FunctionDeclNode, range: VelaRange): void {
    const ownerKey = this.methodOwners.get(method)!;
    const ns = this.namespaceOf(ownerKey);
    if (!this.methodIsPublic(method) && !this.seesPrivatesOf(ns)) {
      const kind = this.classTypes.has(ownerKey) ? "class" : "type";
      throw this.privateError(`method '${method.name}' of ${kind} ${this.classDisplay(ownerKey)}`, ns, range, this.editorOf(method));
    }
  }

  private classDisplay(key: string): string {
    return (this.classTypes.get(key) ?? this.typeTypes.get(key))?.name ?? key;
  }

  // ------------------------------------------------------------------ imports

  private importPhase(ns: Namespace): void {
    for (const imp of ns.decl.imports) {
      for (const item of imp.items) {
        this.attempt(() => {
          const location = importItemLocation(item);
          item.path.forEach((segment, index) => {
            this.rejectUnsupportedReceiverName(segment, index === item.path.length - 1 ? "import module" : "import package", location);
          });
          const target = this.resolvePath(item.path, item.pathRanges, location);
          if (item.glob) {
            this.bindGlob(ns, target, item, location);
          } else {
            this.bindImport(ns, item.path.at(-1)!, target, item, location);
          }
        });
      }
    }
  }

  private warnDuplicateImport(spelledName: string, first: ImportItemNode, location: VelaRange): void {
    this.warning("vela.import.duplicate", `duplicate import of '${spelledName}' (already imported at line ${importItemLocation(first).start.line})`,
      location, "remove the repeated import");
  }

  private bindGlob(ns: Namespace, target: Sym, item: ImportItemNode, location: VelaRange): void {
    const spelledPath = item.path.join("::");
    const previous = ns.scope.globs.find((glob) => glob.item.path.join("::") === spelledPath);
    if (previous) {
      this.warnDuplicateImport(`${spelledPath}::*`, previous.item, location);
      return;
    }
    if (target.kind === "module") {
      const module = target.ns!;
      ns.scope.globs.push({ names: new Map([...module.members].filter(([, sym]) => this.accessible(sym))), item, module, used: false });
    } else if (target.kind === "folder") {
      const names = new Map<string, Sym>();
      for (const name of this.env.folderModules(target.folder!, location.uri === this.parse.uri)) {
        names.set(name, this.pathMember(target, name, spelledPath, location));
      }
      ns.scope.globs.push({ names, item, used: false });
    } else {
      throw semanticError("vela.import.globTarget", `cannot import '${spelledPath}::*': '${spelledPath}' is a ${symbolKindName(target)}`, location,
        "'*' imports the elements of a module or the modules of a folder");
    }
  }

  private bindImport(ns: Namespace, name: string, target: Sym, item: ImportItemNode, location: VelaRange): void {
    if (this.preludeNs && target.owner === this.preludeNs && ns !== this.preludeNs) {
      this.warning("vela.import.redundant", `redundant import of '${name}': it is in the prelude`, location,
        "remove the import; prelude names are visible in every module");
      return;
    }
    const existing = ns.scope.imports.get(name);
    if (existing) {
      if (existing.target === target) {
        this.warnDuplicateImport(name, existing.item, location);
        return;
      }
      const first = existing.item.path.slice(0, -1).join("::");
      const second = item.path.slice(0, -1).join("::");
      throw semanticError("vela.import.conflict", `'${name}' is imported from two different modules: ${first} and ${second}`, location,
        "import one of them, and refer to the other one by its path");
    }
    const own = ns.members.get(name);
    if (own) {
      throw semanticError("vela.import.conflict",
        `import of '${name}' conflicts with the ${symbolKindName(own)} '${name}' declared in module '${ns.decl.name}'`, location,
        "rename the declaration, or refer to the imported element by its path");
    }
    ns.scope.imports.set(name, { target, item, used: false });
  }

  /** `_warn_unused_imports`: imports no lookup used, in the modules whose bodies were checked. */
  private warnUnusedImports(): void {
    for (const ns of this.namespaces.filter((candidate) => candidate.group === this.entryGroup)) {
      const bindings = new Map([...ns.scope.imports.values()].map((binding) => [binding.item, binding]));
      const globs = new Map(ns.scope.globs.map((glob) => [glob.item, glob]));
      for (const item of ns.decl.imports.flatMap((imp) => imp.items)) {
        const location = importItemLocation(item);
        if (bindings.get(item)?.used === false) {
          this.warning("vela.import.unused", `unused import '${item.path.at(-1)}'`, location, "remove the import");
        }
        if (globs.get(item)?.used === false) {
          this.warning("vela.import.unused", `unused import '${item.path.join("::")}::*'`, location,
            "no name used in this module comes from this import; remove it");
        }
      }
    }
  }

  // ------------------------------------------------------------------ headers

  private headerPhase(ns: Namespace): void {
    for (const node of ns.decl.body) {
      const key = this.keys.get(node);
      if (key === undefined) {
        continue;
      }
      this.attempt(() => {
        if (node.kind === "ClassDecl") {
          if (node.genericParams.length > 0) {
            this.instantiate(key, this.identityArgs(key), node.nameRange);
          } else {
            this.classHeader(key);
          }
        } else if (node.kind === "TypeDecl") {
          this.typeHeader(key);
        } else if (node.kind === "FunctionDecl" && node.genericParams.length > 0) {
          this.instantiate(key, this.identityArgs(key), node.nameRange);
        }
      });
    }
  }

  /** `_class_header`: resolve the parent of class `key` and check its members' names, once. */
  private classHeader(key: string): void {
    if (this.headersDone.has(key)) {
      return;
    }
    if (this.headersActive.includes(key)) {
      throw this.inheritanceCycle(this.headersActive.slice(this.headersActive.indexOf(key)));
    }
    const decl = this.classDecls.get(key)!;
    this.require(this.homes.get(decl)!.ns.group, IMPORTED);
    this.headersActive.push(key);
    try {
      this.attempt(() => this.atHome(decl, () => this.resolveClassParent(decl)));
      this.attempt(() => this.checkClassMembers(decl));
    } finally {
      this.headersActive.pop();
    }
    this.headersDone.add(key);
    const parentKey = this.parentKeys.get(decl);
    const parentClass = this.classTypes.get(key)!.parent?.key;
    this.setSuperIds(decl, [parentKey, parentClass === parentKey ? undefined : parentClass]);
  }

  /** The editor's direct supertypes of a class or `type`: the declared parent, and Storeable for a class it implies. */
  private setSuperIds(decl: ClassDeclNode | TypeDeclNode, keys: (string | undefined)[]): void {
    const editor = this.editorSymbols.get(decl);
    if (editor) {
      editor.superIds = keys.flatMap((key) => {
        const parent = key === undefined ? undefined : this.classDecls.get(key) ?? this.typeDecls.get(key);
        const id = parent ? this.editorOf(parent)?.id : undefined;
        return id ? [id] : [];
      });
    }
  }

  private resolveClassParent(decl: ClassDeclNode): void {
    const type = this.classTypes.get(this.keys.get(decl)!)!;
    const isRoot = type.key === STOREABLE_KEY;
    try {
      if (decl.parent) {
        const parent = this.resolveParent(decl.parent, `class '${decl.name}' extends unknown class or type '${typeExprText(decl.parent)}'`);
        if (parent.kind === "class") {
          if (parent.key === STOREABLE_KEY) {
            throw semanticError("vela.sem.explicitStoreable",
              `class '${decl.name}' must not explicitly extend Storeable; all classes inherit Storeable implicitly`, decl.nameRange,
              "remove the parent; every class without one extends Storeable");
          }
          this.classHeader(parent.key);
          type.parent = parent;
        } else {
          this.typeHeader(parent.key);
          type.interface = parent;
        }
        this.parentKeys.set(decl, parent.key);
      }
    } finally {
      // A class whose parent failed still derives from the root.
      if (!type.parent && !isRoot) {
        type.parent = this.storeable();
        this.classHeader(STOREABLE_KEY);
      }
    }
  }

  private resolveParent(texpr: NamedTypeNode, unknown: string): ClassType | InterfaceType {
    const sym = this.lookupWritten(texpr, texpr.range);
    if (!sym || (sym.kind !== "class" && sym.kind !== "type")) {
      throw semanticError("vela.sem.unknownParent", unknown, texpr.range, sym ? undefined : didYouMean(texpr.name, this.visibleNames(["class", "type"])));
    }
    const parent = this.resolveType(texpr);
    return parent.kind === "class" || parent.kind === "interface" ? parent : silent();
  }

  /** Storeable, the root of every class. */
  private storeable(): ClassType {
    const trigger = this.currentNs?.decl.nameRange ?? this.parse.program.range;
    const ns = this.loadFileModule(STOREABLE_PATH, trigger) ?? silent();
    const type = this.classTypes.get(STOREABLE_KEY);
    if (!type) {
      throw semanticError("vela.sem.storeable", "stdlib/core/storeable.vl must declare class Storeable", ns.decl.nameRange);
    }
    return type;
  }

  private checkClassMembers(decl: ClassDeclNode): void {
    const seenFields = new Map<string, VelaRange>();
    for (const field of decl.fields) {
      this.attempt(() => {
        if (field.name === IMPLICIT_RECEIVER_NAME) {
          throw semanticError("vela.sem.reservedReceiverName", `class '${decl.name}': field name 'self' is reserved for the current object`, field.nameRange,
            "use a distinct field name; 'self' is the implicit receiver inside class methods");
        }
        this.rejectUnsupportedReceiverName(field.name, `class '${decl.name}': field`, field.nameRange);
        const previous = seenFields.get(field.name);
        if (previous) {
          throw semanticError("vela.sem.duplicateField", `class '${decl.name}': duplicate field '${field.name}'`, field.nameRange, undefined,
            { related: [{ message: "previous field", range: previous }] });
        }
        seenFields.set(field.name, field.nameRange);
      });
    }
    this.checkDuplicateMethods(`class '${decl.name}'`, decl.methods, "vela.sem.duplicateMethod", "previous method");
    const parent = this.classTypes.get(this.keys.get(decl)!)!.parent;
    if (!parent) {
      return;
    }
    for (const member of [...decl.fields, ...decl.methods]) {
      this.attempt(() => {
        let inherited: unknown = this.staticMember(parent, member.name);
        if (!inherited && member.tags.includes("static")) {
          inherited = member.kind === "FunctionDecl" ? this.findMethod(parent, member.name) : this.findField(parent, member.name);
        }
        if (inherited) {
          throw semanticError("vela.sem.staticDuplicate", `class '${decl.name}': '${member.name}' duplicates an inherited member`, member.nameRange,
            "a static member is not overridden and does not override; use a distinct name");
        }
      });
    }
  }

  /** `_check_duplicate_methods`; `code` and `previous` name the owner kind for the editor. */
  private checkDuplicateMethods(owner: string, methods: FunctionDeclNode[], code: string, previous: string): void {
    const seen = new Map<string, VelaRange>();
    for (const method of methods) {
      this.attempt(() => {
        this.rejectUnsupportedReceiverName(method.name, `${owner}: method`, method.nameRange);
        const previousMethod = seen.get(method.name);
        if (previousMethod) {
          throw semanticError(code, `${owner}: duplicate method '${method.name}'`, method.nameRange, undefined, { related: [{ message: previous, range: previousMethod }] });
        }
        seen.set(method.name, method.nameRange);
      });
    }
  }

  private typeHeader(key: string): void {
    if (this.headersDone.has(key)) {
      return;
    }
    if (this.headersActive.includes(key)) {
      throw this.inheritanceCycle(this.headersActive.slice(this.headersActive.indexOf(key)));
    }
    const decl = this.typeDecls.get(key)!;
    this.require(this.homes.get(decl)!.ns.group, IMPORTED);
    this.headersActive.push(key);
    try {
      this.checkDuplicateMethods(`type '${decl.name}'`, decl.methods, "vela.sem.duplicateTypeMethod", "previous type method");
      const parentType = decl.parent;
      if (parentType) {
        this.attempt(() => {
          const unknown = `type '${decl.name}' extends unknown type '${typeExprText(parentType)}'`;
          const parent = this.atHome(decl, () => this.resolveParent(parentType, unknown));
          if (parent.kind !== "interface") {
            throw semanticError("vela.sem.unknownParent", unknown, decl.nameRange);
          }
          this.typeHeader(parent.key);
          this.parentKeys.set(decl, parent.key);
          this.typeTypes.get(key)!.parent = parent;
        });
      }
    } finally {
      this.headersActive.pop();
    }
    this.headersDone.add(key);
    this.setSuperIds(decl, [this.parentKeys.get(decl)]);
  }

  /** `_raise_inheritance_cycle`: a cycle of parents, reported from the member with the smallest full path. */
  private inheritanceCycle(cycle: string[]): SemanticError {
    const declarations = new Map(cycle.map((key) => [key, this.classDecls.get(key) ?? this.typeDecls.get(key)!] as const));
    const smallest = [...cycle].sort()[0]!;
    const start = cycle.indexOf(smallest);
    const ordered = [...cycle.slice(start), ...cycle.slice(0, start)];
    const kind = this.typeDecls.has(ordered[0]!) ? "type " : "";
    const names = ordered.map((key) => `${kind}'${declarations.get(key)!.name}'`);
    const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
    return semanticError("vela.sem.inheritanceCycle", `inheritance cycle detected involving ${listed}`, declarations.get(ordered[0]!)!.nameRange,
      "a class or type cannot be its own ancestor; break the cycle of parents");
  }

  /** Resolve the parents of a class or `type` (inside a pointer too) before a subtype test. */
  private ensureAncestry(type: VelaType): void {
    if (type.kind === "ptr" || type.kind === "ref") {
      this.ensureAncestry(type.inner);
    } else if (type.kind === "class") {
      this.classHeader(type.key);
    } else if (type.kind === "interface") {
      this.typeHeader(type.key);
    }
  }

  private subtype(source: VelaType, target: VelaType): boolean {
    this.ensureAncestry(source);
    return isSubtype(source, target);
  }

  /** `type` and its ancestors, nearest first: a class, its `type` chain, then its parent class. */
  private ancestors(type: ClassType | InterfaceType): (ClassType | InterfaceType)[] {
    const chain: (ClassType | InterfaceType)[] = [];
    for (let current: ClassType | InterfaceType | undefined = type; current;) {
      chain.push(current);
      if (current.kind === "class") {
        for (let iface = current.interface; iface; iface = iface.parent) chain.push(iface);
      }
      current = current.parent;
    }
    return chain;
  }

  /** The `type` and the types it extends, from the root down. */
  private typeChain(type: InterfaceType): TypeDeclNode[] {
    this.typeHeader(type.key);
    const chain: TypeDeclNode[] = [];
    for (let current: InterfaceType | undefined = type; current; current = current.parent) {
      chain.push(this.typeDecls.get(current.key)!);
    }
    return chain.reverse();
  }

  /** The class and its ancestor classes, nearest first. */
  private classChain(type: ClassType): ClassType[] {
    this.classHeader(type.key);
    const chain: ClassType[] = [];
    for (let current: ClassType | undefined = type; current; current = current.parent) {
      chain.push(current);
    }
    return chain;
  }

  // ------------------------------------------------------------------ members

  /** The instance fields of `type`, inherited ones first. */
  private classFields(type: ClassType): FieldInfo[] {
    const known = this.fields.get(type.key);
    if (known) {
      return known;
    }
    this.classHeader(type.key);
    const decl = this.classDecls.get(type.key)!;
    // A class that contains itself through its parents is reported by its header.
    this.fields.set(type.key, []);
    const inherited = type.parent ? this.classFields(type.parent) : [];
    const inheritedByName = new Map(inherited.map((info) => [info.name, info.decl]));
    const own: FieldInfo[] = [];
    this.atHome(decl, () => {
      for (const field of decl.fields.filter((candidate) => !candidate.tags.includes("static"))) {
        const shadowed = inheritedByName.get(field.name);
        if (shadowed) {
          this.raise(semanticError("vela.sem.inheritedFieldDuplicate", `class '${decl.name}': field '${field.name}' duplicates inherited field`, field.nameRange,
            "use a distinct field name; inherited fields are already present", { related: [{ message: "inherited field", range: shadowed.nameRange }] }));
          continue;
        }
        const fieldType = this.typeOrUnknown(() => {
          const resolved = this.resolveType(field.typeExpr);
          this.checkStorage(resolved, `field '${field.name}'`, field.nameRange, "field");
          return resolved;
        });
        const editor = this.editorOf(field);
        if (editor && this.recording) editor.type = fieldType;
        own.push({ name: field.name, type: fieldType, owner: type.key, decl: field });
      }
    });
    const fields = [...inherited, ...own];
    this.fields.set(type.key, fields);
    return fields;
  }

  private findField(type: ClassType, name: string): FieldInfo | undefined {
    return this.classFields(type).find((info) => info.name === name);
  }

  private ownMethod(type: ClassType | InterfaceType, name: string): FunctionDeclNode | undefined {
    const decl = this.classDecls.get(type.key) ?? this.typeDecls.get(type.key)!;
    return decl.methods.find((method) => method.name === name && !method.tags.includes("static"));
  }

  /** Instance methods callable on an object of `type`, nearest first; a `type` sees Storeable's too. */
  private methods(type: ClassType | InterfaceType): FunctionDeclNode[] {
    if (type.kind === "interface") {
      return [...this.typeChain(type).reverse().flatMap((decl) => decl.methods), ...this.methods(this.storeable())];
    }
    return this.classChain(type).flatMap((current) => this.classDecls.get(current.key)!.methods.filter((method) => !method.tags.includes("static")));
  }

  private findMethod(type: ClassType | InterfaceType, name: string): FunctionDeclNode | undefined {
    return this.methods(type).find((method) => method.name === name);
  }

  private staticMember(type: ClassType, name: string): Sym | undefined {
    for (const current of this.classChain(type)) {
      const member = this.staticMembers.get(current.key)?.get(name);
      if (member) {
        return member;
      }
    }
    return undefined;
  }

  private staticMemberNames(type: ClassType): string[] {
    return this.classChain(type).flatMap((current) => [...this.staticMembers.get(current.key)?.keys() ?? []]);
  }

  /** The class whose OnAlloc constructs `key`: its own, else the nearest ancestor's. */
  private effectiveOnAlloc(key: string): ClassDeclNode | undefined {
    return this.classChain(this.classTypes.get(key)!).map((current) => this.classDecls.get(current.key)!).find((decl) => decl.onAlloc);
  }

  private onAllocParams(key: string | undefined): { names: string[]; types: VelaType[] } {
    const owner = key === undefined ? undefined : this.effectiveOnAlloc(key);
    if (!owner?.onAlloc) {
      return { names: [], types: [] };
    }
    return { names: owner.onAlloc.params.map((param) => param.name), types: this.signature(owner.onAlloc).params };
  }

  private hasOnFree(type: ClassType): boolean {
    return this.classChain(type).some((current) => this.classDecls.get(current.key)!.onFree !== undefined);
  }

  /** Whether objects of `type` need destruction: OnFree in the chain or a destructible field. */
  private isDestructible(type: VelaType): boolean {
    if (type.kind !== "class") {
      return false;
    }
    const known = this.destructible.get(type.key);
    if (known !== undefined) {
      return known;
    }
    // A class that contains itself is reported by its layout; stop the recursion here.
    this.destructible.set(type.key, false);
    const result = this.hasOnFree(type) || this.classFields(type).some((info) => this.isDestructible(info.type));
    this.destructible.set(type.key, result);
    return result;
  }

  private notCopyableReason(type: ClassType): string {
    if (this.hasOnFree(type)) {
      return "it has OnFree";
    }
    const info = this.classFields(type).find((candidate) => this.isDestructible(candidate.type))!;
    return `its field '${info.name}' is a ${typeToString(info.type)}, which has OnFree`;
  }

  // ------------------------------------------------------------------- layout

  private layoutPhase(ns: Namespace): void {
    for (const node of ns.decl.body) {
      const key = this.keys.get(node);
      if (node.kind === "ClassDecl" && key !== undefined && node.genericParams.length === 0) {
        this.attempt(() => this.layout(this.classTypes.get(key)!));
      }
    }
  }

  /** Bytes a value of `type` occupies: 1 for U8, I8 and B8, an object's size, else 2. */
  private valueSize(type: VelaType): number {
    if (type.kind === "class") {
      this.layout(type);
      return type.size;
    }
    return type.kind === "bool" || (type.kind === "int" && type.bits === 8) ? 1 : 2;
  }

  /** Field offsets, size and vtable of the concrete class `type`. */
  private layout(type: ClassType): void {
    if (type.laidOut) {
      return;
    }
    if (this.layoutActive.includes(type.key)) {
      throw this.containsItself(type);
    }
    this.layoutActive.push(type.key);
    try {
      this.attempt(() => {
        const fields = this.classFields(type);
        const decl = this.classDecls.get(type.key)!;
        const parent = type.parent;
        if (parent) {
          this.layout(parent);
        }
        const offsets = new Map(parent?.fields.map((info) => [info.name, info.offset ?? 0]) ?? []);
        let size = parent ? parent.size : 2;
        for (const info of fields.slice(parent ? parent.fields.length : 0)) {
          offsets.set(info.name, size);
          size += this.valueSize(info.type);
        }
        this.validateSkeletons(decl);
        const vtable = this.buildVtable(type);
        type.fields = fields.map((info) => ({ name: info.name, type: info.type, declaredType: info.decl.typeExpr, range: info.decl.nameRange, offset: offsets.get(info.name) }));
        type.methods = decl.methods.filter((method) => !method.tags.includes("static")).map((method) => method.name);
        type.vtable = Object.fromEntries(vtable.map((entry) => [entry.method, entry.slot]));
        type.size = size;
        type.destructible = this.isDestructible(type);
        this.vtables.set(type.key, vtable);
      });
    } finally {
      this.layoutActive.pop();
      type.laidOut = true;
    }
  }

  private containsItself(type: ClassType): SemanticError {
    return semanticError("vela.sem.containsItself", `class ${type.name} contains itself; use Ptr<${type.name}>`, this.classDecls.get(type.key)!.nameRange,
      "a field of a class type holds the whole object; a pointer breaks the cycle");
  }

  private checkContainsItself(type: ClassType): void {
    const seen = new Set<string>();
    const pending = [type];
    while (pending.length > 0) {
      for (const info of this.classFields(pending.pop()!)) {
        if (info.type.kind !== "class") {
          continue;
        }
        if (info.type.key === type.key) {
          throw this.containsItself(type);
        }
        if (!seen.has(info.type.key)) {
          seen.add(info.type.key);
          pending.push(info.type);
        }
      }
    }
  }

  /** A class whose parent is a `type` implements every skeleton of the type chain. */
  private validateSkeletons(cls: ClassDeclNode): void {
    const iface = this.classTypes.get(this.keys.get(cls)!)!.interface;
    if (!iface) {
      return;
    }
    const implemented = new Set(cls.methods.filter((method) => !method.tags.includes("static")).map((method) => method.name));
    for (const decl of this.typeChain(iface)) {
      for (const method of decl.methods) {
        if (!implemented.has(method.name)) {
          throw semanticError("vela.sem.missingSkeleton", `class '${cls.name}' must implement skeleton method '${method.name}' from type '${decl.name}'`, cls.nameRange);
        }
      }
    }
  }

  /** The parent's slots, then the `type` chain's skeletons, then the class's own methods. */
  private buildVtable(type: ClassType): VtableEntry[] {
    const entries: VtableEntry[] = type.parent ? (this.vtables.get(type.parent.key) ?? []).map((entry) => ({ ...entry })) : [];
    const add = (method: string): void => {
      if (entries.every((entry) => entry.method !== method)) {
        entries.push({ method, slot: entries.length });
      }
    };
    if (type.interface) {
      for (const decl of this.typeChain(type.interface)) {
        for (const method of decl.methods) add(method.name);
      }
    }
    for (const method of this.classDecls.get(type.key)!.methods.filter((candidate) => !candidate.tags.includes("static"))) {
      add(method.name);
    }
    return entries;
  }

  // ----------------------------------------------------------------- generics

  private identityArgs(templateKey: string): VelaType[] {
    const { decl } = this.templates.get(templateKey)!;
    return decl.genericParams.map((param): TypeParamType => ({ kind: "typeParam", name: param.name, owner: templateKey, bound: this.bound(templateKey, param) }));
  }

  /** `_bound`: the class or `type` a generic parameter's bound names, resolved in the template's module. */
  private bound(templateKey: string, param: GenericParamNode): ClassType | InterfaceType | undefined {
    const cacheKey = `${templateKey}\u0000${param.name}`;
    if (this.bounds.has(cacheKey)) {
      return this.bounds.get(cacheKey);
    }
    let bound: ClassType | InterfaceType | undefined;
    // A bound that fails is reported once; the parameter is unbounded then.
    this.bounds.set(cacheKey, undefined);
    if (param.bound) {
      const written = param.bound;
      const { decl: template, ns } = this.templates.get(templateKey)!;
      this.require(ns.group, IMPORTED);
      const restore = this.saveContext();
      this.enterNamespace(ns);
      let sym: Sym | undefined;
      try {
        sym = this.lookupWritten(written, written.range);
      } finally {
        restore();
      }
      const decl = sym?.decl;
      if (!sym || (sym.kind !== "class" && sym.kind !== "type") || (decl?.kind === "ClassDecl" && decl.genericParams.length > 0)) {
        throw semanticError("vela.sem.genericBound", `the bound of ${param.name} in ${template.name} must be a class or a type, got '${typeExprText(written)}'`, param.range);
      }
      bound = sym.type.kind === "class" || sym.type.kind === "interface" ? sym.type : undefined;
    }
    this.bounds.set(cacheKey, bound);
    return bound;
  }

  /** `T : B` holds for a class deriving from B and for `Ptr<X>` with X deriving from B. */
  private satisfies(arg: VelaType, bound: ClassType | InterfaceType): boolean {
    const inner = arg.kind === "ptr" ? arg.inner : arg;
    if (inner.kind === "typeParam") {
      // An unbounded parameter is checked when its instance is concrete.
      return !inner.bound || this.subtype(inner.bound, bound);
    }
    return (inner.kind === "class" || inner.kind === "interface") && this.subtype(inner, bound);
  }

  private classInstance(templateKey: string, argExprs: TypeExprNode[], range: VelaRange): ClassType {
    const { decl: template } = this.templates.get(templateKey)!;
    checkTypeArgCount(template.name, template.genericParams.length, argExprs.length, range);
    const args = argExprs.map((texpr) => this.typeArgument(texpr));
    return this.classTypes.get(this.instantiate(templateKey, args, range).key)!;
  }

  /** `_instantiate`: the instance of a generic class or function for `args`, created once per key. */
  private instantiate(templateKey: string, args: VelaType[], site: VelaRange | undefined): Instance {
    const { decl: template, ns } = this.templates.get(templateKey)! as { decl: ClassDeclNode | FunctionDeclNode; ns: Namespace };
    const params = template.genericParams;
    const identity = args.every((arg, index) => arg.kind === "typeParam" && arg.owner === templateKey && arg.name === params[index]?.name);
    const key = identity ? templateKey : `${templateKey}<${args.map(typeKey).join(", ")}>`;
    const existing = this.instances.get(key);
    if (existing) {
      return existing;
    }
    if (!identity) {
      params.forEach((param, index) => {
        const bound = this.bound(templateKey, param);
        const arg = args[index]!;
        if (bound && !this.satisfies(arg, bound)) {
          throw semanticError("vela.sem.genericBound", `'${typeToString(arg)}' does not satisfy the bound ${bound.name} of ${param.name} in ${template.name}`,
            site ?? template.nameRange, `use a class derived from ${bound.name}, or a Ptr to one`, undefined, true);
        }
      });
    }
    const display = `${template.name}<${args.map((arg) => typeToString(arg)).join(", ")}>`;
    const outer = this.currentInstance;
    const chain = [...outer?.chain ?? [], display];
    const rootSite = outer && !outer.identity ? outer.site : site;
    if (chain.length > MAX_INSTANTIATION_DEPTH) {
      throw semanticError("vela.sem.instantiationDepth", `generic instantiation nested more than ${MAX_INSTANTIATION_DEPTH} levels: ${chain.join(" -> ")}`,
        rootSite ?? template.nameRange, "each instance names a deeper one; break the recursion of type arguments", undefined, true);
    }
    // The generic body's single check runs on the template itself, which the editor shows.
    const decl = identity ? template : this.copyDecl(template);
    const scope = new Scope(ns.scope);
    params.forEach((param, index) => {
      scope.symbols.set(param.name, { name: param.name, kind: "typeparam", type: args[index]!, decl: param, visible: true, editor: this.editorSymbols.get(param) });
    });
    const abstract = args.some(hasTypeParams);
    const instance: Instance = { key, template: templateKey, args, decl, scope, ns, display, abstract, identity, chain, site: rootSite, checked: false };
    this.instances.set(key, instance);
    const home: Home = { scope, ns, instance };
    if (decl.kind === "ClassDecl") {
      this.processTags(decl);
      const type = this.registerClass(decl, key, display, home);
      type.template = templateKey;
      type.args = args;
      if (identity) {
        this.addMethodSymbols(decl, ns, `${ns.filePath}::${decl.name}`);
        const editor = this.editorSymbols.get(decl);
        if (editor) editor.type = type;
      }
      this.classHeader(key);
    } else {
      this.keys.set(decl, key);
      this.homes.set(decl, home);
    }
    if (identity || !abstract) {
      this.pendingInstances.push(instance);
    }
    return instance;
  }

  /** A copy of a generic declaration for one instance, its nodes linked to the template's for the editor. */
  private copyDecl<T extends ClassDeclNode | FunctionDeclNode>(template: T): T {
    const copies = new Map<object, unknown>();
    const copy = (value: unknown): unknown => {
      if (value === null || typeof value !== "object") {
        return value;
      }
      if (isRange(value)) {
        return value;
      }
      const known = copies.get(value);
      if (known !== undefined) {
        return known;
      }
      if (value instanceof Map) {
        const map = new Map<unknown, unknown>();
        copies.set(value, map);
        for (const [key, item] of value) map.set(key, copy(item));
        return map;
      }
      if (Array.isArray(value)) {
        const array: unknown[] = [];
        copies.set(value, array);
        for (const item of value) array.push(copy(item));
        return array;
      }
      const result: Record<string, unknown> = {};
      copies.set(value, result);
      this.origins.set(result, value);
      for (const [key, item] of Object.entries(value)) {
        if (key !== "inferredType" && key !== "inferredTypeArgs") {
          result[key] = copy(item);
        }
      }
      return result;
    };
    const result = copy(template) as T;
    if (result.kind === "ClassDecl") {
      // The template's accessors are generated again for the copy.
      result.methods = result.methods.filter((method) => !method.generated);
    }
    return result;
  }

  private drainInstances(): void {
    for (let instance = this.pendingInstances.shift(); instance; instance = this.pendingInstances.shift()) {
      this.checkInstance(instance);
    }
  }

  /**
   * `_check_instance`. The generic body is checked once, on the template, in its own file; a
   * concrete instance's errors are the instance's, reported where it is first named.
   */
  private checkInstance(instance: Instance): void {
    if (instance.checked) {
      return;
    }
    instance.checked = true;
    const identity = this.instances.get(instance.template);
    if (identity && identity !== instance) {
      this.checkInstance(identity);
    }
    if (instance.identity) {
      if (instance.ns.group === this.entryGroup) {
        this.attempt(() => this.checkInstanceBody(instance));
      } else if (instance.decl.kind === "FunctionDecl") {
        // A template of another file: its body is checked there, its signature is what calls here show.
        const decl = instance.decl;
        this.attempt(() => void this.signature(decl));
      }
      return;
    }
    const errors: SemanticError[] = [];
    const saved = { errors: this.instanceErrors, recording: this.recording };
    this.instanceErrors = errors;
    this.recording = false;
    try {
      this.attempt(() => this.checkInstanceBody(instance));
    } finally {
      this.instanceErrors = saved.errors;
      this.recording = saved.recording;
    }
    const first = errors[0];
    if (first?.instantiation) {
      this.raise(first);
    } else if (first) {
      this.error(first.code, `${instance.display} cannot be instantiated: ${first.message}`, instance.site ?? first.range, first.hint);
    }
  }

  private checkInstanceBody(instance: Instance): void {
    if (instance.decl.kind === "ClassDecl") {
      if (!instance.abstract) {
        this.layout(this.classTypes.get(instance.key)!);
      }
      this.checkClass(instance.decl);
    } else {
      this.checkFunction(instance.decl);
    }
  }

  // -------------------------------------------------------------------- types

  /** The type `texpr` names; a type that fails is reported once and resolves to UNKNOWN for the callers. */
  private typeOrUnknown(work: () => VelaType): VelaType {
    try {
      return work();
    } catch (error) {
      this.recover(error);
      return UNKNOWN;
    }
  }

  private resolveType(texpr: TypeExprNode | undefined, selfOk = false): VelaType {
    if (!texpr) {
      return U0;
    }
    if (texpr.kind === "MissingType") {
      throw new Silent();
    }
    const cached = this.resolvedTypes.get(texpr);
    if (cached) {
      return cached;
    }
    const resolved = this.resolveNamed(texpr, selfOk);
    this.resolvedTypes.set(texpr, resolved);
    return resolved;
  }

  private resolveNamed(texpr: NamedTypeNode, selfOk: boolean): VelaType {
    if (texpr.name === SELF_TYPE_NAME) {
      if (!selfOk) {
        throw semanticError("vela.sem.selfType", "Self can only appear in the return type of a method", texpr.range, "write the class name");
      }
      checkTypeArgCount("Self", 0, texpr.args.length, texpr.range);
      return SELF;
    }
    const sym = this.lookupWritten(texpr, texpr.range);
    const decl = sym?.decl;
    if (sym?.kind === "primitive" && decl?.kind === "PrimitiveDecl") {
      const key = this.keys.get(decl) ?? silent();
      const primitive = PRIMITIVES.get(key);
      if (primitive) {
        checkTypeArgCount(texpr.name, 0, texpr.args.length, texpr.range);
        return primitive;
      }
      checkTypeArgCount(texpr.name, 1, texpr.args.length, texpr.range);
      const inner = this.typeArgument(texpr.args[0]!, true, selfOk);
      if (key === PTR_KEY) {
        return { kind: "ptr", inner };
      }
      const refParam = this.templates.get(REF_KEY)!.decl.genericParams[0]!;
      const bound = this.bound(REF_KEY, refParam);
      // A `type` refers to objects of the classes that implement it, so it qualifies too.
      // `Ref<T>` of a generic body is checked again in each concrete instance.
      if (!["class", "interface", "typeParam", "self", "unknown"].includes(inner.kind)) {
        throw semanticError("vela.sem.genericBound", `'${typeToString(inner)}' does not satisfy the bound ${bound?.name ?? "None"} of ${refParam.name} in Ref`,
          texpr.range, "Ref refers to objects of a class or a type; use Ptr for other values");
      }
      return { kind: "ref", inner };
    }
    if (sym?.kind === "class") {
      if (decl?.kind === "ClassDecl" && decl.genericParams.length > 0 && this.templates.has(this.keys.get(decl) ?? "")) {
        return this.classInstance(this.keys.get(decl)!, texpr.args, texpr.range);
      }
      checkTypeArgCount(texpr.name, 0, texpr.args.length, texpr.range);
      return sym.type;
    }
    if (sym?.kind === "type" || sym?.kind === "typeparam") {
      checkTypeArgCount(texpr.name, 0, texpr.args.length, texpr.range);
      return sym.type;
    }
    if (sym?.kind === "alias" && decl?.kind === "AliasDecl") {
      checkTypeArgCount(texpr.name, 0, texpr.args.length, texpr.range);
      const target = this.pendingAliases.has(decl) ? this.resolveAlias(decl) : sym.type;
      if (target.kind === "unknown") {
        throw new Silent();
      }
      return spelled(target, texpr.name);
    }
    throw semanticError("vela.sem.unknownType", `unknown type '${texpr.name}'`, texpr.range,
      didYouMean(texpr.name, this.visibleNames(["class", "type", "alias", "primitive", "typeparam"]))
      ?? "use a primitive type, class name, type declaration, alias, or Ptr<T>");
  }

  /** A type argument: never a Ref; U0 and `type` names only as the pointee of Ptr or Ref. */
  private typeArgument(texpr: TypeExprNode, pointee = false, selfOk = false): VelaType {
    const type = this.resolveType(texpr, selfOk);
    const range = texpr.range;
    if (type.kind === "ref") {
      throw semanticError("vela.sem.typeArgument", `${typeToString(type)} cannot be a type argument; use Ptr<${typeToString(type.inner)}>`, range,
        "a Ref lives only in locals, parameters and returns");
    }
    if (pointee) {
      return type;
    }
    if (type.kind === "void") {
      throw semanticError("vela.sem.typeArgument", "U0 cannot be a type argument; use Ptr<U0>", range);
    }
    if (type.kind === "interface") {
      throw semanticError("vela.sem.typeArgument", `'${typeToString(type)}' is a type and cannot be a type argument; use Ptr<${typeToString(type)}>`, range,
        "a type has no size");
    }
    return type;
  }

  /** Resolve an alias in its own module, once; later uses read its symbol. */
  private resolveAlias(decl: AliasDeclNode): VelaType {
    const pending = this.pendingAliases.get(decl)!;
    const { ns, sym } = pending;
    // The target is spelled with the names the alias's module imports.
    this.require(ns.group, IMPORTED);
    const active = this.activeAliases.findIndex((entry) => entry.decl === decl);
    if (active >= 0) {
      // Report the whole cycle from its smallest path: the same error whichever alias the resolution started from.
      const cycle = this.activeAliases.slice(active);
      const pathOf = (entry: { decl: AliasDeclNode; ns: Namespace }): string => `${entry.ns.key}::${entry.decl.name}`;
      const smallest = cycle.reduce((best, entry, index) => pathOf(entry) < pathOf(cycle[best]!) ? index : best, 0);
      const ordered = [...cycle.slice(smallest), ...cycle.slice(0, smallest)];
      const names = ordered.map((entry) => `'${entry.decl.name}'`);
      const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
      throw semanticError("vela.sem.aliasCycle", `cyclic alias involving ${listed}`, ordered[0]!.decl.nameRange, "break the alias cycle by naming a concrete type");
    }
    this.activeAliases.push({ decl, ns });
    const restore = this.saveContext();
    this.enterNamespace(ns);
    let resolved: VelaType = UNKNOWN;
    try {
      resolved = this.resolveType(decl.targetType);
    } finally {
      restore();
      this.activeAliases.splice(this.activeAliases.findIndex((entry) => entry.decl === decl), 1);
      // A failed alias is reported once, at its declaration; its uses see UNKNOWN.
      sym.type = resolved;
      if (sym.editor) sym.editor.type = resolved;
      this.pendingAliases.delete(decl);
    }
    return resolved;
  }

  /** `_check_storage`: where a value of `type` may live: position is field, global, local, param or return. */
  private checkStorage(type: VelaType, subject: string, range: VelaRange, position: "field" | "global" | "local" | "param" | "return"): void {
    if (type.kind === "void" && position !== "return") {
      throw semanticError("vela.sem.voidStorage", `${subject} cannot have type U0`, range, "use U0 only as a function return type or inside Ptr<U0>");
    }
    if (type.kind === "interface") {
      throw semanticError("vela.sem.typeStorage", `a type has no size; use Ref<${typeToString(type)}> or Ptr<${typeToString(type)}>`, range,
        `${subject} needs a value of known size`);
    }
    if (type.kind === "ref" && (position === "field" || position === "global")) {
      throw semanticError("vela.sem.refStorage", `${position === "field" ? "a field" : "a global variable"} cannot have type ${typeToString(type)}; use Ptr<${typeToString(type.inner)}>`,
        range, "a Ref lives only in locals, parameters and returns");
    }
  }

  /** Return and parameter types of `fn`, resolved in its declaration's home; a type that fails is UNKNOWN. */
  private signature(fn: FunctionDeclNode): Signature {
    const known = this.signatures.get(fn);
    if (known) {
      return known;
    }
    const method = this.methodOwners.has(fn) && fn.name !== "OnAlloc" && fn.name !== "OnFree";
    const signature = this.atHome(fn, () => {
      const returnType = this.typeOrUnknown(() => {
        const resolved = this.resolveType(fn.returnType, method && !fn.tags.includes("static"));
        this.checkStorage(resolved, `the return type of '${fn.name}'`, fn.nameRange, "return");
        return resolved;
      });
      const params = fn.params.map((param) => this.typeOrUnknown(() => {
        this.rejectUnsupportedReceiverName(param.name, `function '${fn.name}': parameter`, param.nameRange);
        const resolved = this.resolveType(param.typeExpr);
        this.checkStorage(resolved, `parameter '${param.name}'`, param.nameRange, "param");
        return resolved;
      }));
      return { returnType, params };
    });
    this.signatures.set(fn, signature);
    // Only a declaration has an editor symbol, never an instance's copy: the symbol gets the declared signature.
    const editor = this.editorSymbols.get(fn);
    if (editor) {
      editor.type = signature.returnType;
      editor.returnType = signature.returnType;
      editor.params = fn.params.map((param, index) => ({ name: param.name, type: signature.params[index]!, declaredType: param.typeExpr, range: param.nameRange }));
      if (editor.kind === "method" && this.methodOwners.has(fn)) editor.visible = this.methodIsPublic(fn);
    }
    return signature;
  }

  /** Type of a module variable or a static field, resolved in its home. */
  private varType(decl: VarDeclNode): VelaType {
    const known = this.varTypes.get(decl);
    if (known) {
      return known;
    }
    const type = this.typeOrUnknown(() => {
      const resolved = this.atHome(decl, () => this.resolveType(decl.typeExpr));
      const subject = decl.tags.includes("static") ? `static field '${decl.name}'` : `global variable '${decl.name}'`;
      this.checkStorage(resolved, subject, decl.nameRange, "global");
      return resolved;
    });
    this.varTypes.set(decl, type);
    const editor = this.editorOf(decl);
    if (editor && this.recording) editor.type = type;
    return type;
  }

  // --------------------------------------------------------------- signatures

  private signaturePhase(ns: Namespace): void {
    for (const node of ns.decl.body) {
      if (node.kind === "AliasDecl" && this.pendingAliases.has(node)) {
        this.attempt(() => this.resolveAlias(node));
      }
    }
    // Resolve every callable signature in its declaration's module, even when a method is called
    // before its body is visited or inherited by a consumer that cannot name its private types.
    for (const node of ns.decl.body) {
      if (!this.keys.has(node)) {
        continue;
      }
      if (node.kind === "FunctionDecl" && node.genericParams.length === 0) {
        this.signature(node);
      } else if (node.kind === "ClassDecl" && node.genericParams.length === 0) {
        for (const fn of [...node.methods, ...[node.onAlloc, node.onFree].filter((hook): hook is FunctionDeclNode => hook !== undefined)]) {
          this.signature(fn);
        }
        for (const field of node.fields.filter((candidate) => candidate.tags.includes("static"))) {
          this.varType(field);
        }
      } else if (node.kind === "TypeDecl") {
        for (const method of node.methods) this.signature(method);
      } else if (node.kind === "VarDecl") {
        ns.members.get(node.name)!.type = this.varType(node);
      }
    }
  }

  // ------------------------------------------------------------------- bodies

  private bodyPhase(ns: Namespace): void {
    for (const node of ns.decl.body) {
      if (!this.keys.has(node)) {
        continue;
      }
      if (node.kind === "FunctionDecl" && node.genericParams.length === 0) {
        this.attempt(() => this.checkFunction(node));
      } else if (node.kind === "ClassDecl" && node.genericParams.length === 0) {
        this.attempt(() => this.checkClass(node));
      } else if (node.kind === "VarDecl") {
        this.attempt(() => this.checkGlobal(node));
      }
    }
  }

  /** A module variable or static field: a static initializer. */
  private checkGlobal(node: VarDeclNode): void {
    const type = this.varType(node);
    if (node.initializer) {
      this.checkConversion(type, node.initializer, "init");
      this.rejectTemporaryAddress("stores", node.initializer);
      this.requireStaticInitializer(node, type, node.initializer);
    }
  }

  private requireStaticInitializer(node: VarDeclNode, type: VelaType, init: ExprNode): void {
    if (type.kind === "typeParam" || type.kind === "unknown") {
      return;
    }
    if (type.kind === "class") {
      if (isStaticLiteral(init)) {
        return;
      }
      if (init.kind === "CallExpr" && this.intrinsicCalls.get(init) === INIT_KEY && this.typeValues.get(init)?.length === 1
        && typeEquals(this.typeValues.get(init)![0]!, type) && init.args.every((arg) => isStaticLiteral(arg.value))) {
        return;
      }
      throw semanticError("vela.sem.dynamicGlobalInitializer",
        `global initializer for '${node.name}' must be Init<${typeToString(type)}>(...) with static literal arguments, or a static literal`,
        init.range, "build other objects inside a function");
    }
    const isStatic = type.kind === "ptr" ? init.kind === "NullLiteral"
      : type.kind === "bool" ? init.kind === "BoolLiteral"
      : type.kind === "float" ? floatLiteralValue(init) !== undefined
      : intLiteralValue(init) !== undefined;
    if (!isStatic) {
      throw semanticError("vela.sem.dynamicGlobalInitializer", `global initializer for '${node.name}' must be a static literal`, init.range,
        "use an integer, char, float, true, false or null literal; initialize dynamic values in a function");
    }
  }

  private checkClass(cls: ClassDeclNode): void {
    const key = this.keys.get(cls)!;
    const type = this.classTypes.get(key)!;
    this.atHome(cls, () => {
      this.classHeader(key);
      this.currentClass = key;
      this.pushScope();
      try {
        this.attempt(() => this.checkContainsItself(type));
        this.attempt(() => this.validateSkeletons(cls));
        // Fields and static members are reached by name inside the class.
        for (const info of this.classFields(type)) {
          this.scope.symbols.set(info.name, {
            name: info.name, kind: "var", type: info.type, classKey: info.owner, visible: fieldIsPublic(info.decl),
            owner: this.namespaceOf(info.owner), decl: info.decl, editor: this.editorOf(info.decl),
          });
        }
        for (const current of this.classChain(type).reverse()) {
          for (const [name, member] of this.staticMembers.get(current.key) ?? []) {
            this.scope.symbols.set(name, member);
          }
        }
        this.checkClassMethodOverrides(cls);
        this.checkSkeletonSignatures(cls);
        for (const field of cls.fields.filter((candidate) => candidate.tags.includes("static"))) {
          this.attempt(() => this.checkGlobal(field));
        }
        for (const fn of [cls.onAlloc, cls.onFree, ...cls.methods]) {
          if (fn) {
            this.attempt(() => this.checkFunction(fn, true));
          }
        }
      } finally {
        this.popScope();
      }
    });
  }

  private checkClassMethodOverrides(cls: ClassDeclNode): void {
    const parent = this.classTypes.get(this.keys.get(cls)!)!.parent;
    if (!parent) {
      return;
    }
    for (const method of cls.methods.filter((candidate) => !candidate.tags.includes("static"))) {
      this.attempt(() => {
        const parentMethod = this.findMethod(parent, method.name);
        if (!parentMethod) {
          return;
        }
        const parentOwner = this.methodOwners.get(parentMethod)!;
        if (!this.methodIsPublic(parentMethod) && !this.seesPrivatesOf(this.namespaceOf(parentOwner))) {
          // It would silently take over the slot of a method this module cannot see.
          throw semanticError("vela.sem.invalidOverride",
            `method '${method.name}' of class '${cls.name}' has the name of the private method '${parentMethod.name}' of class ${this.classDisplay(parentOwner)}, `
            + `which module '${this.currentNs!.key}' cannot see`, method.nameRange, "rename the method, or mark the parent's method [[visible]]");
        }
        const expected = this.signature(parentMethod);
        if (sameSignature(this.signature(method), expected)) {
          return;
        }
        throw semanticError("vela.sem.invalidOverride", `class '${cls.name}' method '${method.name}' must match inherited signature ${signatureText(expected)}`,
          method.nameRange, "overridden methods must keep the same return type and parameter types");
      });
    }
  }

  private checkSkeletonSignatures(cls: ClassDeclNode): void {
    const iface = this.classTypes.get(this.keys.get(cls)!)!.interface;
    if (!iface) {
      return;
    }
    const methods = new Map(cls.methods.filter((method) => !method.tags.includes("static")).map((method) => [method.name, method]));
    for (const decl of this.typeChain(iface)) {
      for (const skeleton of decl.methods) {
        const impl = methods.get(skeleton.name);
        if (!impl) {
          continue;
        }
        this.attempt(() => {
          const expected = this.signature(skeleton);
          if (!sameSignature(this.signature(impl), expected)) {
            throw semanticError("vela.sem.invalidSkeletonSignature",
              `class '${cls.name}' method '${impl.name}' must match skeleton signature ${signatureText(expected)} from type '${decl.name}'`,
              impl.nameRange, "use the same return type and parameter types as the skeleton method");
          }
        });
      }
    }
  }

  private checkFunction(fn: FunctionDeclNode, inClass = false): void {
    if (fn.isSkeleton) {
      return;
    }
    // An intrinsic has no body, but its signature is what calls and the editor show.
    const signature = this.signature(fn);
    if (!fn.hasBody) {
      return;
    }
    // Generated accessors only read or write their own field: their nodes are not the editor's.
    const recording = this.recording;
    this.recording = recording && !fn.generated;
    try {
      if (inClass) {
        this.checkFunctionBody(fn, signature);
      } else {
        this.atHome(fn, () => this.checkFunctionBody(fn, signature));
      }
    } finally {
      this.recording = recording;
    }
  }

  private checkFunctionBody(fn: FunctionDeclNode, signature: Signature): void {
    const saved = { fn: this.currentFunction, fnSymbol: this.currentFunctionSymbol, isStatic: this.currentStatic, addresses: this.localAddresses };
    this.currentFunction = fn;
    this.currentFunctionSymbol = this.editorOf(fn);
    this.currentStatic = fn.tags.includes("static");
    this.localAddresses = new Map();
    this.pushScope();
    try {
      if (this.currentClass !== undefined) {
        if (this.currentStatic) {
          this.hideInstanceMembers();
        } else {
          const type: VelaType = { kind: "ref", inner: SELF };
          this.scope.symbols.set(IMPLICIT_RECEIVER_NAME, {
            name: IMPLICIT_RECEIVER_NAME, kind: "param", type, decl: fn, receiver: true, visible: true, editor: this.selfSymbol(fn),
          });
        }
      }
      const seen = new Map<string, VelaRange>();
      fn.params.forEach((param, index) => this.attempt(() => {
        if (this.currentClass !== undefined && param.name === IMPLICIT_RECEIVER_NAME) {
          throw semanticError("vela.sem.reservedReceiverName", `function '${fn.name}': parameter name 'self' is reserved for the current object`, param.nameRange,
            "rename the parameter; 'self' is the implicit receiver inside class methods");
        }
        const previous = seen.get(param.name);
        if (previous) {
          throw semanticError("vela.sem.duplicateParameter", `function '${fn.name}': duplicate parameter '${param.name}'`, param.nameRange, undefined,
            { related: [{ message: "previous parameter", range: previous }] });
        }
        seen.set(param.name, param.nameRange);
        const type = signature.params[index]!;
        const editor = this.localSymbol(param, "param", type);
        this.scope.symbols.set(param.name, { name: param.name, kind: "param", type, decl: param, visible: true, editor });
      }));
      const currentClass = this.currentClass !== undefined ? this.classDecls.get(this.currentClass) : undefined;
      if (currentClass && fn === currentClass.onAlloc) {
        this.attempt(() => this.checkBaseInitializer(currentClass, fn));
      }
      for (const stmt of fn.body) {
        this.attempt(() => this.checkStmt(stmt));
      }
      const returnType = signature.returnType;
      if (returnType.kind !== "void" && returnType.kind !== "unknown" && !blockAlwaysReturns(fn.body)) {
        throw semanticError("vela.sem.missingReturn", `function '${fn.name}' must return ${typeToString(returnType)} on all paths`, fn.nameRange,
          "add a return statement or change the function return type to U0");
      }
    } finally {
      this.popScope();
      this.currentFunction = saved.fn;
      this.currentFunctionSymbol = saved.fnSymbol;
      this.currentStatic = saved.isStatic;
      this.localAddresses = saved.addresses;
    }
  }

  /** In a static method, `self` and instance members name nothing: report them. */
  private hideInstanceMembers(): void {
    const type = this.classTypes.get(this.currentClass!)!;
    const names = new Set([...this.classFields(type).map((info) => info.name), ...this.methods(type).map((method) => method.name)]);
    for (const name of [IMPLICIT_RECEIVER_NAME, ...[...names].sort()]) {
      this.scope.symbols.set(name, { name, kind: "noself", type: U0, visible: true });
    }
  }

  /** `_check_base_initializer`: how an OnAlloc passes arguments to its direct parent's OnAlloc. */
  private checkBaseInitializer(cls: ClassDeclNode, onAlloc: FunctionDeclNode): void {
    const type = this.classTypes.get(this.keys.get(cls)!)!;
    const parentKey = this.parentKeys.get(cls);
    const parent = parentKey !== undefined && this.classDecls.has(parentKey) ? type.parent : undefined;
    const initializer = onAlloc.baseInit;
    const parentText = cls.parent ? typeExprText(cls.parent) : "";
    if (!initializer) {
      const { names, types } = this.onAllocParams(parent?.key);
      if (types.length > 0) {
        const expected = names.map((name, index) => `${name}: ${typeToString(types[index]!)}`).join(", ");
        throw semanticError("vela.sem.baseInitializer", `OnAlloc of class '${cls.name}' requires an initializer for its parent: : ${parentText}(${expected})`,
          onAlloc.nameRange, "write the initializer between the parameter list and the body");
      }
      return;
    }
    if (!parent) {
      const reason = parentKey !== undefined && this.typeDecls.has(parentKey) ? `'${cls.name}' extends type '${parentText}'` : `'${cls.name}' has no explicit parent`;
      throw semanticError("vela.sem.baseInitializer", `OnAlloc initializer requires an explicit parent class; ${reason}`, initializer.range,
        "remove the initializer; only a parent class has an OnAlloc to call");
    }
    const sym = this.lookupWritten(initializer.parentType, initializer.range);
    const named = sym?.kind === "class" ? this.resolveType(initializer.parentType) : undefined;
    if (!named || !typeEquals(named, parent)) {
      throw semanticError("vela.sem.baseInitializer",
        `OnAlloc initializer names '${initializer.parentType.name}'; the direct parent class '${parentText}' must be initialized here`, initializer.range,
        `write : ${parentText}(...)`);
    }
    const { names, types } = this.onAllocParams(parent.key);
    this.checkCallArguments(initializer.parentType.name, names, types, initializer.args, initializer.range, this.effectiveOnAlloc(parent.key)?.onAlloc);
  }

  // --------------------------------------------------------------- statements

  private checkStmt(stmt: StmtNode): void {
    if ((stmt.kind === "ExprStmt" || stmt.kind === "Assignment") && this.holdsParseError(stmt.range)) {
      // The compiler stops at the parse error: what the fragment around it fails on is a cascade of that error.
      // It is still resolved, for the editor's references.
      this.muted = true;
      try {
        this.attempt(() => this.checkStmtKind(stmt));
      } finally {
        this.muted = false;
      }
      return;
    }
    this.checkStmtKind(stmt);
  }

  private holdsParseError(range: VelaRange): boolean {
    return this.parse.diagnostics.some((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error
      && diagnostic.range.start.offset >= range.start.offset && diagnostic.range.start.offset < range.end.offset);
  }

  private checkStmtKind(stmt: StmtNode): void {
    switch (stmt.kind) {
      case "VarDecl":
        this.checkLocalVar(stmt);
        return;
      case "Assignment":
        this.checkAssignment(stmt);
        return;
      case "ReturnStmt":
        this.checkReturn(stmt);
        return;
      case "IfStmt":
        this.attempt(() => this.checkCondition(stmt.condition));
        this.checkScoped(stmt.thenBody);
        this.checkScoped(stmt.elseBody);
        return;
      case "ForStmt":
        this.pushScope();
        try {
          if (stmt.init) this.attempt(() => this.checkStmt(stmt.init!));
          if (stmt.condition) this.attempt(() => this.checkCondition(stmt.condition!));
          if (stmt.update) this.attempt(() => this.checkStmt(stmt.update!));
          for (const inner of stmt.body) this.attempt(() => this.checkStmt(inner));
        } finally {
          this.popScope();
        }
        return;
      case "WhileStmt":
        this.attempt(() => this.checkCondition(stmt.condition));
        this.checkScoped(stmt.body);
        return;
      case "BlockStmt":
        this.checkScoped(stmt.body);
        return;
      case "ExprStmt":
        this.warnUnusedValue(stmt.expr, this.checkExpr(stmt.expr));
        return;
      case "AsmBlock":
        this.checkAsmBlock(stmt);
        return;
    }
  }

  private checkScoped(statements: StmtNode[]): void {
    this.pushScope();
    try {
      for (const statement of statements) this.attempt(() => this.checkStmt(statement));
    } finally {
      this.popScope();
    }
  }

  private checkCondition(expr: ExprNode): void {
    this.requireB8(expr, this.checkExpr(expr));
  }

  private checkLocalVar(stmt: VarDeclNode): void {
    let type: VelaType = UNKNOWN;
    let origin: string | undefined;
    try {
      if (this.currentClass !== undefined && stmt.name === IMPLICIT_RECEIVER_NAME) {
        throw semanticError("vela.sem.reservedReceiverName", "local variable name 'self' is reserved for the current object", stmt.nameRange,
          "rename the local; 'self' is the implicit receiver inside class methods");
      }
      this.rejectUnsupportedReceiverName(stmt.name, "local variable", stmt.nameRange);
      type = this.resolveType(stmt.typeExpr);
      this.checkStorage(type, `local variable '${stmt.name}'`, stmt.nameRange, "local");
      if (stmt.initializer) {
        this.checkConversion(type, stmt.initializer, "init");
        this.rejectTemporaryAddress("stores", stmt.initializer);
        origin = this.localAddress(stmt.initializer);
      } else if (type.kind === "ref") {
        throw semanticError("vela.sem.refInitializer", `a ${typeToString(type)} variable needs an initializer`, stmt.nameRange,
          "a Ref is never null; initialize it, for example with x.Reference()");
      }
    } catch (error) {
      // The local is declared even when its declaration failed, so its uses are not reported again.
      this.attempt(() => this.declareLocal(stmt, type, origin));
      throw error;
    }
    this.declareLocal(stmt, type, origin);
  }

  private declareLocal(stmt: VarDeclNode, type: VelaType, origin: string | undefined): void {
    if (stmt.name === UNSUPPORTED_RECEIVER_NAME || (this.currentClass !== undefined && stmt.name === IMPLICIT_RECEIVER_NAME)) {
      return;
    }
    const previous = this.scope.symbols.get(stmt.name);
    if (previous) {
      throw semanticError("vela.sem.duplicateLocal", `duplicate local declaration '${stmt.name}'`, stmt.nameRange, `'${stmt.name}' is already declared in this scope`,
        { related: [{ message: "previous declaration in this scope", range: previous.editor?.selectionRange ?? stmt.nameRange }] });
    }
    const sym: Sym = { name: stmt.name, kind: "var", type, decl: stmt, visible: true, editor: this.localSymbol(stmt, "local", type) };
    this.scope.symbols.set(stmt.name, sym);
    if (origin !== undefined) {
      this.localAddresses.set(sym, origin);
    }
  }

  private checkAssignment(stmt: AssignmentStmtNode): void {
    const target = stmt.target;
    if (!isPlace(target)) {
      throw semanticError("vela.sem.assignmentTarget", `assignment '${stmt.op}' requires an assignable target`, target.range,
        "assign to a variable, field, pointer dereference, or indexed pointer element");
    }
    const targetType = this.checkExpr(target, true);
    if (target.kind === "FieldAccessExpr" && this.isTemporaryObject(this.objectRoot(target))) {
      throw semanticError("vela.sem.temporaryField", "cannot assign to a field of a temporary object", target.range, "store the object in a variable first");
    }
    if (stmt.op !== "=") {
      if (isObject(targetType) || targetType.kind === "typeParam") {
        throw semanticError("vela.sem.compoundObject", `operator '${stmt.op}' cannot be applied to a ${typeToString(targetType)} object`, target.range,
          "assign a whole object with '='");
      }
      if (!isNumeric(targetType)) {
        throw semanticError("vela.sem.compoundAssignment", `operator '${stmt.op}' requires a numeric target, got ${typeToString(targetType)}`, target.range,
          "compound assignment is integer and F16 arithmetic");
      }
    }
    this.checkConversion(targetType, stmt.value, "assign");
    this.rejectTemporaryAddress("stores", stmt.value);
    const origin = this.localAddress(stmt.value);
    if (origin === undefined) {
      return;
    }
    const kind = target.kind === "IdentifierExpr" ? this.refKinds.get(target) : undefined;
    if (target.kind === "IdentifierExpr" && (kind === "local" || kind === "param")) {
      const sym = this.lookupName(target.name, target.nameRange);
      if (sym) this.localAddresses.set(sym, origin);
    } else if (!this.isLocalPlace(target)) {
      throw this.danglingError("stores", origin, stmt.value);
    } else {
      // The local whose memory receives the address now holds it: `h.p = x.Pointer();`.
      const root = this.localRoot(target);
      const holder = root === undefined ? undefined : this.scope.lookup(root);
      if (holder) this.localAddresses.set(holder, origin);
    }
  }

  private checkReturn(stmt: ReturnStmtNode): void {
    const fn = this.currentFunction;
    const name = fn?.name ?? "<unknown>";
    const expected = fn ? this.signature(fn).returnType : U0;
    if (!stmt.value) {
      if (expected.kind !== "void" && expected.kind !== "unknown") {
        throw semanticError("vela.sem.returnMissingValue", `function '${name}' must return ${typeToString(expected)}`, prefixRange(stmt.range, 3),
          "return a value or change the function return type to U0");
      }
      return;
    }
    const actual = this.checkExpr(stmt.value);
    if (expected.kind === "void") {
      throw semanticError("vela.sem.returnValueInVoid", `function '${name}' returns U0 and must not return a value`, stmt.value.range,
        "use 'ret;' or change the function return type");
    }
    this.checkConversion(expected, stmt.value, "return", actual);
    this.rejectTemporaryAddress("returns", stmt.value);
    const origin = this.localAddress(stmt.value);
    if (origin !== undefined) {
      throw this.danglingError("returns", origin, stmt.value);
    }
  }

  /**
   * An expression statement whose value is thrown away: a call whose result is not U0 has its
   * return value ignored; an expression with no call or increment inside does nothing at all.
   */
  private warnUnusedValue(expr: ExprNode, type: VelaType): void {
    if (expr.kind === "CallExpr" || expr.kind === "MethodCallExpr") {
      if (type.kind !== "void") {
        this.warning("vela.sem.ignoredResult", `return value of ${callDisplay(expr)} is ignored`, expr.range,
          "store the result in a variable, or remove the call if it is not needed");
      }
    } else if (!hasSideEffect(expr)) {
      this.warning("vela.sem.noEffect", "statement has no effect", expr.range, "the expression computes a value that is never used");
    }
  }

  // -------------------------------------------------------------- expressions

  /** The type of `expr`; a use of a value whose error was reported ends the statement silently. */
  private checkExpr(expr: ExprNode, write = false): VelaType {
    const type = this.inferExpr(expr, write);
    expr.inferredType = type;
    if (this.recording && expr.range.uri === this.parse.uri) {
      this.expressionTypes.push({ range: expr.range, type });
    }
    if (type.kind === "unknown") {
      throw new Silent();
    }
    return type;
  }

  private inferExpr(expr: ExprNode, write: boolean): VelaType {
    switch (expr.kind) {
      case "IntLiteral":
        if (expr.value < 0 || expr.value > 0xFFFF) {
          throw semanticError("vela.sem.integerOutOfRange", `integer literal ${expr.value} is outside the 16-bit range`, expr.range, "use a value between 0 and 65535");
        }
        return expr.value <= 0x7FFF ? I16 : U16;
      case "FloatLiteral":
        return F16;
      case "BoolLiteral":
        return B8;
      case "StringLiteral":
        return { kind: "ptr", inner: U8 };
      case "CharLiteral": {
        const code = expr.value.codePointAt(0) ?? 0;
        if (code > 0xFF) {
          throw semanticError("vela.sem.charOutOfRange", `char literal U+${code.toString(16).toUpperCase().padStart(4, "0")} is outside the U8 range`, expr.range,
            "Char is U8; use a character with codepoint 0..255");
        }
        return U8;
      }
      case "NullLiteral":
        return NULL_PTR;
      case "IdentifierExpr":
        return this.checkIdentifier(expr, write);
      case "BinaryExpr":
        return this.checkBinary(expr);
      case "UnaryExpr":
        return this.checkUnary(expr);
      case "CallExpr":
        return this.checkCall(expr);
      case "MethodCallExpr":
        return this.checkMethodCall(expr);
      case "FieldAccessExpr":
        return this.checkFieldAccess(expr, write);
      case "IndexExpr":
        return this.checkIndex(expr);
      case "DerefExpr":
        return this.checkDeref(expr);
      case "AddressOfExpr":
        return this.checkAddressOf(expr);
      case "MultiDispatchExpr":
        return this.checkMultiDispatch(expr);
      case "MissingExpr":
        throw new Silent();
    }
  }

  private noSelfError(range: VelaRange): SemanticError {
    return semanticError("vela.sem.noSelf", "'self' is not available in a static method", range,
      "a static method has no object; use an object's methods and fields through a variable");
  }

  private checkIdentifier(expr: IdentifierExprNode, write: boolean): VelaType {
    if (expr.segments.length === 1) {
      this.rejectUnsupportedReceiverName(expr.name, "receiver", expr.nameRange);
    }
    const sym = this.lookupWritten(expr, expr.nameRange, write, expr.segmentArgs);
    if (!sym) {
      throw this.undefinedName("identifier", expr.name, expr.nameRange, this.visibleNames());
    }
    if (sym.kind === "noself") {
      throw this.noSelfError(expr.nameRange);
    }
    if (sym.kind === "module" || sym.kind === "folder") {
      throw semanticError("vela.sem.notAValue", `'${expr.name}' is a ${sym.kind}, not a value`, expr.nameRange, `reach its elements with a path: ${expr.name}::Name`);
    }
    if (sym.kind !== "var" && sym.kind !== "param") {
      throw semanticError("vela.sem.notAValue", `'${expr.name}' is a ${symbolKindName(sym)}, not a value`, expr.nameRange,
        "use variables, parameters, fields, or call functions with parentheses");
    }
    if (sym.isGlobal) {
      this.refKinds.set(expr, "global");
      return sym.decl?.kind === "VarDecl" ? this.varType(sym.decl) : sym.type;
    }
    if (sym.classKey !== undefined) {
      if (!this.accessible(sym)) {
        throw this.privateError(`field '${expr.name}' of class ${this.classDisplay(sym.classKey)}`, sym.owner!, expr.nameRange, sym);
      }
      this.refKinds.set(expr, "field");
    } else if (sym.kind === "param") {
      this.refKinds.set(expr, sym.receiver ? "self" : "param");
    } else {
      this.refKinds.set(expr, "local");
    }
    return sym.type;
  }

  private checkBinary(expr: BinaryExprNode): VelaType {
    const left = this.checkExpr(expr.left);
    const right = this.checkExpr(expr.right);
    if (expr.op === "&&" || expr.op === "||") {
      this.requireB8(expr.left, left);
      this.requireB8(expr.right, right);
      return B8;
    }
    if (["==", "!=", "<", ">", "<=", ">="].includes(expr.op)) {
      this.checkComparisonOperands(expr, left, right);
      return B8;
    }
    this.checkArithmeticOperands(expr, left, right);
    const result = this.numericCommonType(left, right, expr.left, expr.right);
    if (!result) {
      throw semanticError("vela.sem.incompatibleNumericOperands",
        `operator '${expr.op}' requires compatible numeric operands, got ${typeToString(left)} and ${typeToString(right)}`, expr.range,
        "use Cast<T>(expr) when signedness conversion is intentional");
    }
    return result;
  }

  private requireB8(expr: ExprNode, type: VelaType): void {
    if (type.kind !== "bool") {
      throw semanticError("vela.sem.condition", `condition must be B8, got ${typeToString(type)}`, expr.range, "compare the value, as in x != 0");
    }
  }

  private checkUnary(expr: UnaryExprNode): VelaType {
    const operand = this.checkExpr(expr.operand);
    if (expr.op === "!") {
      this.requireB8(expr.operand, operand);
      return B8;
    }
    if (expr.op === "post++" || expr.op === "post--") {
      const shown = expr.op.slice(-2);
      if (!isPlace(expr.operand)) {
        throw semanticError("vela.sem.incrementTarget", `operator '${shown}' requires an assignable target`, expr.operand.range,
          "use increment or decrement on variables, fields, dereferences, or indexed elements");
      }
      if (operand.kind !== "int") {
        throw semanticError("vela.sem.incrementInteger", `operator '${shown}' requires an integer target, got ${typeToString(operand)}`, expr.operand.range,
          "increment and decrement are integer-only");
      }
      return operand;
    }
    if (!isNumeric(operand)) {
      throw semanticError("vela.sem.unaryMinus", `operator '-' requires a numeric operand, got ${typeToString(operand)}`, expr.operand.range,
        "use unary '-' only with integer or F16 values");
    }
    if (expr.operand.kind === "IntLiteral") {
      const value = -expr.operand.value;
      if (!intFits(value, I16)) {
        throw semanticError("vela.sem.integerOutOfRange", `integer literal ${value} is outside the I16 range`, expr.range, "use a value between -32768 and 32767");
      }
      return I16;
    }
    return operand;
  }

  private checkIndex(expr: ExprNode & { kind: "IndexExpr" }): VelaType {
    const objType = this.checkExpr(expr.obj);
    const indexType = this.checkExpr(expr.index);
    if (objType.kind !== "ptr") {
      throw semanticError("vela.sem.indexNonPointer", `indexing requires a pointer, got ${typeToString(objType)}`, expr.obj.range, "index only Ptr<T> values");
    }
    if (objType.inner.kind === "void") {
      throw semanticError("vela.sem.indexVoidPointer", "cannot index Ptr<U0>", expr.obj.range, "cast the pointer to Ptr<T> with a concrete element type first");
    }
    if (objType.inner.kind === "interface") {
      throw semanticError("vela.sem.indexTypePointer", `cannot index ${typeToString(objType)}: a type has no size`, expr.obj.range,
        "reach the object with p.Method(), or index a Ptr to a class");
    }
    if (indexType.kind !== "int") {
      throw semanticError("vela.sem.pointerIndexType", `pointer index must be an integer, got ${typeToString(indexType)}`, expr.index.range, "use an integer element index");
    }
    return objType.inner.kind === "self" ? this.selfClass() ?? UNKNOWN : objType.inner;
  }

  private checkDeref(expr: ExprNode & { kind: "DerefExpr" }): VelaType {
    const operand = this.checkExpr(expr.operand);
    if (operand.kind !== "ptr") {
      throw semanticError("vela.sem.derefNonPointer", `dereference requires a pointer, got ${typeToString(operand)}`, expr.operand.range, "use '*' only on Ptr<T> values");
    }
    if (operand.inner.kind === "void") {
      throw semanticError("vela.sem.derefVoidPointer", "cannot dereference Ptr<U0>", expr.operand.range, "cast the pointer to Ptr<T> with a concrete element type first");
    }
    if ((isObject(operand.inner) && !this.substituted()) || operand.inner.kind === "self") {
      const text = exprText(expr.operand) ?? "p";
      throw semanticError("vela.sem.derefObject", `cannot dereference a pointer to an object with *; use ${text}.x or ${text}[0]`, expr.range,
        "'.' reaches the fields and methods of the object a Ptr points to");
    }
    return operand.inner;
  }

  private checkAddressOf(expr: ExprNode & { kind: "AddressOfExpr" }): VelaType {
    const operand = expr.operand;
    const operandType = this.checkExpr(operand);
    if (isObject(operandType) && !this.substituted()) {
      const text = exprText(operand) ?? "t";
      throw semanticError("vela.sem.addressOfObject", `cannot take the address of an object with &; use ${text}.Pointer()`, expr.range,
        "Pointer() and Reference() give the address of an object");
    }
    if (operand.kind === "IdentifierExpr") {
      const kind = this.refKinds.get(operand);
      if (kind === "local" || kind === "param" || kind === "self") {
        throw semanticError("vela.sem.addressOfLocal",
          `cannot take address of local or parameter '${operand.name}'; only globals, fields, dereferences and indexed pointers are addressable`, expr.range);
      }
    } else if (!(operand.kind === "DerefExpr" || operand.kind === "FieldAccessExpr" || operand.kind === "IndexExpr")
      || (operand.kind === "FieldAccessExpr" && this.isTemporaryObject(this.objectRoot(operand)))) {
      throw semanticError("vela.sem.addressOfExpression", "address-of requires an addressable expression", expr.range);
    }
    return { kind: "ptr", inner: unspelled(operandType) };
  }

  private selfClass(): ClassType | undefined {
    return this.currentClass !== undefined ? this.classTypes.get(this.currentClass) : undefined;
  }

  /**
   * `_member_owner`: the class or `type` whose members `.` reaches on `recv`, and the receiver's
   * static class. `.` reaches the members of an object, through a Ptr or Ref too; on a bounded
   * type parameter it reaches the members of the bound.
   */
  private memberOwner(recv: VelaType, obj: ExprNode, what: "fields" | "methods", expr: MethodCallExprNode | ExprNode, memberRange: VelaRange):
    { owner: ClassType | InterfaceType; receiver: VelaType } {
    const inner = recv.kind === "ptr" || recv.kind === "ref" ? recv.inner : recv;
    if (inner.kind === "self") {
      return { owner: this.selfClass() ?? silent(), receiver: SELF };
    }
    if (inner.kind === "class" || inner.kind === "interface") {
      return { owner: inner, receiver: inner };
    }
    if (inner.kind === "typeParam") {
      if (!inner.bound) {
        throw semanticError("vela.sem.unboundedMember", `${inner.name} has no members; add a bound such as <${inner.name} : Shape>`, obj.range,
          "a bound names the class or type whose members the parameter offers");
      }
      return { owner: inner.bound, receiver: inner };
    }
    if (inner.kind === "unknown") {
      throw new Silent();
    }
    const box = BOX_CLASS_HINT[typeToString(inner)];
    if (box && (inner.kind === "int" || inner.kind === "float" || inner.kind === "bool")) {
      let hint: string | undefined;
      if (expr.kind === "MethodCallExpr" && (expr.method === "Pointer" || expr.method === "Reference") && recv === inner) {
        hint = `take its address with &${exprText(obj) ?? "x"}`;
      }
      throw semanticError("vela.sem.primitiveMethod", `primitive type '${typeToString(inner)}' has no ${what}; use ${box}`, memberRange,
        hint ?? `import ${box} and store the value in an object of that class`);
    }
    const subject = what === "methods" ? "method call" : "field access";
    throw semanticError(what === "methods" ? "vela.sem.methodNonClass" : "vela.sem.fieldNonClass", `${subject} requires a class instance, got ${typeToString(recv)}`,
      obj.range, `use ${what} only on objects, and on Ptr or Ref values of a class`);
  }

  private checkFieldAccess(expr: ExprNode & { kind: "FieldAccessExpr" }, write: boolean): VelaType {
    this.rejectModuleMemberAccess(expr.obj, expr.fieldName);
    const recv = this.checkExpr(expr.obj);
    const { owner } = this.memberOwner(recv, expr.obj, "fields", expr, expr.fieldRange);
    const range = expr.fieldRange;
    const info = owner.kind === "class" ? this.findField(owner, expr.fieldName) : undefined;
    if (!info) {
      const member = owner.kind === "class" ? this.staticMember(owner, expr.fieldName) : undefined;
      if (member?.kind === "var") {
        throw semanticError("vela.sem.staticThroughObject", `${expr.fieldName} is static; use it as ${this.classDisplay(member.classKey!)}::${expr.fieldName}`, range,
          "a static field belongs to the class, not to an object");
      }
      const candidates = owner.kind === "class" ? this.classFields(owner).map((field) => field.name) : [];
      throw this.undefinedName("field", expr.fieldName, range, candidates, `type '${owner.name}'`);
    }
    const ns = this.namespaceOf(info.owner);
    if (!fieldIsPublic(info.decl) && !this.seesPrivatesOf(ns)) {
      throw this.privateError(`field '${info.name}' of class ${this.classDisplay(info.owner)}`, ns, range, this.editorOf(info.decl));
    }
    const editor = this.editorOf(info.decl);
    if (editor) {
      this.addReference(editor, expr.fieldName, range, write);
    }
    return info.type;
  }

  private checkMethodCall(expr: MethodCallExprNode): VelaType {
    this.rejectModuleMemberAccess(expr.obj, `${expr.method}()`);
    const recv = this.checkExpr(expr.obj);
    const { owner, receiver } = this.memberOwner(recv, expr.obj, "methods", expr, expr.methodRange);
    const range = expr.methodRange;
    const method = this.findMethod(owner, expr.method);
    if (!method) {
      const member = owner.kind === "class" ? this.staticMember(owner, expr.method) : undefined;
      if (member?.kind === "func") {
        throw semanticError("vela.sem.staticThroughObject", `${expr.method} is static; call it as ${this.classDisplay(member.classKey!)}::${expr.method}()`, range,
          "a static method has no object");
      }
      throw this.undefinedName("method", expr.method, range, this.methods(owner).map((candidate) => candidate.name), `type '${owner.name}'`);
    }
    this.checkMethodAccess(method, range);
    const editor = this.editorOf(method);
    if (editor) {
      this.addReference(editor, expr.method, range);
      this.addCallEdge(editor, range);
    }
    const signature = this.signature(method);
    this.checkCallArguments(`${owner.name}.${expr.method}`, method.params.map((param) => param.name), signature.params, expr.args, expr.range, method);
    this.methodCallOwners.set(expr, owner.key);
    return substituteSelf(signature.returnType, receiver);
  }

  private checkMultiDispatch(expr: MultiDispatchExprNode): VelaType {
    const targets: (ClassType | InterfaceType)[] = [];
    for (const target of expr.targets) {
      const type = this.checkExpr(target);
      let inner: VelaType | undefined = type.kind === "ptr" || type.kind === "ref" ? type.inner : type;
      if (inner.kind === "self") {
        inner = this.selfClass();
      }
      if (inner?.kind !== "class" && inner?.kind !== "interface") {
        throw semanticError("vela.sem.multiDispatchTarget", `multi-dispatch target must be a class instance, got ${typeToString(type)}`, target.range,
          "use {a, b}.method(...) only with objects, and Ptr or Ref values of a class");
      }
      this.ensureAncestry(inner);
      targets.push(inner);
    }
    const owner = this.dispatchOwner(targets, expr.method);
    if (!owner) {
      const names = [...new Set(targets.map((type) => type.name))];
      const listed = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}` : names[0]!;
      throw semanticError("vela.sem.multiDispatchOwner", `multi-dispatch targets ${listed} have no common ancestor other than Storeable with a method '${expr.method}'`,
        expr.range, "the targets must share a class or type ancestor that declares or inherits the method");
    }
    const method = this.findMethod(owner, expr.method)!;
    this.checkMethodAccess(method, expr.range);
    // The call runs each target's own implementation: navigation reaches every one of them.
    const implementations = new Set(targets.map((target) => this.findMethod(target, expr.method) ?? method));
    for (const implementation of implementations) {
      const editor = this.editorOf(implementation);
      if (editor) {
        this.addReference(editor, expr.method, expr.methodRange);
        this.addCallEdge(editor, expr.methodRange);
      }
    }
    const signature = this.signature(method);
    if (signature.returnType.kind !== "void") {
      throw semanticError("vela.sem.multiDispatchReturn", `multi-dispatch method '${owner.name}.${expr.method}' must return U0, got ${typeToString(signature.returnType)}`,
        expr.range, "a multi-dispatch call discards results, so its method shall return U0");
    }
    this.checkCallArguments(`${owner.name}.${expr.method}`, method.params.map((param) => param.name), signature.params, expr.args, expr.range, method);
    // Each target owns the object it receives: only a copyable class can give one to each.
    for (const arg of expr.args) {
      const type = signature.params[this.paramIndexes.get(arg)!]!;
      if (type.kind === "class" && this.isDestructible(type)) {
        const name = typeToString(type);
        throw semanticError("vela.sem.multiDispatchCopy", `cannot pass a ${name} object to several targets: ${name} is not copyable`, arg.value.range,
          `pass a Ref<${name}> or a Ptr<${name}>, or call each target separately`);
      }
    }
    return U0;
  }

  /** The nearest ancestor shared by every target, other than Storeable, that has `method`. */
  private dispatchOwner(targets: (ClassType | InterfaceType)[], method: string): ClassType | InterfaceType | undefined {
    const shared = targets.length > 1
      ? targets.slice(1).map((type) => new Set(this.ancestors(type).map((ancestor) => ancestor.key)))
      : undefined;
    for (const candidate of this.ancestors(targets[0]!)) {
      if (candidate.key === STOREABLE_KEY || (shared && !shared.every((keys) => keys.has(candidate.key)))) {
        continue;
      }
      if (this.findMethod(candidate, method)) {
        return candidate;
      }
    }
    return undefined;
  }

  // -------------------------------------------------------------------- calls

  private checkCall(expr: CallExprNode): VelaType {
    expr.inferredTypeArgs = undefined;
    try {
      const type = this.checkCallTarget(expr);
      expr.inferredTypeArgs = this.typeValues.get(expr);
      return type;
    } catch (error) {
      // A call that cannot be checked still reports its arguments' own errors; an instance
      // keeps only its first error, the one the compiler reports.
      if (!this.instanceErrors) {
        for (const arg of expr.args.filter((candidate) => candidate.value.inferredType === undefined)) {
          this.attempt(() => void this.checkExpr(arg.value));
        }
      }
      throw error;
    }
  }

  private checkCallTarget(expr: CallExprNode): VelaType {
    const callee = expr.callee;
    if (callee.segments.length === 1) {
      this.rejectUnsupportedReceiverName(callee.name, "function", callee.nameRange);
    }
    const sym = this.lookupWritten(callee, callee.nameRange, false, callee.segmentArgs);
    if (!sym) {
      throw this.undefinedName("function", callee.name, callee.nameRange, this.visibleNames(["func"]));
    }
    if (sym.kind === "noself") {
      throw this.noSelfError(callee.nameRange);
    }
    if (sym.kind !== "func" || sym.decl?.kind !== "FunctionDecl") {
      throw semanticError("vela.sem.notFunction", `'${callee.name}' is a ${symbolKindName(sym)}, not a function`, callee.nameRange);
    }
    const fn = sym.decl;
    if (sym.editor) {
      this.addCallEdge(sym.editor, callee.nameRange);
    }
    const key = this.keys.get(fn) ?? "";
    if (INTRINSICS.includes(key) && fn.tags.includes("intrinsic")) {
      this.intrinsicCalls.set(expr, key);
      return this.checkIntrinsic(expr, key);
    }
    if (fn.genericParams.length > 0 && this.templates.has(key)) {
      return this.checkGenericCall(expr, fn, key);
    }
    if (expr.typeArgs.length > 0) {
      checkTypeArgCount(callee.name, 0, expr.typeArgs.length, callee.nameRange);
    }
    const signature = this.signature(fn);
    this.checkCallArguments(callee.name, fn.params.map((param) => param.name), signature.params, expr.args, expr.range, fn);
    return signature.returnType;
  }

  /** A generic function call: explicit type arguments first, the others inferred from the arguments. */
  private checkGenericCall(expr: CallExprNode, fn: FunctionDeclNode, key: string): VelaType {
    const name = expr.callee.name;
    const params = fn.genericParams;
    if (expr.typeArgs.length > params.length) {
      checkTypeArgCount(name, params.length, expr.typeArgs.length, expr.callee.nameRange);
    }
    const explicit = expr.typeArgs.map((texpr) => this.typeArgument(texpr));
    this.matchArguments(name, fn.params.map((param) => param.name), expr.args, expr.range, fn);
    const argTypes = expr.args.map((arg) => this.checkExpr(arg.value));
    let args: VelaType[];
    if (explicit.length < params.length) {
      const identity = this.instances.get(key) ?? silent();
      const templateParams = this.signature(identity.decl as FunctionDeclNode).params;
      const bindings = new Map<string, VelaType>(params.slice(0, explicit.length).map((param, index) => [param.name, explicit[index]!]));
      const literals: [VelaType, VelaType][] = [];
      expr.args.forEach((arg, index) => {
        const expected = templateParams[this.paramIndexes.get(arg)!]!;
        if (intLiteralValue(arg.value) !== undefined && expected.kind === "typeParam") {
          literals.push([expected, argTypes[index]!]);
        } else {
          this.unify(expected, argTypes[index]!, bindings, fn, key, arg.value);
        }
      });
      // An integer literal takes the type the other arguments give, else its own.
      for (const [expected, type] of literals) {
        if (expected.kind === "typeParam" && expected.owner === key && !bindings.has(expected.name)) {
          bindings.set(expected.name, type);
        }
      }
      const missing = params.find((param) => !bindings.has(param.name));
      if (missing) {
        throw semanticError("vela.sem.inference", `cannot infer type argument ${missing.name} of ${fn.name}`, expr.range,
          `write the type arguments, as in ${name}<...>(...)`);
      }
      args = params.map((param) => bindings.get(param.name)!);
    } else {
      args = explicit;
    }
    const instance = this.instantiate(key, args, expr.range);
    const signature = this.signature(instance.decl as FunctionDeclNode);
    this.checkArgumentValues(name, signature.params, expr.args, argTypes);
    this.typeValues.set(expr, args);
    return signature.returnType;
  }

  private unify(expected: VelaType, actual: VelaType, bindings: Map<string, VelaType>, fn: FunctionDeclNode, key: string, expr: ExprNode): void {
    if (expected.kind === "typeParam" && expected.owner === key) {
      const value: VelaType = actual.kind === "ref" ? { kind: "ptr", inner: actual.inner } : actual;
      const known = bindings.get(expected.name);
      if (!known || typeEquals(known, value) || this.typesCompat(known, value)) {
        if (!known) bindings.set(expected.name, value);
        return;
      }
      if (this.typesCompat(value, known)) {
        bindings.set(expected.name, value);
        return;
      }
      throw semanticError("vela.sem.inference", `cannot infer type argument ${expected.name} of ${fn.name}: got ${typeToString(known)} and ${typeToString(value)}`,
        expr.range, `write the type arguments, as in ${fn.name}<${typeToString(known)}>(...)`);
    }
    if ((expected.kind === "ptr" || expected.kind === "ref") && (actual.kind === "ptr" || actual.kind === "ref")) {
      this.unify(expected.inner, actual.inner, bindings, fn, key, expr);
    } else if (expected.kind === "class" && actual.kind === "class" && expected.template !== undefined && expected.template === actual.template) {
      expected.args.forEach((inner, index) => this.unify(inner, actual.args[index]!, bindings, fn, key, expr));
    }
  }

  /** One rule for every call: positional, then named, arguments; checked in source order. */
  private checkCallArguments(display: string, names: string[], types: VelaType[], args: ArgumentNode[], range: VelaRange, fn?: FunctionDeclNode): void {
    this.matchArguments(display, names, args, range, fn);
    const argTypes = args.map((arg) => this.checkExpr(arg.value));
    this.checkArgumentValues(display, types, args, argTypes);
  }

  /** Bind each argument to a parameter; a named one is a reference to the parameter of `fn`. */
  private matchArguments(display: string, names: string[], args: ArgumentNode[], range: VelaRange, fn?: FunctionDeclNode): void {
    const bound = new Set<number>();
    let named = false;
    let positional = 0;
    for (const arg of args) {
      let index: number;
      if (arg.name === undefined) {
        if (named) {
          throw semanticError("vela.sem.positionalAfterNamed", "positional argument after a named argument", arg.value.range, "write the positional arguments first");
        }
        if (positional >= names.length) {
          throw arityError(display, names.length, args.length, range);
        }
        index = positional;
        positional += 1;
      } else {
        named = true;
        index = names.indexOf(arg.name);
        if (index < 0) {
          throw semanticError("vela.sem.unknownParameter", `${display} has no parameter named '${arg.name}'`, arg.nameRange ?? arg.range,
            didYouMean(arg.name, names) ?? (names.length ? `its parameters are ${names.join(", ")}` : `${display} takes no arguments`));
        }
      }
      if (bound.has(index)) {
        throw semanticError("vela.sem.repeatedParameter", `parameter '${names[index]}' of ${display} is given more than once`, arg.range, "pass each parameter once");
      }
      bound.add(index);
      this.paramIndexes.set(arg, index);
      const param = fn?.params[index];
      if (param && arg.name !== undefined && arg.nameRange) {
        this.addReference({ id: localId(param.nameRange.uri, fn!.name, "param", param.name, param.nameRange.start.offset) }, arg.name, arg.nameRange);
      }
    }
    const missing = names.filter((_, index) => !bound.has(index));
    if (missing.length > 0) {
      throw arityError(display, names.length, args.length, range, missing);
    }
  }

  private checkArgumentValues(display: string, types: VelaType[], args: ArgumentNode[], argTypes: VelaType[]): void {
    args.forEach((arg, index) => {
      const paramIndex = this.paramIndexes.get(arg)!;
      // A named argument is reported by its name, a positional one by its position.
      const label = arg.name !== undefined ? `'${arg.name}'` : String(paramIndex + 1);
      this.checkConversion(types[paramIndex]!, arg.value, "argument", argTypes[index], label, display);
    });
  }

  // --------------------------------------------------------------- intrinsics

  private checkIntrinsic(expr: CallExprNode, key: string): VelaType {
    const name = expr.callee.name;
    const range = expr.callee.nameRange;
    if (key === SIZEOF_KEY) {
      if (expr.args.length > 0) {
        const written = exprText(expr.args[0]!.value) ?? "T";
        throw semanticError("vela.sem.sizeOfArguments", `SizeOf takes no arguments; write SizeOf<${written}>()`, expr.range, "the type goes between < and >");
      }
      checkTypeArgCount(name, 1, expr.typeArgs.length, range);
      this.typeValues.set(expr, [this.typeArgument(expr.typeArgs[0]!)]);
      return I16;
    }
    if (key === INIT_KEY) {
      checkTypeArgCount(name, 1, expr.typeArgs.length, range);
      const type = this.resolveType(expr.typeArgs[0]);
      const target = type.kind === "ptr" ? type.inner : type;
      if (target.kind === "typeParam") {
        throw semanticError("vela.sem.initTypeParameter", `Init needs a concrete class; '${target.name}' is a type parameter`, expr.range,
          "take the object as a parameter, or construct it where the class is known");
      }
      if (target.kind !== "class") {
        throw semanticError("vela.sem.initNonClass", `Init creates objects of a class; '${typeToString(type)}' is not a class`, expr.range,
          "write Init<P>(...) for an object, Init<Ptr<P>>(...) for one on the heap");
      }
      this.ensureAncestry(target);
      const { names, types } = this.onAllocParams(target.key);
      const onAlloc = this.effectiveOnAlloc(target.key)?.onAlloc;
      const editor = onAlloc ? this.editorOf(onAlloc) : undefined;
      if (editor) {
        this.addCallEdge(editor, range);
      }
      this.checkCallArguments(`Init<${typeToString(type)}>`, names, types, expr.args, expr.range, onAlloc);
      this.typeValues.set(expr, [type]);
      return type;
    }
    if (key === CAST_KEY) {
      if (expr.typeArgs.length === 0) {
        throw semanticError("vela.sem.castTypeArgument", "Cast needs a type argument, as in Cast<I16>(x)", expr.range);
      }
      if (expr.typeArgs.length > 2) {
        checkTypeArgCount(name, 2, expr.typeArgs.length, range);
      }
      const target = this.resolveType(expr.typeArgs[0]);
      this.matchArguments(name, ["value"], expr.args, expr.range);
      const value = expr.args[0]!.value;
      let source = this.checkExpr(value);
      if (expr.typeArgs.length === 2) {
        const declared = this.typeArgument(expr.typeArgs[1]!);
        this.checkArgumentValues(name, [declared], expr.args, [source]);
        source = declared;
      }
      this.checkCast(source, target, value, expr);
      this.typeValues.set(expr, [target, source]);
      return target;
    }
    if (key === FREE_KEY) {
      if (expr.typeArgs.length > 1) {
        checkTypeArgCount(name, 1, expr.typeArgs.length, range);
      }
      this.matchArguments(name, ["pointer"], expr.args, expr.range);
      const value = expr.args[0]!.value;
      const actual = this.checkExpr(value);
      if (isObject(actual) || actual.kind === "typeParam") {
        throw semanticError("vela.sem.freeObject",
          `Free releases heap memory through a pointer; '${exprText(value) ?? "the object"}' is destroyed at the end of its scope`, value.range,
          "objects in variables need no Free; free what Init<Ptr<T>> or Malloc returned");
      }
      let pointee: VelaType;
      if (expr.typeArgs.length > 0) {
        pointee = this.typeArgument(expr.typeArgs[0]!, true);
        this.checkArgumentValues(name, [{ kind: "ptr", inner: pointee }], expr.args, [actual]);
      } else if (actual.kind === "ptr" || actual.kind === "ref") {
        pointee = actual.inner;
      } else {
        throw semanticError("vela.sem.freeNonPointer", `Free expects a pointer, got ${typeToString(actual)}`, value.range,
          "only values returned by Malloc, Init<Ptr<T>>, null, or pointer expressions can be freed");
      }
      this.rejectTemporaryAddress("frees", value);
      const origin = this.localAddress(value);
      if (origin !== undefined) {
        throw this.danglingError("frees", origin, value);
      }
      if (pointee.kind === "class") {
        // Free destroys the object: each OnFree of its class chain runs.
        this.ensureAncestry(pointee);
        for (const current of this.classChain(pointee)) {
          const onFree = this.classDecls.get(current.key)?.onFree;
          const editor = onFree ? this.editorOf(onFree) : undefined;
          if (editor) {
            this.addCallEdge(editor, range);
          }
        }
      }
      this.typeValues.set(expr, [pointee]);
      return U0;
    }
    if (expr.typeArgs.length > 1) {
      checkTypeArgCount(name, 1, expr.typeArgs.length, range);
    }
    this.matchArguments(name, ["value"], expr.args, expr.range);
    const value = expr.args[0]!.value;
    let actual = this.checkExpr(value);
    if (expr.typeArgs.length > 0) {
      const declared = this.typeArgument(expr.typeArgs[0]!);
      this.checkArgumentValues(name, [declared], expr.args, [actual]);
      actual = declared;
    }
    if (actual.kind === "void") {
      throw semanticError("vela.sem.printVoid", "Print expects a value, got U0", value.range, "the call returns nothing to print");
    }
    if (actual.kind === "class" && actual.key !== STRING_KEY) {
      throw semanticError("vela.sem.printObject",
        `Print cannot print a ${typeToString(actual)} object; pass a String, for example from a method that returns one`, value.range,
        "Print records primitives, Ptr and Ref values, and the text of a String");
    }
    this.typeValues.set(expr, [actual]);
    return U0;
  }

  private checkCast(source: VelaType, target: VelaType, value: ExprNode, expr: CallExprNode): void {
    if (hasTypeParams(source) || hasTypeParams(target)) {
      return;
    }
    let error: string | undefined;
    let hint = "use Cast<T>(expr) between numbers, pointers and references";
    if (isObject(source) || isObject(target)) {
      error = `cannot cast ${typeToString(source)} to ${typeToString(target)}`;
      hint = "objects are not converted; cast a Ptr or Ref to the object";
    } else if (source.kind === "void" || target.kind === "void") {
      error = `cannot cast ${typeToString(source)} to ${typeToString(target)}`;
    } else if (target.kind === "bool" && source.kind !== "bool") {
      error = `cannot cast ${typeToString(source)} to B8`;
      hint = `compare instead: ${exprText(value) ?? "x"} != 0`;
    } else if (isFloat(source) !== isFloat(target)) {
      error = `cannot cast ${typeToString(source)} to ${typeToString(target)}`;
      hint = "integer and pointer conversions to or from F16 are not supported by the CPU backend";
    }
    if (error !== undefined) {
      throw semanticError("vela.sem.invalidCast", error, expr.range, hint);
    }
  }

  // -------------------------------------------------------------- conversions

  /** A call result: an object that only this expression owns, so it moves. */
  private isTemporary(expr: ExprNode): boolean {
    return expr.kind === "CallExpr" || expr.kind === "MethodCallExpr" || expr.kind === "MultiDispatchExpr";
  }

  /** A call result that is an object by value, gone when its statement ends. */
  private isTemporaryObject(expr: ExprNode): boolean {
    return this.isTemporary(expr) && expr.inferredType !== undefined && isObject(expr.inferredType);
  }

  /**
   * Whether a concrete instance is being checked: its body passed with opaque type parameters,
   * so a rule a type argument breaks there is reported only when it is an instantiation error.
   */
  private substituted(): boolean {
    return this.currentInstance !== undefined && !this.currentInstance.abstract;
  }

  /**
   * `_check_conversion`: `expr` initialises, is assigned to, returned as or passed as a `target`
   * value. Objects are copied only between the same class, and only when copyable; a temporary,
   * and `ret` of a local or a by-value parameter, move instead. A non-object value becomes an
   * object by autoboxing.
   */
  private checkConversion(target: VelaType, expr: ExprNode, context: "init" | "assign" | "return" | "argument",
    actualType?: VelaType, argument = "", callee = ""): void {
    const actual = actualType ?? this.checkExpr(expr);
    if (target.kind === "unknown") {
      return;
    }
    const mismatch = (suffix = "", hint?: string, extra?: DiagnosticExtra): SemanticError => {
      const source = mismatchSourceName(target, actual);
      return semanticError(MISMATCH_CODES[context], this.mismatchMessage(context, target, source, argument, callee) + suffix, expr.range,
        hint ?? conversionHint(target, actual, expr), extra);
    };
    const targetObject = isObject(target) || target.kind === "typeParam";
    const actualObject = isObject(actual) || actual.kind === "typeParam";
    if (targetObject) {
      if (typeEquals(actual, target)) {
        const kind = expr.kind === "IdentifierExpr" ? this.refKinds.get(expr) : undefined;
        const movable = context === "return" && (kind === "local" || kind === "param");
        if (!this.isTemporary(expr) && !movable) {
          this.requireCopyable(target, expr);
        }
        return;
      }
      if (target.kind === "class" && actual.kind === "class") {
        const text = exprText(expr);
        const use = text ? `; use ${text}.Reference() or ${text}.Pointer()` : "";
        throw mismatch(`: objects are copied only between the same class${use}`,
          `a Ref<${typeToString(target)}> or Ptr<${typeToString(target)}> refers to the object without copying it`);
      }
      if (target.kind === "class" && !actualObject && this.autoboxes(target, actual, expr)) {
        return;
      }
      throw mismatch();
    }
    if (actualObject || !this.argumentCompatible(target, actual, expr)) {
      // The editor offers Cast<T>(...) for a conversion Cast performs.
      const castable = !actualObject && [target, actual].every((type) => type.kind === "int" || type.kind === "ptr" || type.kind === "ref");
      throw mismatch("", undefined, castable && !hasTypeParams(target) ? { castTarget: typeToString(target) } : undefined);
    }
  }

  private mismatchMessage(context: string, target: VelaType, source: string, argument: string, callee: string): string {
    if (context === "init") {
      return `cannot initialise ${typeToString(target)} from ${source}`;
    }
    if (context === "assign") {
      return `cannot assign ${source} to ${typeToString(target)}`;
    }
    if (context === "return") {
      return `function '${this.currentFunction?.name ?? "<unknown>"}' returns ${typeToString(target)}, got ${source}`;
    }
    return `argument ${argument} of ${callee} expects ${typeToString(target)}, got ${source}`;
  }

  /** A value becomes an object of `type` when its effective OnAlloc takes exactly that one value. */
  private autoboxes(type: ClassType, actual: VelaType, expr: ExprNode): boolean {
    this.classHeader(type.key);
    const { types } = this.onAllocParams(type.key);
    return types.length === 1 && !isObject(types[0]!) && this.argumentCompatible(types[0]!, actual, expr);
  }

  private requireCopyable(type: VelaType, expr: ExprNode): void {
    if (type.kind !== "class" || !this.isDestructible(type)) {
      return;
    }
    const instance = this.currentInstance;
    if (instance && !instance.abstract) {
      const template = this.templates.get(instance.template)!.decl;
      template.genericParams.forEach((param, index) => {
        const arg = instance.args[index]!;
        if (!typeEquals(arg, type)) {
          return;
        }
        const fn = this.currentFunction;
        const where = instance.decl.kind === "FunctionDecl" || !fn ? template.name : `${template.name}.${fn.name}`;
        const use = instance.args.map((candidate) => typeEquals(candidate, type) ? `Ptr<${typeToString(candidate)}>` : typeToString(candidate)).join(", ");
        throw semanticError("vela.sem.notCopyable",
          `${instance.display} cannot be instantiated: ${where} copies a ${param.name} and ${typeToString(type)} is not copyable; use ${template.name}<${use}>`,
          instance.site ?? expr.range, "a Ptr shares the object instead of copying it", undefined, true);
      });
    }
    const text = exprText(expr) ?? "x";
    throw semanticError("vela.sem.notCopyable",
      `cannot copy ${typeToString(type)}: ${this.notCopyableReason(type)}; share it with ${text}.Reference() or ${text}.Pointer()`, expr.range,
      "a temporary, such as a call result, moves instead of copying");
  }

  private typesCompat(target: VelaType, source: VelaType): boolean {
    this.ensureAncestry(source);
    return typesCompatible(target, source, this.selfClass());
  }

  private argumentCompatible(expected: VelaType, actual: VelaType, expr: ExprNode | undefined): boolean {
    const literal = expr ? intLiteralValue(expr) : undefined;
    if (expected.kind === "int" && actual.kind === "int" && literal !== undefined) {
      return intFits(literal, expected);
    }
    if (this.typesCompat(expected, actual)) {
      return true;
    }
    // The `null` literal itself converts to every pointer.
    return expr?.kind === "NullLiteral" && expected.kind === "ptr";
  }

  // ----------------------------------------------------------- local addresses

  /**
   * The local variable whose memory `expr` points into; undefined if it does not.
   *
   * `expr` is a Ptr or Ref, or an object that holds one in a field: a local marked by an
   * assignment to its fields, a field of such a local, or `Init<C>(...)` given such an argument.
   */
  private localAddress(expr: ExprNode): string | undefined {
    if (expr.kind === "AddressOfExpr") {
      return this.localRoot(expr.operand);
    }
    if (expr.kind === "IdentifierExpr" && expr.segments.length === 1) {
      const sym = this.scope.lookup(expr.name);
      return sym ? this.localAddresses.get(sym) : undefined;
    }
    if (expr.kind === "FieldAccessExpr" && expr.inferredType !== undefined
      && (isObject(expr.inferredType) || expr.inferredType.kind === "ptr" || expr.inferredType.kind === "ref")) {
      const root = this.objectRoot(expr);
      return root.kind === "IdentifierExpr" ? this.localAddress(root) : undefined;
    }
    if (expr.kind === "CallExpr" && this.intrinsicCalls.get(expr) === INIT_KEY && expr.inferredType !== undefined && isObject(expr.inferredType)) {
      for (const arg of expr.args) {
        const origin = this.localAddress(arg.value);
        if (origin !== undefined) {
          return origin;
        }
      }
    }
    if (expr.kind === "BinaryExpr" && (expr.op === "+" || expr.op === "-")) {
      return this.localAddress(expr.left) ?? this.localAddress(expr.right);
    }
    if (expr.kind === "MethodCallExpr" && this.returnsSelfAddress(expr)) {
      const receiver = expr.obj.inferredType;
      if (receiver?.kind === "ptr" || receiver?.kind === "ref") {
        return this.localAddress(expr.obj);
      }
      return this.localRoot(expr.obj);
    }
    return undefined;
  }

  private returnsSelfAddress(expr: MethodCallExprNode): boolean {
    const ownerKey = this.methodCallOwners.get(expr);
    const owner = ownerKey === undefined ? undefined : this.classTypes.get(ownerKey) ?? this.typeTypes.get(ownerKey);
    const method = owner ? this.findMethod(owner, expr.method) : undefined;
    const returnType = method ? this.signature(method).returnType : undefined;
    return (returnType?.kind === "ptr" || returnType?.kind === "ref") && containsSelf(returnType);
  }

  /** The object that holds the place `place` through by-value fields: `a` for `a.b.c`. */
  private objectRoot(place: ExprNode): ExprNode {
    while (place.kind === "FieldAccessExpr" && place.obj.inferredType !== undefined && isObject(place.obj.inferredType)) {
      place = place.obj;
    }
    return place;
  }

  /** The local variable or by-value parameter whose memory the place `place` is part of. */
  private localRoot(place: ExprNode): string | undefined {
    place = this.objectRoot(place);
    if (place.kind === "IdentifierExpr") {
      const kind = this.refKinds.get(place);
      return (kind === "local" || kind === "param") && place.inferredType !== undefined && isObject(place.inferredType) ? place.name : undefined;
    }
    if (place.kind === "FieldAccessExpr" || place.kind === "IndexExpr") {
      return this.localAddress(place.obj);
    }
    if (place.kind === "DerefExpr") {
      return this.localAddress(place.operand);
    }
    return undefined;
  }

  private isLocalPlace(target: ExprNode): boolean {
    if (target.kind === "IdentifierExpr") {
      const kind = this.refKinds.get(target);
      return kind === "local" || kind === "param";
    }
    return this.localRoot(target) !== undefined;
  }

  private danglingError(verb: "returns" | "stores" | "frees", origin: string, expr: ExprNode): SemanticError {
    return semanticError("vela.sem.danglingAddress",
      `${verb} the address of local '${origin}', which is destroyed when ${this.currentFunction?.name ?? "<unknown>"} returns`, expr.range,
      "keep objects that must outlive the call on the heap, as with Init<Ptr<T>>(...)");
  }

  /** The class of the temporary whose memory `expr`, a Ptr or Ref, points into; undefined if it does not. */
  private temporaryAddress(expr: ExprNode): VelaType | undefined {
    if (expr.kind === "AddressOfExpr") {
      return this.temporaryRoot(expr.operand);
    }
    if (expr.kind !== "MethodCallExpr" || !this.returnsSelfAddress(expr)) {
      return undefined;
    }
    const receiver = expr.obj.inferredType;
    if (receiver?.kind === "ptr" || receiver?.kind === "ref") {
      return this.temporaryAddress(expr.obj);
    }
    return this.temporaryRoot(expr.obj);
  }

  /** The class of the temporary whose memory the place `place` is part of, as `localRoot` finds a local. */
  private temporaryRoot(place: ExprNode): VelaType | undefined {
    place = this.objectRoot(place);
    if (this.isTemporaryObject(place)) {
      return place.inferredType;
    }
    if (place.kind === "FieldAccessExpr" || place.kind === "IndexExpr") {
      return this.temporaryAddress(place.obj);
    }
    if (place.kind === "DerefExpr") {
      return this.temporaryAddress(place.operand);
    }
    return undefined;
  }

  /** The address of a temporary is only an argument or a receiver within its statement. */
  private rejectTemporaryAddress(verb: "returns" | "stores" | "frees", expr: ExprNode): void {
    const temporary = this.temporaryAddress(expr);
    if (temporary !== undefined) {
      const name = typeToString(temporary);
      throw semanticError("vela.sem.danglingAddress",
        `${verb} the address of a temporary ${name}, which is destroyed at the end of the statement`, expr.range,
        `bind the object to a local first, or build it on the heap with Init<Ptr<${name}>>(...)`);
    }
  }

  // ---------------------------------------------------------------------- ASM

  private checkAsmBlock(stmt: AsmBlockNode): void {
    for (const binding of stmt.bindings) {
      this.attempt(() => {
        if (binding.tags.length === 0) {
          throw semanticError("vela.sem.invalidAsmTag", "ASM binding must have an 'in' or 'out' direction tag", binding.range,
            "use [[in]] for an input or [[out]] for an output");
        }
        binding.tags.forEach((tag, at) => {
          if (tag !== "in" && tag !== "out") {
            throw semanticError("vela.sem.invalidAsmTag", `ASM binding tag must be 'in' or 'out', got '${tag}'`, binding.tagRanges[at] ?? binding.range,
              "use [[in]] for an input or [[out]] for an output");
          }
        });
        if (!/^R\d+$/u.test(binding.register) || Number(binding.register.slice(1)) > 9) {
          throw semanticError("vela.sem.invalidAsmRegister", `ASM binding register must be R0..R9, got '${binding.register}'`, binding.registerRange,
            "use a concrete general-purpose register such as R0 or R1");
        }
        this.rejectUnsupportedReceiverName(binding.variable, "ASM binding variable", binding.variableRange);
        const sym = this.lookupName(binding.variable, binding.variableRange);
        if (!sym || (sym.kind !== "var" && sym.kind !== "param")) {
          throw this.undefinedName("ASM binding variable", binding.variable, binding.variableRange, this.visibleNames(["var", "param"]));
        }
        if (binding.tags.includes("in") || !binding.tags.includes("out")) this.reference(sym, binding.variable, binding.variableRange);
        if (binding.tags.includes("out")) this.reference(sym, binding.variable, binding.variableRange, true);
        const type = sym.isGlobal && sym.decl?.kind === "VarDecl" ? this.varType(sym.decl) : sym.type;
        if (isObject(type) || (type.kind === "typeParam" && !this.inAbstractBody())) {
          throw semanticError("vela.sem.asmObjectBinding", `cannot bind a ${typeToString(type)} object to register ${binding.register}`, binding.range,
            "a register holds a value of up to 16 bits: bind a field, or a Ptr to the object");
        }
      });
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
    // ASM names a Vela function or global like a bare name in this scope; any other name must be
    // a label of another block or a runtime symbol.
    const location = prefixRange(stmt.range, 3);
    for (const name of [...new Set(references.map((reference) => reference.name))].sort()) {
      this.attempt(() => {
        const sym = this.lookupName(name, location);
        if (sym && (sym.kind === "func" || (sym.kind === "var" && sym.isGlobal))) {
          if (!this.accessible(sym)) {
            throw this.privateError(`'${this.symbolPath(sym)}'`, sym.owner!, location, sym);
          }
          for (const reference of references.filter((candidate) => candidate.name === name)) {
            this.reference(sym, name, reference.range);
          }
          return;
        }
        const callables = [...this.scope.visibleSymbols()].filter(([, candidate]) => candidate.kind === "func" || (candidate.kind === "var" && candidate.isGlobal))
          .map(([visible]) => visible);
        this.asmOperands.push({ name, range: location, error: this.asmOperandError(name, sym, location), callables });
      });
    }
  }

  private inAbstractBody(): boolean {
    return this.currentInstance !== undefined && this.currentInstance.abstract;
  }

  /** Why an ASM operand that is not a label cannot name `sym`; undefined for an unknown name. */
  private asmOperandError(name: string, sym: Sym | undefined, range: VelaRange): SemanticError | undefined {
    if (!sym) {
      const hidden = this.privateGlobMember(name);
      return hidden ? this.privateError(`'${this.symbolPath(hidden)}'`, hidden.owner!, range, hidden) : undefined;
    }
    if (sym.kind === "var" || sym.kind === "param") {
      let subject = sym.kind === "param" ? "parameter" : "local variable";
      if (sym.classKey !== undefined) {
        if (!this.accessible(sym)) {
          return this.privateError(`field '${name}' of class ${this.classDisplay(sym.classKey)}`, sym.owner!, range, sym);
        }
        subject = "field";
      }
      return semanticError("vela.sem.asmOperand", `${subject} '${name}' cannot be named inside ASM; bind it with [[in]] or [[out]]`, range,
        `add [[in]] R1 = ${name}; to the bindings and use the register in the body`);
    }
    return semanticError("vela.sem.asmOperand", `'${name}' is a ${symbolKindName(sym)}; ASM operands can name only functions, globals, labels and runtime symbols`, range);
  }

  /** A private element `name` of a module that a `*` import in scope reaches. */
  private privateGlobMember(name: string): Sym | undefined {
    for (let scope: Scope | undefined = this.scope; scope; scope = scope.parent) {
      for (const glob of scope.globs) {
        const member = glob.module?.members.get(name);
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
        this.raise(operand.error);
        continue;
      }
      this.error("vela.sem.asmOperand",
        `ASM operand '${operand.name}' is neither a label of an ASM block, a runtime symbol, nor a function or global visible in this module`,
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

  /** `geo.Area()`: '.' reaches into objects only; modules use '::'. */
  private rejectModuleMemberAccess(obj: ExprNode, member: string): void {
    if (obj.kind !== "IdentifierExpr" || obj.segments.length > 1) {
      return;
    }
    const sym = this.lookupName(obj.name, obj.nameRange);
    if (sym?.kind === "module" || sym?.kind === "folder") {
      throw semanticError("vela.sem.moduleMemberAccess", `'${obj.name}' is a ${sym.kind}, not an object; '.' reaches fields and methods of objects`, obj.nameRange,
        `use ${obj.name}::${member}`);
    }
  }

  // ---------------------------------------------------------------- operators

  private checkArithmeticOperands(expr: BinaryExprNode, left: VelaType, right: VelaType): void {
    if (!isNumeric(left) || !isNumeric(right)) {
      throw semanticError("vela.sem.arithmeticOperand", `operator '${expr.op}' requires numeric operands, got ${typeToString(left)} and ${typeToString(right)}`,
        expr.range, "use arithmetic only with integer or F16 values");
    }
    if (expr.op === "%" && (isFloat(left) || isFloat(right))) {
      throw semanticError("vela.sem.moduloFloat", "operator '%' requires integer operands", expr.range, "use '/' for F16 division; modulo is integer-only");
    }
  }

  private checkComparisonOperands(expr: BinaryExprNode, left: VelaType, right: VelaType): void {
    const shown = `got ${typeToString(left)} and ${typeToString(right)}`;
    const incompatible = (hint: string): SemanticError =>
      semanticError("vela.sem.comparisonOperands", `operator '${expr.op}' requires compatible operands, ${shown}`, expr.range, hint);
    if (["<", ">", "<=", ">="].includes(expr.op)) {
      if (isNumeric(left) && isNumeric(right)) {
        if (!this.numericCommonType(left, right, expr.left, expr.right)) {
          throw semanticError("vela.sem.incompatibleNumericOperands", `operator '${expr.op}' requires compatible numeric operands, ${shown}`, expr.range,
            "use Cast<T>(expr) when signedness conversion is intentional");
        }
        return;
      }
      throw semanticError("vela.sem.comparisonOperands", `operator '${expr.op}' requires numeric operands, ${shown}`, expr.range,
        "ordered comparisons are only defined for integer and F16 values");
    }
    // `==` between values of a type parameter compares the bytes of the objects it stands for.
    const sameObjects = typeEquals(left, right) && this.substituted();
    for (const side of [left, right]) {
      if (isObject(side) && !sameObjects) {
        throw semanticError("vela.sem.equalityOperands",
          `cannot compare ${typeToString(side)} objects with ==; use Equals, or a.Pointer() == b.Pointer() for identity`, expr.range,
          "== compares primitive values, and the addresses of Ptr and Ref values");
      }
    }
    if (left.kind === "typeParam" || right.kind === "typeParam") {
      if (typeEquals(left, right)) {
        return;
      }
      throw incompatible("values of a type parameter compare only with values of the same parameter");
    }
    if (left.kind === "bool" || right.kind === "bool") {
      if (typeEquals(left, right)) {
        return;
      }
      throw incompatible("B8 values only compare with B8 values");
    }
    if (isNumeric(left) && isNumeric(right)) {
      if (!this.numericCommonType(left, right, expr.left, expr.right)) {
        throw incompatible("use Cast<T>(expr) when signedness conversion is intentional");
      }
      return;
    }
    if (this.argumentCompatible(left, right, expr.right) || this.argumentCompatible(right, left, expr.left)) {
      return;
    }
    throw incompatible("compare values of compatible types or use Cast<T>(expr) intentionally");
  }

  private numericCommonType(left: VelaType, right: VelaType, leftExpr: ExprNode, rightExpr: ExprNode): VelaType | undefined {
    if (left.kind === "float" && right.kind === "float") {
      return F16;
    }
    if (left.kind === "float" || right.kind === "float") {
      return undefined;
    }
    if (left.kind === "int" && right.kind === "int") {
      if (this.argumentCompatible(left, right, rightExpr)) {
        return left;
      }
      if (this.argumentCompatible(right, left, leftExpr)) {
        return right;
      }
    }
    return undefined;
  }

  private rejectUnsupportedReceiverName(name: string, subject: string, range: VelaRange): void {
    if (name === UNSUPPORTED_RECEIVER_NAME) {
      throw semanticError("vela.sem.unsupportedReceiverName", `${subject} name 'this' is reserved; use 'self' for the current object`, range,
        "'self' is the implicit receiver inside class methods; 'this' is not part of Vela");
    }
  }

  private undefinedName(kind: string, name: string, range: VelaRange, candidates: Iterable<string>, owner?: string): SemanticError {
    const subject = `${kind} '${name}'`;
    return semanticError("vela.sem.unknownIdentifier", owner ? `${owner} has no ${subject}` : `undefined ${subject}`, range,
      didYouMean(name, candidates) ?? "check the spelling, declaration order, and imports");
  }

  // -------------------------------------------------------------- bookkeeping

  private pushScope(): void {
    this.scope = new Scope(this.scope);
  }

  private popScope(): void {
    this.scope = this.scope.parent ?? this.scope;
  }

  private visibleNames(kinds?: SymKind[]): string[] {
    return [...this.scope.visibleSymbols()].filter(([, sym]) => !kinds || kinds.includes(sym.kind)).map(([name]) => name);
  }

  /** The `[[get]]` and `[[set]]` accessors of a class's fields, added once to its declaration. */
  private processTags(cls: ClassDeclNode): void {
    const explicit = new Map(cls.methods.filter((method) => !method.generated).map((method) => [method.name, method.nameRange]));
    for (const field of cls.fields) {
      for (const tag of field.tags.filter((candidate) => candidate === "get" || candidate === "set")) {
        const name = `${tag === "get" ? "Get" : "Set"}${field.name.charAt(0).toUpperCase()}${field.name.slice(1)}`;
        const explicitMethod = explicit.get(name);
        if (explicitMethod) {
          this.error("vela.sem.tagMethodCollision",
            `class '${cls.name}': tag [[${tag}]] on field '${field.name}' generates method '${name}()' which is already explicitly defined`,
            field.nameRange, undefined, { related: [{ message: "explicit method", range: explicitMethod }] });
        } else if (!cls.methods.some((method) => method.generated && method.name === name)) {
          const accessor = tag === "get" ? makeGeneratedGetter(field, name) : makeGeneratedSetter(field, name);
          // An instance's copy regenerates its accessors: each one stands for the template's.
          const template = (this.origins.get(cls) as ClassDeclNode | undefined)?.methods.find((method) => method.generated && method.name === name);
          if (template) {
            this.origins.set(accessor, template);
          }
          cls.methods.push(accessor);
        }
      }
    }
  }

  /** The editor symbol of a declaration, or of the template declaration an instance's copy was made from. */
  private editorOf(node: object): VelaSymbol | undefined {
    const origin = this.origins.get(node);
    return this.editorSymbols.get(node) ?? (origin ? this.editorSymbols.get(origin) : undefined);
  }

  /** The editor symbol of a parameter or local of a body the editor shows. */
  private localSymbol(node: ParamDeclNode | VarDeclNode, kind: "param" | "local", type: VelaType): VelaSymbol | undefined {
    if (!this.recording || node.nameRange.uri !== this.parse.uri) {
      return undefined;
    }
    return this.addSymbol({
      id: localId(this.parse.uri, this.currentFunction?.name ?? "<module>", kind, node.name, node.nameRange.start.offset), name: node.name, kind, type,
      uri: this.parse.uri, range: node.range, selectionRange: node.nameRange, moduleName: this.currentNs?.editorKey, decl: node,
      className: this.currentClass !== undefined ? this.classDecls.get(this.currentClass)?.name : undefined,
    });
  }

  /** The editor symbol of a class's implicit receiver `self`, one per class: a reference to the class it is in. */
  private selfSymbol(fn: FunctionDeclNode): VelaSymbol | undefined {
    const cls = this.currentClass !== undefined ? this.classDecls.get(this.currentClass) : undefined;
    const classType = this.currentClass !== undefined ? this.classTypes.get(this.currentClass) : undefined;
    if (!this.recording || !cls || !classType || fn.nameRange.uri !== this.parse.uri) {
      return undefined;
    }
    const type: VelaType = { kind: "ref", inner: classType };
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
    const decl = symbol.decl;
    symbol.declaredType = decl?.kind === "FunctionDecl" ? decl.returnType
      : decl?.kind === "ParamDecl" || decl?.kind === "VarDecl" ? decl.typeExpr
      : decl?.kind === "AliasDecl" ? decl.targetType : symbol.declaredType;
    symbol.documentation = decl && "name" in decl && decl.name === symbol.name ? decl.documentation : undefined;
    this.symbols.push(symbol);
    this.symbolsById.set(symbol.id, symbol);
    if (decl) this.editorSymbols.set(decl, symbol);
    return symbol;
  }

  /** A reference to the binding `sym` at `range` of the analyzed file. */
  private reference(sym: Sym, name: string, range: VelaRange, write = false): void {
    if (sym.editor) {
      this.addReference(sym.editor, name, range, write);
    }
  }

  private addReference(symbol: Pick<VelaSymbol, "id">, name: string, range: VelaRange, write = false): void {
    if (!this.recording || range.uri !== this.parse.uri) {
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
    if (this.recording && this.currentFunctionSymbol && range.uri === this.parse.uri) {
      this.callEdges.push({ from: this.currentFunctionSymbol, to, range });
    }
  }

  /** Run one checking step: its error is reported, and checking goes on with the next step. */
  private attempt(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.recover(error);
    }
  }

  private recover(error: unknown): void {
    if (error instanceof SemanticError) {
      this.raise(error);
    } else if (!(error instanceof Silent)) {
      throw error;
    }
  }

  private raise(error: SemanticError): void {
    if (this.instanceErrors) {
      this.instanceErrors.push(error);
      return;
    }
    this.report(DiagnosticSeverity.Error, error.code, error.message, error.range, error.hint, error.extra);
  }

  private error(code: string, message: string, range: VelaRange, hint?: string, extra?: DiagnosticExtra): void {
    this.raise(semanticError(code, message, range, hint, extra));
  }

  /** A warning; a concrete instance's warnings are its template's, reported by the generic body's check. */
  private warning(code: string, message: string, range: VelaRange, hint?: string): void {
    if (!this.instanceErrors) {
      this.report(DiagnosticSeverity.Warning, code, message, range, hint);
    }
  }

  /** Only the analyzed file's problems: each loaded file reports its own in its own analysis. */
  private report(severity: DiagnosticSeverity, code: string, message: string, range: VelaRange, hint?: string, extra?: DiagnosticExtra): void {
    if (range.uri !== this.parse.uri || this.muted) {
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

/** The code of each conversion context's mismatch, which the editor's cast fix reads. */
const MISMATCH_CODES = {
  init: "vela.sem.incompatibleInitializer",
  assign: "vela.sem.incompatibleAssignment",
  return: "vela.sem.incompatibleReturn",
  argument: "vela.sem.argumentType",
} as const;

function semanticError(code: string, message: string, range: VelaRange, hint?: string, extra?: DiagnosticExtra, instantiation = false): SemanticError {
  return new SemanticError(code, message, range, hint, extra, instantiation);
}

/** A step that needs what an earlier, reported error left undone. */
function silent(): never {
  throw new Silent();
}

function checkTypeArgCount(name: string, expected: number, actual: number, range: VelaRange): void {
  if (expected !== actual) {
    throw semanticError("vela.sem.typeArgumentCount", `${name} expects ${expected} type argument${expected !== 1 ? "s" : ""}, got ${actual}`, range,
      "write one type argument for each type parameter");
  }
}

function arityError(display: string, expected: number, actual: number, range: VelaRange, missing?: string[]): SemanticError {
  const noun = expected === 1 ? "argument" : "arguments";
  const detail = missing?.length ? ` (missing ${missing.map((name) => `'${name}'`).join(", ")})` : "";
  return semanticError("vela.sem.arity", `${display} expects ${expected} ${noun}, got ${actual}${detail}`, range, "adjust the argument list to match the declaration");
}

function hasTypeParams(type: VelaType): boolean {
  if (type.kind === "typeParam") {
    return true;
  }
  if (type.kind === "ptr" || type.kind === "ref") {
    return hasTypeParams(type.inner);
  }
  return type.kind === "class" && type.args.some(hasTypeParams);
}

/** A type's identity in an instance key: full paths, as in `Array<app::P>`. */
function typeKey(type: VelaType): string {
  switch (type.kind) {
    case "class":
    case "interface":
      return type.key;
    case "ptr":
      return `Ptr<${typeKey(type.inner)}>`;
    case "ref":
      return `Ref<${typeKey(type.inner)}>`;
    case "typeParam":
      return `${type.owner}.${type.name}`;
    default:
      return typeToString(type);
  }
}

/** Id of a module element: its file and its path inside the file, stable across analyses. */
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
    case "PrimitiveDecl":
      return "primitive";
  }
}

function symbolKindName(sym: Sym): string {
  switch (sym.kind) {
    case "func":
      return "function";
    case "var":
      return "variable";
    case "param":
      return "parameter";
    case "typeparam":
      return "type parameter";
    default:
      return sym.kind;
  }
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

function isRange(value: object): value is VelaRange {
  return "uri" in value && "start" in value && "end" in value;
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

function isPlace(expr: ExprNode): boolean {
  return expr.kind === "IdentifierExpr" || expr.kind === "FieldAccessExpr" || expr.kind === "DerefExpr" || expr.kind === "IndexExpr";
}

function isStaticLiteral(expr: ExprNode): boolean {
  return ["IntLiteral", "FloatLiteral", "CharLiteral", "StringLiteral", "BoolLiteral", "NullLiteral"].includes(expr.kind)
    || (expr.kind === "UnaryExpr" && expr.op === "-" && (expr.operand.kind === "IntLiteral" || expr.operand.kind === "FloatLiteral"));
}

function blockAlwaysReturns(stmts: StmtNode[]): boolean {
  return stmts.some(stmtAlwaysReturns);
}

function stmtAlwaysReturns(stmt: StmtNode): boolean {
  switch (stmt.kind) {
    case "ReturnStmt":
      return true;
    case "IfStmt":
      return stmt.thenBody.length > 0 && stmt.elseBody.length > 0 && blockAlwaysReturns(stmt.thenBody) && blockAlwaysReturns(stmt.elseBody);
    case "WhileStmt":
      return isTrue(stmt.condition) && blockAlwaysReturns(stmt.body);
    case "ForStmt":
      return (!stmt.condition || isTrue(stmt.condition)) && blockAlwaysReturns(stmt.body);
    case "BlockStmt":
      return blockAlwaysReturns(stmt.body);
    default:
      return false;
  }
}

function isTrue(expr: ExprNode): boolean {
  return expr.kind === "BoolLiteral" && expr.value;
}

function sameSignature(left: Signature, right: Signature): boolean {
  return typeEquals(left.returnType, right.returnType)
    && left.params.length === right.params.length
    && left.params.every((param, index) => typeEquals(param, right.params[index]!));
}

function signatureText(signature: Signature): string {
  return `${typeToString(signature.returnType)}(${signature.params.map((param) => typeToString(param)).join(", ")})`;
}

/** `_mismatch_source_name`: the actual type as a message shows it, with its path when the spellings collide. */
function mismatchSourceName(expected: VelaType, actual: VelaType): string {
  if (typeToString(actual) === typeToString(expected) && !typeEquals(actual, expected)) {
    const inner = actual.kind === "ptr" || actual.kind === "ref" ? actual.inner : actual;
    if (inner.kind === "class" || inner.kind === "interface") {
      return `${typeToString(actual)} (${inner.key})`;
    }
  }
  return typeToString(actual);
}

function conversionHint(expected: VelaType, actual: VelaType, expr: ExprNode): string {
  if (expr.kind === "NullLiteral") {
    return `null is a pointer value; use Ptr<${typeToString(expected)}> for a value that may be absent`;
  }
  if (expected.kind === "ptr" && actual.kind === "class" && typeEquals(actual, expected.inner)) {
    return `use Init<${typeToString(expected)}>(...) to build the object on the heap, or take its address with .Pointer()`;
  }
  if (expected.kind === "class" && (actual.kind === "ptr" || actual.kind === "ref")) {
    return "an object holds its fields; reach the pointed object's fields with '.', or keep the pointer";
  }
  if (expected.kind === "ref" && actual.kind === "ptr") {
    return `a Ptr may be null; use p.Reference() or Cast<${typeToString(expected)}>(p)`;
  }
  if ((expected.kind === "ptr" || expected.kind === "ref") && (actual.kind === "ptr" || actual.kind === "ref")) {
    return `only pointers to ${typeToString(expected.inner)} or to its descendants convert implicitly; `
      + `use Cast<${typeToString(expected)}>(expr) to convert to an ancestor or an unrelated class`;
  }
  return "use Cast<T>(expr) only when the conversion is intentional";
}

/** `process_tags` accessors: the getter returns the field, the setter assigns `value` to it. */
function makeGeneratedGetter(field: VarDeclNode, name: string): FunctionDeclNode {
  return {
    kind: "FunctionDecl", documentation: field.documentation, returnType: field.typeExpr, name, nameRange: field.nameRange,
    tags: field.tags.includes("visible") ? ["visible"] : [], tagRanges: [], params: [],
    body: [{ kind: "ReturnStmt", value: selfField(field), range: field.range }],
    isSkeleton: false, hasBody: true, variadic: false, genericParams: [], generated: true, range: field.range,
  };
}

function makeGeneratedSetter(field: VarDeclNode, name: string): FunctionDeclNode {
  const range = field.nameRange;
  return {
    kind: "FunctionDecl", documentation: field.documentation, returnType: undefined,
    name, nameRange: range, tags: field.tags.includes("visible") ? ["visible"] : [], tagRanges: [],
    params: [{ kind: "ParamDecl", typeExpr: field.typeExpr, name: "value", nameRange: range, range: field.range }],
    body: [{
      kind: "Assignment", target: selfField(field), op: "=", range: field.range,
      value: { kind: "IdentifierExpr", name: "value", segments: ["value"], segmentRanges: [range], nameRange: range, range, segmentArgs: new Map() },
    }],
    isSkeleton: false, hasBody: true, variadic: false, genericParams: [], generated: true, range: field.range,
  };
}

function selfField(field: VarDeclNode): ExprNode {
  const range = field.nameRange;
  return {
    kind: "FieldAccessExpr", fieldName: field.name, fieldRange: range, range,
    obj: { kind: "IdentifierExpr", name: IMPLICIT_RECEIVER_NAME, segments: [IMPLICIT_RECEIVER_NAME], segmentRanges: [range], nameRange: range, range, segmentArgs: new Map() },
  };
}

/** Source spelling of a simple expression (a name, field or element), for messages. */
function exprText(expr: ExprNode): string | undefined {
  switch (expr.kind) {
    case "IdentifierExpr":
      return expr.name;
    case "IntLiteral":
      return String(expr.value);
    case "FieldAccessExpr": {
      const base = exprText(expr.obj);
      return base ? `${base}.${expr.fieldName}` : undefined;
    }
    case "IndexExpr": {
      const base = exprText(expr.obj);
      const index = exprText(expr.index);
      return base && index ? `${base}[${index}]` : undefined;
    }
    default:
      return undefined;
  }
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
      return hasSideEffect(expr.operand);
    default:
      return false;
  }
}

/** `_call_display`: `Type.Method()` or `Name<Args>()`. */
function callDisplay(expr: CallExprNode | MethodCallExprNode): string {
  if (expr.kind === "MethodCallExpr") {
    let receiver = expr.obj.inferredType;
    if (receiver?.kind === "ptr" || receiver?.kind === "ref") {
      receiver = receiver.inner;
    }
    return `${receiver?.kind === "class" || receiver?.kind === "interface" ? `${receiver.name}.` : ""}${expr.method}()`;
  }
  const typeArgs = expr.typeArgs.length ? `<${expr.typeArgs.map(typeExprText).join(", ")}>` : "";
  return `${expr.callee.name}${typeArgs}()`;
}
