import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  ASM_REGISTER_NAMES,
  ASM_TAG_NAMES,
  MODULE_TAG_NAMES,
  AliasDeclNode,
  AnalysisResult,
  AsmBlockNode,
  AssignmentStmtNode,
  BinaryExprNode,
  BlockStmtNode,
  CallExprNode,
  CastExprNode,
  ClassDeclNode,
  ClassFieldInfo,
  DeclNode,
  ExprNode,
  F16,
  FieldAccessExprNode,
  ForStmtNode,
  FunctionDeclNode,
  I16,
  I8,
  IfStmtNode,
  ImportDeclNode,
  InitExprNode,
  MallocExprNode,
  MethodCallExprNode,
  ModuleDeclNode,
  MultiDispatchExprNode,
  NULL_PTR,
  PRIMITIVE_TYPES,
  ParamDeclNode,
  ParseResult,
  PtrTypeNode,
  ReturnStmtNode,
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
  rangeLength,
  sourceTypeToString,
  typeSize,
  typeToString,
} from "./model.js";
import { moduleNeedsCanonicalBool } from "./booleanSemantics.js";
import { asmLabels, asmLines, asmNonlocalReferences, asmShiftProblems, collectAsmBlocks, type AsmProblem } from "./inlineAsm.js";

const PRIMITIVE_TO_BOXED: Record<string, string> = {
  I16: "Int",
  U16: "Int",
  I8: "Int",
  U8: "Char",
  F16: "Float",
  Bool: "Bool",
};

const IMPLICIT_RECEIVER_NAME = "self";
const UNSUPPORTED_RECEIVER_NAME = "this";

function isLifecycleName(name: string): name is "OnAlloc" | "OnFree" {
  return name === "OnAlloc" || name === "OnFree";
}

export interface SemanticEnvironment {
  resolveImport(importDecl: ImportDeclNode, fromUri: string): ModuleDeclNode[];
  moduleUri(module: ModuleDeclNode): string | undefined;
  isDefaultLibraryUri(uri: string): boolean;
  requireMainDiagnostic: "off" | "currentFile" | "workspaceEntry";
}

interface Scope {
  name: string;
  parent?: Scope;
  symbols: Map<string, VelaSymbol>;
}

interface FunctionSignature {
  name: string;
  returnType: VelaType;
  params: { name: string; type: VelaType; declaredType?: TypeExprNode; range: VelaRange }[];
  decl: FunctionDeclNode;
  symbol: VelaSymbol;
}

interface IncludedEntry {
  declarationKey: string;
  description: string;
  range: VelaRange;
}

/** Lookup key of class members with this kind, owner class name and member name. */
function memberKey(kind: "method" | "field", className: string, name: string): string {
  return JSON.stringify([kind, className, name]);
}

export function analyzeVela(parse: ParseResult, env: SemanticEnvironment): AnalysisResult {
  return new Analyzer(parse, env).analyze();
}

class Analyzer {
  private readonly diagnostics: VelaDiagnostic[] = [];
  private readonly symbols: VelaSymbol[] = [];
  /** Ids in `symbols`, for constant-time duplicate checks. */
  private readonly symbolIds = new Set<string>();
  /** Methods and fields in `symbols` order, keyed by `memberKey` (kind, class name, member name). */
  private readonly membersByKey = new Map<string, VelaSymbol[]>();
  /** First class symbol in `symbols` order declared by each class declaration. */
  private readonly classSymbolsByDecl = new Map<ClassDeclNode, VelaSymbol>();
  private readonly references: VelaReference[] = [];
  private readonly referenceKeys = new Set<string>();
  private readonly expressionTypes: { range: VelaRange; type: VelaType }[] = [];
  private readonly expressionSymbols = new WeakMap<ExprNode, VelaSymbol>();
  private readonly callEdges: { from: VelaSymbol; to: VelaSymbol; range: VelaRange }[] = [];
  private readonly moduleScopes = new Map<ModuleDeclNode, Scope>();
  private readonly moduleImports = new Map<ModuleDeclNode, ModuleDeclNode[]>();
  private readonly moduleOwnSymbols = new Map<ModuleDeclNode, Map<string, VelaSymbol>>();
  private readonly preparingModules = new Set<ModuleDeclNode>();
  private readonly preparedModules = new Set<ModuleDeclNode>();
  private readonly preparationStack: ModuleDeclNode[] = [];
  private readonly reportedImportCycles = new Set<string>();
  private readonly rootModules: Set<ModuleDeclNode>;
  private readonly classDecls = new Map<string, ClassDeclNode>();
  private readonly classDeclsByModule = new Map<string, ClassDeclNode>();
  private readonly classModules = new WeakMap<ClassDeclNode, ModuleDeclNode>();
  private readonly classUris = new Map<string, string>();
  private readonly typeDecls = new Map<string, TypeDeclNode>();
  private readonly aliases = new Map<string, VelaType>();
  private readonly classTypes = new Map<string, VelaType>();
  private readonly classTypeSymbols = new WeakMap<VelaType, VelaSymbol>();
  private readonly functions = new Map<string, FunctionSignature>();
  private readonly typeExpressionModules = new WeakMap<TypeExprNode, ModuleDeclNode>();
  private readonly resolvedTypes = new WeakMap<TypeExprNode, VelaType>();
  private asmLabelDefinitions: Map<string, number> | undefined;
  private readonly canonicalBoolProblemsCache = new Map<ModuleDeclNode, { message: string; range: VelaRange; declaration: boolean }[]>();
  private readonly resolvingAliases = new Set<VelaSymbol>();
  private readonly failedAliasIds = new Set<string>();
  private readonly processedTags = new WeakSet<ClassDeclNode>();
  private readonly includedTopLevelNames = new Map<string, IncludedEntry>();
  private readonly includedAssemblyLabels = new Map<string, IncludedEntry>();
  private readonly reportedCollisionPairs = new Set<string>();
  private currentScope: Scope = { name: "global", symbols: new Map() };
  private currentFunction?: FunctionDeclNode;
  private currentFunctionSymbol?: VelaSymbol;
  private currentClass?: ClassDeclNode;
  private currentModule?: ModuleDeclNode;
  private canonicalBoolModuleCache?: ModuleDeclNode | null;
  private readonly reportedBoolDefinitions = new Set<ModuleDeclNode | undefined>();

  constructor(
    private readonly parse: ParseResult,
    private readonly env: SemanticEnvironment,
  ) {
    this.rootModules = new Set(parse.program.modules);
    this.diagnostics.push(...parse.diagnostics);
  }

  analyze(): AnalysisResult {
    this.checkDuplicateModules();
    for (const module of this.parse.program.modules) {
      this.checkModule(module);
    }
    if (this.env.requireMainDiagnostic !== "off") {
      this.checkMain();
    }
    return {
      uri: this.parse.uri,
      diagnostics: this.diagnostics,
      symbols: this.symbols,
      references: this.references,
      expressionTypes: this.expressionTypes,
      visibleSymbols: this.visibleRootSymbols(),
      callEdges: this.callEdges,
    };
  }

  private visibleRootSymbols(): VelaSymbol[] {
    const visible = new Map<string, VelaSymbol>();
    for (const module of this.parse.program.modules) {
      for (const symbol of this.moduleScopes.get(module)?.symbols.values() ?? []) {
        visible.set(symbol.id, symbol);
      }
    }
    for (const symbol of this.symbols) {
      if ((symbol.kind === "local" || symbol.kind === "param" || symbol.kind === "field")
        && symbol.uri === this.parse.uri) {
        visible.set(symbol.id, symbol);
      }
    }
    return [...visible.values()];
  }

  private checkDuplicateModules(): void {
    const seen = new Map<string, ModuleDeclNode>();
    for (const module of this.parse.program.modules) {
      this.addUnsupportedReceiverNameDiagnostic(module.name, "module", module.nameRange);
      const previous = seen.get(module.name);
      if (previous) {
        this.addDiagnostic(
          "vela.sem.duplicateModule",
          `duplicate module '${module.name}' in the same source file`,
          module.nameRange,
          "rename one module; modules in the same file must have distinct names",
          [{ message: "first module declaration", range: previous.nameRange }],
        );
      } else {
        seen.set(module.name, module);
      }
    }
  }

  private checkModule(module: ModuleDeclNode): void {
    this.prepareModule(module);
    this.currentModule = module;
    this.currentScope = this.moduleScopes.get(module)!;
    this.validateTopLevel(module, this.importClosure(module));
    this.defineAliases(module);
    this.defineValues(module);
    if (module === this.canonicalBoolModule()) {
      for (const problem of this.canonicalBoolProblems(module).filter((candidate) => candidate.declaration)) {
        this.addDiagnostic("vela.sem.canonicalBoolDefinition", problem.message, problem.range);
      }
    }
    this.checkTopLevelBodies(module);
  }

  private prepareModule(module: ModuleDeclNode): void {
    if (this.preparedModules.has(module) || this.preparingModules.has(module)) {
      return;
    }

    const previousModule = this.currentModule;
    const previousScope = this.currentScope;
    const scope: Scope = { name: module.name, parent: undefined, symbols: new Map() };
    this.moduleScopes.set(module, scope);
    this.currentModule = module;
    this.currentScope = scope;
    this.preparingModules.add(module);
    this.preparationStack.push(module);

    try {
      this.addModuleSymbol(module);
      const importedModules = this.resolveImports(module);
      this.moduleImports.set(module, importedModules);
      for (const imported of importedModules) {
        if (this.preparingModules.has(imported)) {
          this.reportImportCycle(imported);
          continue;
        }
        this.prepareModule(imported);
        this.currentModule = module;
        this.currentScope = scope;
        this.importModuleDeclarations(imported);
      }

      this.currentModule = module;
      this.currentScope = scope;
      this.registerModuleDeclarations(module, false);
      this.moduleOwnSymbols.set(module, this.ownTopLevelSymbols(module, scope));
      this.buildClassTypes(module);
      this.validateInheritance(module);
      this.preparedModules.add(module);
    } finally {
      const stackIndex = this.preparationStack.lastIndexOf(module);
      if (stackIndex >= 0) {
        this.preparationStack.splice(stackIndex, 1);
      }
      this.preparingModules.delete(module);
      this.currentModule = previousModule;
      this.currentScope = previousScope;
    }
  }

  private reportImportCycle(repeated: ModuleDeclNode): void {
    const cycleStart = this.preparationStack.indexOf(repeated);
    const cycle = [...this.preparationStack.slice(Math.max(0, cycleStart)), repeated];
    const cycleModules = cycle.slice(0, -1);
    const key = cycleModules.map((module) => this.moduleKey(module)).sort().join("|");
    if (this.reportedImportCycles.has(key)) {
      return;
    }
    this.reportedImportCycles.add(key);
    const root = this.preparationStack.find((module) => this.rootModules.has(module)) ?? cycleModules[0];
    const previousModule = this.currentModule;
    this.currentModule = root;
    this.addDiagnostic(
      "vela.import.circular",
      `circular import detected: ${cycle.map((module) => module.name).join(" -> ")}`,
      root?.nameRange ?? this.parse.program.range,
      "break the cycle by moving shared declarations into a third module",
    );
    this.currentModule = previousModule;
  }

  private moduleKey(module: ModuleDeclNode): string {
    return `${this.env.moduleUri(module) ?? this.parse.uri}#${module.name}`;
  }

  private importModuleDeclarations(module: ModuleDeclNode): void {
    for (const [name, symbol] of this.moduleOwnSymbols.get(module) ?? []) {
      this.define(name, symbol, true);
    }
  }

  private ownTopLevelSymbols(module: ModuleDeclNode, scope: Scope): Map<string, VelaSymbol> {
    const moduleUri = this.env.moduleUri(module) ?? this.parse.uri;
    return new Map([...scope.symbols].filter(([, symbol]) =>
      symbol.uri === moduleUri
      && symbol.moduleName === module.name
      && !symbol.className
      && ["alias", "class", "function", "global", "type"].includes(symbol.kind)));
  }

  private importClosure(module: ModuleDeclNode): ModuleDeclNode[] {
    const result: ModuleDeclNode[] = [];
    const seen = new Set<ModuleDeclNode>([module]);
    const visit = (owner: ModuleDeclNode): void => {
      for (const imported of this.moduleImports.get(owner) ?? []) {
        if (seen.has(imported)) {
          continue;
        }
        seen.add(imported);
        visit(imported);
        result.push(imported);
      }
    };
    visit(module);
    return result;
  }

  private resolveImports(module: ModuleDeclNode): ModuleDeclNode[] {
    const imported: ModuleDeclNode[] = [];
    const fromUri = this.env.moduleUri(module) ?? this.parse.uri;
    for (const imp of module.imports) {
      if (this.addUnsupportedImportNameDiagnostics(imp)) {
        continue;
      }
      if (!imp.wildcard && !imp.modules.includes("*")) {
        for (let i = 0; i < imp.modules.length; i++) {
          const moduleName = imp.modules[i];
          if (!moduleName) {
            continue;
          }
          const singleImport = { ...imp, modules: [moduleName], moduleRanges: imp.moduleRanges[i] ? [imp.moduleRanges[i]!] : [], wildcard: false };
          const modules = this.env.resolveImport(singleImport, fromUri);
          if (modules.length === 0) {
            this.addDiagnostic(
              "vela.import.unresolved",
              `cannot resolve import module '${moduleName}' from ${imp.package.join("::")}`,
              imp.moduleRanges[i] ?? imp.range,
              "check the package path, module name, workspace root, and stdlib path",
              importPackageRelatedInfo(imp),
            );
            continue;
          }
          imported.push(...modules);
        }
        continue;
      }
      const modules = this.env.resolveImport(imp, fromUri);
      if (modules.length === 0) {
        this.addDiagnostic(
          "vela.import.unresolved",
          `cannot resolve import ${formatImport(imp)}`,
          imp.range,
          "check the package path, module name, workspace root, and stdlib path",
          importPackageRelatedInfo(imp),
        );
      }
      for (const importedModule of modules) {
        imported.push(importedModule);
      }
    }
    if (this.needsImplicitStoreable(module, imported)) {
      const storeableImport: ImportDeclNode = {
        kind: "ImportDecl",
        package: ["stdlib", "core"],
        packageRanges: [],
        modules: ["storeable"],
        moduleRanges: [],
        wildcard: false,
        range: module.nameRange,
      };
      for (const importedModule of this.env.resolveImport(storeableImport, fromUri)) {
        if (!imported.includes(importedModule)) {
          imported.push(importedModule);
        }
      }
    }
    const importedValues = imported.flatMap((dependency) => dependency.body.filter((node): node is VarDeclNode => node.kind === "VarDecl").map((node) => node.name));
    if (moduleNeedsCanonicalBool(module, importedValues)) {
      const canonical = this.canonicalBoolModule();
      if (canonical && canonical !== module && !imported.includes(canonical)) imported.push(canonical);
      if (!canonical) this.booleanResultType(module.nameRange);
    }
    return imported;
  }

  private canonicalBoolModule(): ModuleDeclNode | undefined {
    if (this.canonicalBoolModuleCache === undefined) {
      const imp: ImportDeclNode = {
        kind: "ImportDecl", package: ["stdlib", "types"], packageRanges: [],
        modules: ["bool"], moduleRanges: [], wildcard: false,
        range: this.currentModule?.nameRange ?? this.parse.program.range,
      };
      this.canonicalBoolModuleCache = this.env.resolveImport(imp, this.parse.uri).find((module) => module.name === "bool") ?? null;
    }
    return this.canonicalBoolModuleCache ?? undefined;
  }

  private booleanResultType(range: VelaRange): VelaType {
    const module = this.canonicalBoolModule();
    const cls = module?.body.find((node): node is ClassDeclNode => node.kind === "ClassDecl" && node.name === "Bool");
    const problems = module ? this.canonicalBoolProblems(module) : [];
    if (!module || !cls || problems.length > 0) {
      if (!this.reportedBoolDefinitions.has(this.currentModule)) {
        this.reportedBoolDefinitions.add(this.currentModule);
        this.addDiagnostic("vela.sem.canonicalBoolDefinition",
          module ? `boolean expressions require a valid stdlib::types::bool: ${problems[0]!.message}` : "boolean expressions require stdlib::types::bool source definitions",
          range, "restore stdlib/types/bool.vl or configure the correct stdlib path",
          problems.map((problem) => ({ message: problem.message, range: problem.range })));
      }
      return UNKNOWN;
    }
    const type = this.ensureClassType("Bool", new Set(), cls);
    return { kind: "ptr", inner: type, implicitClassReference: true };
  }

  /**
   * The compiler's checks of the canonical bool module, in its order (type_checker.py
   * `_validate_static_object`, `_validate_boolean_declarations`, `_check_init_args`). `declaration`
   * marks the rules that exist only for this module; the others are general checks of its source.
   */
  private canonicalBoolProblems(module: ModuleDeclNode): { message: string; range: VelaRange; declaration: boolean }[] {
    const cached = this.canonicalBoolProblemsCache.get(module);
    if (cached) return cached;
    const problems: { message: string; range: VelaRange; declaration: boolean }[] = [];
    const globals = module.body.filter((node): node is VarDeclNode => node.kind === "VarDecl");
    for (const node of globals.filter((global) => global.tags.includes("static"))) {
      const type = this.resolveType(node.typeExpr);
      const init = node.initializer;
      if (!(type.kind === "ptr" && type.inner.kind === "class" && init?.kind === "InitExpr" && init.className === type.inner.name)) {
        problems.push({ message: `static object '${node.name}' requires a concrete class Init initializer`, range: node.range, declaration: false });
      } else if (init.kwargs.some((arg) => !isStaticSourceValue(arg.value))) {
        problems.push({ message: `static object '${node.name}' requires static literal or static-object arguments`, range: node.range, declaration: false });
      }
    }
    const cls = module.body.find((node): node is ClassDeclNode => node.kind === "ClassDecl" && node.name === "Bool");
    const classType = cls ? this.ensureClassType("Bool", new Set(), cls) : undefined;
    if (classType?.kind !== "class" || !classType.fields.some((field) => field.name === "value" && this.typeEquals(field.type, I8))) {
      problems.push({ message: "stdlib::types::bool requires class Bool with an I8 value field", range: module.nameRange, declaration: true });
    }
    for (const name of ["true", "false"]) {
      const decl = globals.find((global) => global.name === name);
      if (!decl || !decl.tags.includes("static") || !isBoolLike(this.resolveType(decl.typeExpr))) {
        problems.push({ message: `stdlib::types::bool must declare [[static]] Bool ${name} = Init<Bool>(...)`, range: module.nameRange, declaration: true });
      }
    }
    for (const decl of globals.filter((global) => ["true", "false"].includes(global.name))) {
      if (cls && decl.initializer?.kind === "InitExpr" && decl.initializer.className === "Bool") {
        const argTypes = decl.initializer.kwargs.map((arg) => this.staticSourceValueType(arg.value, module));
        problems.push(...this.initArgumentProblems(cls, decl.initializer, argTypes).map((problem) => ({ message: problem.message, range: problem.range, declaration: false })));
      }
    }
    this.canonicalBoolProblemsCache.set(module, problems);
    return problems;
  }

  /** Type of a static initializer argument, without recording it in this file's analysis. */
  private staticSourceValueType(expr: ExprNode, module: ModuleDeclNode): VelaType {
    switch (expr.kind) {
      case "IntLiteral": return expr.value <= 0x7fff ? I16 : U16;
      case "FloatLiteral": return F16;
      case "StringLiteral": return { kind: "ptr", inner: U8 };
      case "CharLiteral": return U8;
      case "NullLiteral": return NULL_PTR;
      case "UnaryExpr": return expr.operand.kind === "FloatLiteral" ? F16 : I16;
      case "IdentifierExpr": return this.moduleScopes.get(module)?.symbols.get(expr.name)?.type ?? UNKNOWN;
      default: return UNKNOWN;
    }
  }

  private addUnsupportedImportNameDiagnostics(imp: ImportDeclNode): boolean {
    let invalid = false;
    for (let i = 0; i < imp.package.length; i++) {
      invalid = this.addUnsupportedReceiverNameDiagnostic(
        imp.package[i]!,
        "import package",
        imp.packageRanges[i] ?? imp.range,
      ) || invalid;
    }
    for (let i = 0; i < imp.modules.length; i++) {
      const moduleName = imp.modules[i]!;
      if (moduleName === "*") {
        continue;
      }
      invalid = this.addUnsupportedReceiverNameDiagnostic(
        moduleName,
        "import module",
        imp.moduleRanges[i] ?? imp.range,
      ) || invalid;
    }
    return invalid;
  }

  private needsImplicitStoreable(module: ModuleDeclNode, imported: ModuleDeclNode[]): boolean {
    const hasParentlessClass = module.body.some((node) => node.kind === "ClassDecl" && !node.parent && node.name !== "Storeable");
    if (!hasParentlessClass) {
      return false;
    }
    return !module.body.some((node) => node.kind === "ClassDecl" && node.name === "Storeable")
      && !imported.some((importedModule) => importedModule.body.some((node) => node.kind === "ClassDecl" && node.name === "Storeable"));
  }

  private registerModuleDeclarations(module: ModuleDeclNode, imported: boolean): void {
    this.expandTags(module);
    const registerType = (type: TypeExprNode): void => {
      this.typeExpressionModules.set(type, module);
      if (type.kind === "PtrType") registerType(type.inner);
    };
    const registerFunction = (fn: FunctionDeclNode): void => {
      registerType(fn.returnType);
      fn.params.forEach((param) => registerType(param.typeExpr));
    };
    for (const node of module.body) {
      if (node.kind === "FunctionDecl") registerFunction(node);
      if (node.kind === "VarDecl") registerType(node.typeExpr);
      if (node.kind === "AliasDecl") registerType(node.targetType);
      if (node.kind === "ClassDecl") {
        node.fields.forEach((field) => registerType(field.typeExpr));
        node.methods.forEach(registerFunction);
        if (node.onAlloc) registerFunction(node.onAlloc);
        if (node.onFree) registerFunction(node.onFree);
      }
      if (node.kind === "TypeDecl") node.methods.forEach(registerFunction);
    }
    const moduleUri = this.env.moduleUri(module) ?? this.parse.uri;
    const defaultLibrary = this.env.isDefaultLibraryUri(moduleUri);

    for (const node of module.body) {
      if (node.kind === "ClassDecl") {
        this.classDecls.set(node.name, node);
        this.classDeclsByModule.set(classDeclKey(module.name, node.name), node);
        this.classModules.set(node, module);
        this.classUris.set(node.name, moduleUri);
        const symbol = this.addSymbol({
          id: topLevelId(moduleUri, module.name, "class", node.name),
          name: node.name,
          kind: "class",
          type: { kind: "class", name: node.name, parent: node.parent, fields: [], methods: [], size: 2, vtable: {} },
          uri: moduleUri,
          range: node.range,
          selectionRange: node.nameRange,
          moduleName: module.name,
          defaultLibrary,
          decl: node,
        });
        this.define(node.name, symbol, imported);
      } else if (node.kind === "TypeDecl") {
        this.typeDecls.set(node.name, node);
        const symbol = this.addSymbol({
          id: topLevelId(moduleUri, module.name, "type", node.name),
          name: node.name,
          kind: "type",
          type: { kind: "interface", name: node.name, methods: node.methods.map((method) => method.name) },
          uri: moduleUri,
          range: node.range,
          selectionRange: node.nameRange,
          moduleName: module.name,
          defaultLibrary,
          decl: node,
        });
        this.define(node.name, symbol, imported);
      }
    }

    // Register aliases after class names, before any field or signature can
    // resolve them (including declarations appearing earlier in the source).
    for (const node of module.body) {
      if (node.kind !== "AliasDecl") continue;
      this.define(node.name, this.addSymbol({
        id: topLevelId(moduleUri, module.name, "alias", node.name),
        name: node.name, kind: "alias", type: UNKNOWN, uri: moduleUri,
        range: node.range, selectionRange: node.nameRange,
        moduleName: module.name, defaultLibrary, decl: node,
      }), imported);
    }
    for (const node of module.body) {
      if (node.kind !== "AliasDecl") continue;
      const target = this.resolveType(node.targetType);
      this.aliases.set(node.name, target);
      const symbol = this.lookup(node.name, new Set(["alias"]));
      if (symbol) symbol.type = target;
    }

    for (const node of module.body) {
      if (node.kind === "TypeDecl") {
        for (const method of node.methods) {
          const signature = this.signatureFor(method);
          this.addSymbol({
            id: memberId(moduleUri, node.name, "method", method.name, module.name),
            name: method.name,
            kind: "method",
            type: signature.returnType,
            uri: moduleUri,
            range: method.range,
            selectionRange: method.nameRange,
            className: node.name,
            moduleName: module.name,
            params: signature.params,
            returnType: signature.returnType,
            defaultLibrary,
            decl: method,
          });
        }
      }
    }

    for (const node of module.body) {
      if (node.kind === "FunctionDecl" && !node.isSkeleton) {
        const signature = this.signatureFor(node);
        const symbol = this.addSymbol({
          id: topLevelId(moduleUri, module.name, "function", node.name),
          name: node.name,
          kind: "function",
          type: signature.returnType,
          uri: moduleUri,
          range: node.range,
          selectionRange: node.nameRange,
          moduleName: module.name,
          params: signature.params,
          returnType: signature.returnType,
          defaultLibrary,
          decl: node,
        });
        this.define(node.name, symbol, imported);
      } else if (node.kind === "VarDecl") {
        const type = this.resolveType(node.typeExpr);
        const symbol = this.addSymbol({
          id: topLevelId(moduleUri, module.name, "global", node.name),
          name: node.name,
          kind: "global",
          type,
          uri: moduleUri,
          range: node.range,
          selectionRange: node.nameRange,
          moduleName: module.name,
          defaultLibrary,
          decl: node,
        });
        this.define(node.name, symbol, imported);
      }
    }
  }

  private validateTopLevel(module: ModuleDeclNode, importedModules: ModuleDeclNode[] = []): void {
    this.rememberImportedDeclarations(module, importedModules);
    const localNames = new Map<string, DeclNode>();
    const assemblyLabels = new Map<string, DeclNode>();
    for (const node of module.body) {
      if (!hasName(node)) {
        continue;
      }
      this.addUnsupportedReceiverNameDiagnostic(node.name, "top-level declaration", node.nameRange);
      if (node.name.startsWith("__")) {
        this.addDiagnostic(
          "vela.sem.reservedName",
          `top-level declaration '${node.name}' uses reserved internal prefix '__'`,
          node.nameRange,
          "rename the declaration; labels beginning with '__' are reserved for generated CPU code",
        );
      }
      if (node.kind === "ClassDecl" && node.name === "Storeable" && !this.isBuiltinStoreable(module)) {
        this.addDiagnostic(
          "vela.sem.reservedStoreable",
          "class 'Storeable' conflicts with the implicit Storeable base class",
          node.nameRange,
          "rename the class; Storeable is provided by stdlib/core/storeable.vl",
        );
      }
      const includedName = this.includedTopLevelNames.get(node.name);
      const localEntry = this.includedEntry(module, declKindDescription(node), node.nameRange);
      if (includedName
        && !sameIncludedEntry(includedName, localEntry)
        && this.markCollisionPair("top-level", node.name, includedName, localEntry)) {
        this.addDiagnostic(
          "vela.sem.includedTopLevelCollision",
          `top-level declaration '${node.name}' conflicts with included ${includedName.description}`,
          node.nameRange,
          "Vela currently emits a flat program namespace; rename one declaration or compile it separately",
          [{ message: "included declaration", range: includedName.range }],
        );
      }
      const previous = localNames.get(node.name);
      if (previous) {
        this.addDiagnostic(
          "vela.sem.duplicateTopLevel",
          `duplicate top-level declaration '${node.name}'`,
          node.nameRange,
          `'${node.name}' was already declared as a ${previous.kind}`,
          [{ message: "previous declaration", range: previous.range }],
        );
      } else {
        localNames.set(node.name, node);
      }
      for (const label of assemblyLabelsFor(node)) {
        if (label.name === "main" && !(node.kind === "FunctionDecl" && node.name === "main")) {
          this.addDiagnostic("vela.sem.flatAssemblyCollision", `assembly label 'main' for ${label.description} conflicts with the program entry label`, label.range, "rename the declaration");
        }
        if (label.name === "space") {
          this.addDiagnostic("vela.sem.flatAssemblyCollision", `assembly label 'space' for ${label.description} conflicts with the data section label`, label.range, "rename the declaration");
        }
        const includedLabel = this.includedAssemblyLabels.get(label.name);
        const localLabelEntry = this.includedEntry(module, label.description, label.range);
        if (includedLabel
          && !sameIncludedEntry(includedLabel, localLabelEntry)
          && this.markCollisionPair("assembly", label.name, includedLabel, localLabelEntry)) {
          this.addDiagnostic(
            "vela.sem.flatAssemblyCollision",
            `assembly label '${label.name}' for ${label.description} conflicts with included ${includedLabel.description}`,
            label.range,
            "Vela currently emits flat CPU labels; rename one declaration to avoid the collision",
            [{ message: "included declaration", range: includedLabel.range }],
          );
        }
        const previousLabel = assemblyLabels.get(label.name);
        if (previousLabel) {
          this.addDiagnostic(
            "vela.sem.flatAssemblyCollision",
            `assembly label '${label.name}' for ${label.description} conflicts with another declaration`,
            label.range,
            "Vela currently emits flat CPU labels; rename one declaration to avoid the collision",
            [{ message: "conflicting declaration", range: previousLabel.range }],
          );
        } else {
          assemblyLabels.set(label.name, node);
        }
      }
    }
    for (const node of module.body) {
      if (hasName(node)) {
        this.rememberIncludedTopLevel(node.name, this.includedEntry(module, declKindDescription(node), node.nameRange));
        for (const label of assemblyLabelsFor(node)) {
          this.rememberIncludedAssemblyLabel(label.name, this.includedEntry(module, label.description, label.range));
        }
      }
    }
  }

  private rememberImportedDeclarations(module: ModuleDeclNode, importedModules: ModuleDeclNode[]): void {
    for (const imported of importedModules) {
      for (const node of imported.body) {
        if (!hasName(node)) {
          continue;
        }
        const entry = this.includedEntry(imported, declKindDescription(node), node.nameRange);
        const previous = this.includedTopLevelNames.get(node.name);
        if (previous
          && !sameIncludedEntry(previous, entry)
          && this.markCollisionPair("top-level", node.name, previous, entry)) {
          this.addDiagnostic(
            "vela.sem.includedTopLevelCollision",
            `included ${entry.description} conflicts with included ${previous.description}`,
            module.nameRange,
            "Vela currently emits a flat program namespace; rename one declaration or compile it separately",
            [
              { message: "previous included declaration", range: previous.range },
              { message: "conflicting included declaration", range: entry.range },
            ],
          );
        }
        this.rememberIncludedTopLevel(node.name, entry);
        for (const label of assemblyLabelsFor(node)) {
          const labelEntry = this.includedEntry(imported, label.description, label.range);
          const previousLabel = this.includedAssemblyLabels.get(label.name);
          if (previousLabel
            && !sameIncludedEntry(previousLabel, labelEntry)
            && this.markCollisionPair("assembly", label.name, previousLabel, labelEntry)) {
            this.addDiagnostic(
              "vela.sem.flatAssemblyCollision",
              `included assembly label '${label.name}' for ${label.description} conflicts with included ${previousLabel.description}`,
              module.nameRange,
              "Vela currently emits flat CPU labels; rename one declaration to avoid the collision",
              [
                { message: "previous included declaration", range: previousLabel.range },
                { message: "conflicting included declaration", range: labelEntry.range },
              ],
            );
          }
          this.rememberIncludedAssemblyLabel(label.name, labelEntry);
        }
      }
    }
  }

  private includedEntry(module: ModuleDeclNode, description: string, range: VelaRange): IncludedEntry {
    const moduleKey = this.moduleKey(module);
    return {
      declarationKey: `${moduleKey}@${range.start.offset}:${range.end.offset}:${description}`,
      description,
      range,
    };
  }

  private markCollisionPair(namespace: "assembly" | "top-level", name: string, left: IncludedEntry, right: IncludedEntry): boolean {
    const pair = [left.declarationKey, right.declarationKey].sort();
    const key = `${namespace}:${name}:${pair[0]}|${pair[1]}`;
    if (this.reportedCollisionPairs.has(key)) {
      return false;
    }
    this.reportedCollisionPairs.add(key);
    return true;
  }

  private rememberIncludedTopLevel(name: string, entry: IncludedEntry): void {
    const previous = this.includedTopLevelNames.get(name);
    if (!previous) {
      this.includedTopLevelNames.set(name, entry);
    }
  }

  private rememberIncludedAssemblyLabel(name: string, entry: IncludedEntry): void {
    const previous = this.includedAssemblyLabels.get(name);
    if (!previous) {
      this.includedAssemblyLabels.set(name, entry);
    }
  }

  private expandTags(module: ModuleDeclNode): void {
    for (const node of module.body) {
      if (node.kind !== "ClassDecl" || this.processedTags.has(node)) {
        continue;
      }
      this.processedTags.add(node);
      const explicit = new Map(node.methods.filter((method) => !method.generated).map((method) => [method.name, method]));
      const generatedNames = new Set(node.methods.filter((method) => method.generated).map((method) => method.name));
      const generated: FunctionDeclNode[] = [];
      for (const field of node.fields) {
        for (let tagIndex = 0; tagIndex < field.tags.length; tagIndex++) {
          const tag = field.tags[tagIndex]!;
          if (tag === "static") {
            this.addDiagnostic("vela.sem.staticObjectScope", "[[static]] object declarations are only supported at module scope", field.tagRanges[tagIndex] ?? field.range);
            continue;
          }
          if (tag !== "get" && tag !== "set" && tag !== "visible") {
            this.addDiagnostic(
              "vela.sem.unknownTag",
              `unknown field tag '${tag}'`,
              field.tagRanges[tagIndex] ?? field.range,
              "the compiler ignores unrecognized field tags; supported LSP features use get, set, and visible",
              undefined,
              DiagnosticSeverity.Warning,
            );
            continue;
          }
          if (tag === "get") {
            const name = pascal("Get", field.name);
            const explicitMethod = explicit.get(name);
            if (explicitMethod) {
              this.addDiagnostic(
                "vela.sem.tagMethodCollision",
                `class '${node.name}': tag [[get]] on field '${field.name}' generates method '${name}()' which is already explicitly defined`,
                field.nameRange,
                undefined,
                [{ message: "explicit method", range: explicitMethod.nameRange }],
              );
              continue;
            }
            if (generatedNames.has(name)) {
              continue;
            }
            generatedNames.add(name);
            generated.push(makeGeneratedGetter(field, name));
          }
          if (tag === "set") {
            const name = pascal("Set", field.name);
            const explicitMethod = explicit.get(name);
            if (explicitMethod) {
              this.addDiagnostic(
                "vela.sem.tagMethodCollision",
                `class '${node.name}': tag [[set]] on field '${field.name}' generates method '${name}()' which is already explicitly defined`,
                field.nameRange,
                undefined,
                [{ message: "explicit method", range: explicitMethod.nameRange }],
              );
              continue;
            }
            if (generatedNames.has(name)) {
              continue;
            }
            generatedNames.add(name);
            generated.push(makeGeneratedSetter(field, name));
          }
        }
      }
      node.methods.push(...generated);
    }
  }

  private buildClassTypes(module: ModuleDeclNode): void {
    for (const node of module.body) {
      if (node.kind === "ClassDecl") {
        const clsType = this.ensureClassType(node.name, new Set(), node);
        const symbol = this.lookup(node.name, new Set(["class"]));
        if (symbol) {
          symbol.type = clsType;
        }
      }
    }
  }

  private ensureClassType(className: string, stack: Set<string>, knownDecl?: ClassDeclNode): VelaType {
    const cls = knownDecl ?? this.classDeclForName(className);
    const key = cls ? this.classTypeKey(cls) : className;
    if (!cls) {
      return { kind: "class", name: className, fields: [], methods: [], size: 2, vtable: {} };
    }
    if (stack.has(key)) {
      this.addDiagnostic("vela.sem.inheritanceCycle", `inheritance cycle detected involving '${className}'`, cls.nameRange);
      return { kind: "class", name: className, fields: [], methods: [], size: 2, vtable: {} };
    }
    const existing = this.classTypes.get(key);
    if (existing) {
      return existing;
    }
    stack.add(key);
    const parentName = this.effectiveClassParent(cls);
    const provisionalClassType: VelaType = {
      kind: "class",
      name: cls.name,
      parent: parentName,
      fields: [],
      methods: [],
      size: 2,
      vtable: {},
      canonicalBool: cls.name === "Bool" && this.classModules.get(cls) === this.canonicalBoolModule(),
    };
    this.classTypes.set(key, provisionalClassType);
    const classModule = this.classModules.get(cls);
    const classUri = (classModule ? this.env.moduleUri(classModule) : undefined) ?? this.classUris.get(cls.name) ?? this.parse.uri;
    const defaultLibrary = this.env.isDefaultLibraryUri(classUri);
    const classSymbol = this.classSymbolForDecl(cls);
    if (classSymbol) {
      this.classTypeSymbols.set(provisionalClassType, classSymbol);
    }
    const fields: ClassFieldInfo[] = [];
    let offset = 2;
    const vtable: Record<string, number> = {};
    const methodNames: string[] = [];
    if (parentName && this.classDeclForName(parentName)) {
      const parentSymbol = this.parentSymbolForClassDecl(cls, new Set(["class"]));
      const parentType = parentSymbol?.decl?.kind === "ClassDecl"
        ? this.ensureClassType(parentSymbol.name, stack, parentSymbol.decl)
        : this.ensureClassType(parentName, stack);
      if (parentType.kind === "class") {
        for (const field of parentType.fields) {
          fields.push(field);
        }
        offset = parentType.size;
        Object.assign(vtable, parentType.vtable);
        methodNames.push(...parentType.methods);
      }
    }
    const seenLocalFields = new Map<string, VarDeclNode>();
    for (const field of cls.fields) {
      if (field.name === IMPLICIT_RECEIVER_NAME) {
        this.addReservedReceiverNameDiagnostic("field", field.nameRange, `class '${cls.name}'`);
        continue;
      }
      if (this.addUnsupportedReceiverNameDiagnostic(field.name, "field", field.nameRange, `class '${cls.name}'`)) {
        continue;
      }
      const fieldType = this.resolveType(field.typeExpr);
      this.checkValueStorageType(fieldType, `field '${field.name}'`, field.nameRange);
      const previousLocalField = seenLocalFields.get(field.name);
      if (previousLocalField) {
        this.addDiagnostic(
          "vela.sem.duplicateField",
          `class '${cls.name}': duplicate field '${field.name}'`,
          field.nameRange,
          undefined,
          [{ message: "previous field", range: previousLocalField.nameRange }],
        );
      } else {
        seenLocalFields.set(field.name, field);
      }
      const inheritedField = fields.find((item) => item.name === field.name);
      if (inheritedField) {
        this.addDiagnostic(
          "vela.sem.inheritedFieldDuplicate",
          `class '${cls.name}': field '${field.name}' duplicates inherited field`,
          field.nameRange,
          "use a distinct field name; inherited fields are already present",
          [{ message: "inherited field", range: inheritedField.range }],
        );
      }
      fields.push({ name: field.name, type: fieldType, declaredType: field.typeExpr, range: field.nameRange, offset });
      offset += Math.max(1, typeSize(fieldType));
      this.addSymbol({
        id: memberId(classUri, cls.name, "field", field.name, classModule?.name),
        name: field.name,
        kind: "field",
        type: fieldType,
        uri: classUri,
        range: field.range,
        selectionRange: field.nameRange,
        className: cls.name,
        moduleName: classModule?.name,
        defaultLibrary,
        generated: field.generated,
        decl: field,
      });
    }
    const seenMethods = new Map<string, FunctionDeclNode>();
    for (const lifecycle of [cls.onAlloc, cls.onFree]) {
      if (!lifecycle) {
        continue;
      }
      const signature = this.signatureFor(lifecycle);
      this.addSymbol({
        id: memberId(classUri, cls.name, "method", lifecycle.name, classModule?.name),
        name: lifecycle.name,
        kind: "method",
        type: signature.returnType,
        uri: classUri,
        range: lifecycle.range,
        selectionRange: lifecycle.nameRange,
        className: cls.name,
        moduleName: classModule?.name,
        params: signature.params,
        returnType: signature.returnType,
        defaultLibrary,
        decl: lifecycle,
      });
    }
    for (const method of cls.methods) {
      this.addUnsupportedReceiverNameDiagnostic(method.name, "method", method.nameRange, `class '${cls.name}'`);
      const previousMethod = seenMethods.get(method.name);
      if (previousMethod) {
        this.addDiagnostic(
          "vela.sem.duplicateMethod",
          `class '${cls.name}': duplicate method '${method.name}'`,
          method.nameRange,
          undefined,
          [{ message: "previous method", range: previousMethod.nameRange }],
        );
      } else {
        seenMethods.set(method.name, method);
      }
      const inheritedSlot = vtable[method.name];
      vtable[method.name] = inheritedSlot ?? Object.keys(vtable).length;
      if (!methodNames.includes(method.name)) {
        methodNames.push(method.name);
      }
      const signature = this.signatureFor(method);
      this.addSymbol({
        id: memberId(classUri, cls.name, "method", method.name, classModule?.name),
        name: method.name,
        kind: "method",
        type: signature.returnType,
        uri: classUri,
        range: method.range,
        selectionRange: method.nameRange,
        className: cls.name,
        moduleName: classModule?.name,
        params: signature.params,
        returnType: signature.returnType,
        defaultLibrary,
        generated: method.generated,
        decl: method,
      });
    }
    const classType: VelaType = {
      kind: "class",
      name: cls.name,
      parent: parentName,
      fields,
      methods: methodNames,
      size: offset,
      vtable,
    };
    // Recursive signatures may already hold the provisional object. Complete
    // that same object so their field and method information stays canonical.
    Object.assign(provisionalClassType, classType);
    stack.delete(key);
    return provisionalClassType;
  }

  private validateInheritance(module: ModuleDeclNode): void {
    for (const node of module.body) {
      if (node.kind !== "ClassDecl") {
        continue;
      }
      if (node.parent === "Storeable") {
        this.addDiagnostic("vela.sem.explicitStoreable", `class '${node.name}' must not explicitly extend Storeable; all classes inherit Storeable implicitly`, node.parentRange ?? node.nameRange);
      }
      const parentSymbol = node.parent ? this.lookup(node.parent, new Set(["class", "type"])) : undefined;
      if (parentSymbol && node.parent && node.parentRange) {
        this.addReference(parentSymbol, node.parent, node.parentRange);
      }
      const hasVisibleParent = !node.parent || !!parentSymbol;
      if (node.parent && !hasVisibleParent) {
        this.addDiagnostic(
          "vela.sem.unknownParent",
          `class '${node.name}' extends unknown class or type '${node.parent}'`,
          node.parentRange ?? node.nameRange,
          didYouMean(node.parent, this.inheritableTypeNames()) ?? "use an existing class or type declaration as the parent",
        );
      }
      if (hasVisibleParent) {
        this.validateOverrides(node, parentSymbol);
        this.validateSkeletons(node, parentSymbol);
      }
    }
    for (const node of module.body) {
      if (node.kind === "TypeDecl") {
        const seen = new Map<string, FunctionDeclNode>();
        for (const method of node.methods) {
          this.addUnsupportedReceiverNameDiagnostic(method.name, "method", method.nameRange, `type '${node.name}'`);
          const previousMethod = seen.get(method.name);
          if (previousMethod) {
            this.addDiagnostic(
              "vela.sem.duplicateTypeMethod",
              `type '${node.name}': duplicate method '${method.name}'`,
              method.nameRange,
              undefined,
              [{ message: "previous type method", range: previousMethod.nameRange }],
            );
          } else {
            seen.set(method.name, method);
          }
          this.checkSignatureValueTypes(method);
        }
      }
    }
  }

  private validateOverrides(cls: ClassDeclNode, parentSymbol: VelaSymbol | undefined): void {
    if (!cls.parent || parentSymbol?.kind !== "class") {
      return;
    }
    for (const method of cls.methods) {
      const parentMethod = this.findMethodDeclForClassSymbol(parentSymbol, method.name);
      if (!parentMethod) {
        continue;
      }
      if (this.sameSignature(this.signatureFor(method), this.signatureFor(parentMethod))) {
        continue;
      }
      const expected = this.signatureFor(parentMethod);
      this.addDiagnostic(
        "vela.sem.invalidOverride",
        `class '${cls.name}' method '${method.name}' must match inherited signature ${sourceTypeToString(expected.returnType, expected.decl.returnType)}(${expected.params.map((param) => sourceTypeToString(param.type, param.declaredType)).join(", ")})`,
        method.nameRange,
        "overridden methods must keep the same return type and parameter types",
      );
    }
  }

  private validateSkeletons(cls: ClassDeclNode, parentSymbol: VelaSymbol | undefined): void {
    if (!cls.parent || parentSymbol?.kind !== "type" || parentSymbol.decl?.kind !== "TypeDecl") {
      return;
    }
    const parent = parentSymbol.decl;
    const methods = new Map(cls.methods.map((method) => [method.name, method]));
    for (const skeleton of parent.methods) {
      const impl = methods.get(skeleton.name);
      if (!impl) {
        this.addDiagnostic("vela.sem.missingSkeleton", `class '${cls.name}' must implement skeleton method '${skeleton.name}' from type '${parent.name}'`, cls.nameRange);
        continue;
      }
      if (!this.sameSignature(this.signatureFor(impl), this.signatureFor(skeleton))) {
        const expected = this.signatureFor(skeleton);
        this.addDiagnostic(
          "vela.sem.invalidSkeletonSignature",
          `class '${cls.name}' method '${impl.name}' must match skeleton signature ${sourceTypeToString(expected.returnType, expected.decl.returnType)}(${expected.params.map((param) => sourceTypeToString(param.type, param.declaredType)).join(", ")}) from type '${parent.name}'`,
          impl.nameRange,
          "use the same return type and parameter types as the skeleton method",
        );
      }
    }
  }

  private defineAliases(module: ModuleDeclNode): void {
    for (const node of module.body) {
      if (node.kind !== "AliasDecl") {
        continue;
      }
      const target = this.resolveType(node.targetType);
      this.aliases.set(node.name, target);
      const symbol = this.addSymbol({
        id: topLevelId(this.parse.uri, module.name, "alias", node.name),
        name: node.name,
        kind: "alias",
        type: target,
        uri: this.parse.uri,
        range: node.range,
        selectionRange: node.nameRange,
        moduleName: module.name,
        decl: node,
      });
      this.define(node.name, symbol);
    }
  }

  private defineValues(module: ModuleDeclNode): void {
    for (const node of module.body) {
      if (node.kind === "VarDecl") {
        const type = this.resolveType(node.typeExpr);
        this.checkValueStorageType(type, `global variable '${node.name}'`, node.nameRange);
        const symbol = this.addSymbol({
          id: topLevelId(this.parse.uri, module.name, "global", node.name),
          name: node.name,
          kind: "global",
          type,
          uri: this.parse.uri,
          range: node.range,
          selectionRange: node.nameRange,
          moduleName: module.name,
          decl: node,
        });
        this.define(node.name, symbol);
      } else if (node.kind === "FunctionDecl") {
        const signature = this.signatureFor(node);
        const symbol = this.addSymbol({
          id: topLevelId(this.parse.uri, module.name, "function", node.name),
          name: node.name,
          kind: "function",
          type: signature.returnType,
          uri: this.parse.uri,
          range: node.range,
          selectionRange: node.nameRange,
          moduleName: module.name,
          params: signature.params,
          returnType: signature.returnType,
          decl: node,
        });
        this.functions.set(node.name, { ...signature, symbol });
        this.define(node.name, symbol);
      }
    }
  }

  private checkTopLevelBodies(module: ModuleDeclNode): void {
    for (const node of module.body) {
      if (node.kind === "VarDecl") {
        this.checkGlobalVar(node);
      } else if (node.kind === "FunctionDecl") {
        this.checkFunction(node, this.lookup(node.name, new Set(["function"])));
      } else if (node.kind === "ClassDecl") {
        this.checkClass(node);
      }
    }
  }

  private checkGlobalVar(node: VarDeclNode): void {
    node.tags.forEach((tag, index) => {
      if (!MODULE_TAG_NAMES.includes(tag as (typeof MODULE_TAG_NAMES)[number]) && tag !== "visible") {
        this.addDiagnostic(
          "vela.sem.unknownTag",
          `unknown module declaration tag '${tag}'`,
          node.tagRanges[index] ?? node.range,
          "the compiler ignores tags other than static and visible on module-level declarations",
          undefined,
          DiagnosticSeverity.Warning,
        );
      }
    });
    const type = this.resolveType(node.typeExpr);
    if (node.tags.includes("static")) {
      if (type.kind !== "ptr" || type.inner.kind !== "class" || node.initializer?.kind !== "InitExpr") {
        this.addDiagnostic("vela.sem.staticObjectInitializer", "[[static]] requires a concrete class reference initialized with Init<Class>(...)", node.range);
      }
      if (node.initializer?.kind === "InitExpr") {
        for (const argument of node.initializer.kwargs) {
          if (!this.isStaticArgument(argument.value)) this.addDiagnostic("vela.sem.staticObjectArgument", "static object arguments must be literals or static object references", argument.value.range);
        }
      }
    }
    if (node.initializer) {
      const initType = this.checkExpr(node.initializer);
      this.checkInitializerCompatible(type, initType, node.initializer, node.typeExpr);
      if (type.kind !== "unknown" && initType.kind !== "unknown" && !node.tags.includes("static") && !this.isStaticGlobalInitializer(type, node.initializer)) {
        this.addDiagnostic(
          "vela.sem.dynamicGlobalInitializer",
          `global initializer for '${node.name}' must be a static literal`,
          node.initializer.range,
          "use an integer, char, float, or null literal; initialize dynamic values in a function",
        );
      }
    }
  }

  private checkClass(cls: ClassDeclNode): void {
    this.currentClass = cls;
    this.pushScope(cls.name);
    const classType = this.ensureClassType(cls.name, new Set(), cls);
    if (classType.kind === "class") {
      const selfType = { kind: "ptr", inner: classType } satisfies VelaType;
      this.define("self", this.syntheticClassSymbol(cls, "self", selfType));
      for (const field of classType.fields) {
        if (field.name === IMPLICIT_RECEIVER_NAME) {
          continue;
        }
        const fieldSymbol = this.symbolForClassField(cls.name, field.name) ?? makeLocalSymbol(field.name, "field", field.type, field.range, this.parse.uri);
        this.define(field.name, fieldSymbol);
      }
    }
    if (cls.onAlloc) {
      this.checkFunction(cls.onAlloc, this.symbolForClassMethod(cls.name, "OnAlloc"));
    }
    if (cls.onFree) {
      this.checkFunction(cls.onFree, this.symbolForClassMethod(cls.name, "OnFree"));
    }
    for (const method of cls.methods) {
      if (method.generated) {
        continue;
      }
      this.checkFunction(method, this.symbolForClassMethod(cls.name, method.name));
    }
    this.popScope();
    this.currentClass = undefined;
  }

  private checkFunction(fn: FunctionDeclNode, symbol?: VelaSymbol): void {
    if (fn.isSkeleton) {
      return;
    }
    this.currentFunction = fn;
    this.currentFunctionSymbol = symbol;
    this.pushScope(fn.name);
    const seenParams = new Map<string, ParamDeclNode>();
    for (const param of fn.params) {
      const paramType = this.resolveType(param.typeExpr);
      this.checkValueStorageType(paramType, `parameter '${param.name}'`, param.nameRange);
      const reservedReceiver = this.currentClass && param.name === IMPLICIT_RECEIVER_NAME;
      if (reservedReceiver) {
        this.addReservedReceiverNameDiagnostic("parameter", param.nameRange, `function '${fn.name}'`);
      }
      const unsupportedReceiver = this.addUnsupportedReceiverNameDiagnostic(param.name, "parameter", param.nameRange, `function '${fn.name}'`);
      const previous = seenParams.get(param.name);
      if (previous) {
        this.addDiagnostic(
          "vela.sem.duplicateParameter",
          `function '${fn.name}': duplicate parameter '${param.name}'`,
          param.nameRange,
          undefined,
          [{ message: "previous parameter", range: previous.nameRange }],
        );
      } else {
        seenParams.set(param.name, param);
      }
      if (reservedReceiver || unsupportedReceiver) {
        continue;
      }
      const paramSymbol = this.addSymbol({
        id: paramSymbolId(this.parse.uri, fn, param),
        name: param.name,
        kind: "param",
        type: paramType,
        uri: this.parse.uri,
        range: param.range,
        selectionRange: param.nameRange,
        moduleName: this.currentModule?.name,
        className: this.currentClass?.name,
        decl: param,
      });
      this.define(param.name, paramSymbol);
    }
    for (const stmt of fn.body) {
      this.checkStmt(stmt);
    }
    const returnType = this.resolveType(fn.returnType);
    if (returnType.kind !== "unknown" && returnType.kind !== "void" && !this.blockAlwaysReturns(fn.body)) {
      this.addDiagnostic(
        "vela.sem.missingReturn",
        `function '${fn.name}' must return ${sourceTypeToString(returnType, fn.returnType)} on all paths`,
        fn.nameRange,
        "add a return statement or change the function return type to U0",
      );
    }
    this.popScope();
    this.currentFunction = undefined;
    this.currentFunctionSymbol = undefined;
  }

  private checkStmt(stmt: StmtNode): void {
    switch (stmt.kind) {
      case "VarDecl":
        this.checkLocalVar(stmt);
        break;
      case "Assignment":
        this.checkAssignment(stmt);
        break;
      case "ReturnStmt":
        this.checkReturn(stmt);
        break;
      case "IfStmt":
        this.checkCondition("if", stmt.condition);
        this.pushScope("if");
        stmt.thenBody.forEach((child) => this.checkStmt(child));
        this.popScope();
        if (stmt.elseBody.length > 0) {
          this.pushScope("else");
          stmt.elseBody.forEach((child) => this.checkStmt(child));
          this.popScope();
        }
        break;
      case "ForStmt":
        this.pushScope("for");
        if (stmt.init) {
          this.checkStmt(stmt.init);
        }
        if (stmt.condition) {
          this.checkCondition("for", stmt.condition);
        }
        if (stmt.update) {
          this.checkStmt(stmt.update);
        }
        stmt.body.forEach((child) => this.checkStmt(child));
        this.popScope();
        break;
      case "WhileStmt":
        this.checkCondition("while", stmt.condition);
        this.pushScope("while");
        stmt.body.forEach((child) => this.checkStmt(child));
        this.popScope();
        break;
      case "ExprStmt":
        this.warnUnusedValue(stmt.expr, this.checkExpr(stmt.expr));
        break;
      case "FreeStmt": {
        const type = this.checkExpr(stmt.expr);
        if (type.kind === "unknown") {
          break;
        }
        if (type.kind !== "ptr") {
          this.addDiagnostic("vela.sem.freeNonPointer", `Free expects a pointer, got ${typeToString(type)}`, stmt.expr.range, "only values returned by Malloc, Init<T>, null, or pointer expressions can be freed");
        } else if (type.inner.kind === "class" && !(stmt.expr.kind === "IdentifierExpr" && this.staticRoot(stmt.expr))) {
          const classSymbol = this.classSymbolForType(type.inner);
          const onFree = classSymbol ? this.symbolForClassMethodSymbol(classSymbol, "OnFree") : this.symbolForClassMethod(type.inner.name, "OnFree");
          if (onFree) {
            this.addCallEdge(onFree, stmt.range);
          }
        }
        break;
      }
      case "PrintStmt":
        if (stmt.fmt) {
          this.addDiagnostic("vela.sem.printArity", "Print expects 1 argument, got 2", stmt.fmt.range, "Print currently supports only Print(value)");
        }
        this.checkExpr(stmt.value);
        break;
      case "AsmBlock":
        this.checkAsm(stmt);
        break;
      case "BlockStmt":
        this.pushScope("block");
        stmt.body.forEach((child) => this.checkStmt(child));
        this.popScope();
        break;
    }
  }

  private checkLocalVar(node: VarDeclNode): void {
    const type = this.resolveType(node.typeExpr);
    this.checkValueStorageType(type, `local variable '${node.name}'`, node.nameRange);
    const reservedReceiver = this.currentClass && node.name === IMPLICIT_RECEIVER_NAME;
    if (reservedReceiver) {
      this.addReservedReceiverNameDiagnostic("local variable", node.nameRange);
    }
    const unsupportedReceiver = this.addUnsupportedReceiverNameDiagnostic(node.name, "local variable", node.nameRange);
    const previous = this.currentScope.symbols.get(node.name);
    if (previous) {
      this.addDiagnostic(
        "vela.sem.duplicateLocal",
        `duplicate local declaration '${node.name}'`,
        node.nameRange,
        `'${node.name}' is already declared in this scope`,
        [{ message: "previous declaration in this scope", range: previous.selectionRange }],
      );
    }
    if (node.initializer) {
      const initType = this.checkExpr(node.initializer);
      if (type.kind === "unknown" || initType.kind === "unknown") {
        this.checkInitializerCompatible(type, initType, node.initializer, node.typeExpr);
      } else if (isBoolLike(type) && !isBoolLike(initType) && !this.typesCompatible(type, initType)) {
        this.addDiagnostic("vela.sem.boolInitializer", `cannot initialise ${sourceTypeToString(type, node.typeExpr)} from ${typeToString(initType)}; use true, false, or a comparison`, node.initializer.range);
      } else if (isBoolLike(initType) && !isBoolLike(type) && !this.typesCompatible(type, initType)) {
        this.addDiagnostic("vela.sem.boolAssignment", `cannot assign Bool to ${sourceTypeToString(type, node.typeExpr)}`, node.initializer.range);
      } else {
        this.checkInitializerCompatible(type, initType, node.initializer, node.typeExpr);
      }
    }
    if (reservedReceiver || unsupportedReceiver) {
      return;
    }
    const symbol = this.addSymbol({
      id: localId(this.parse.uri, this.currentFunction?.name ?? "<module>", "local", node.name, node.nameRange.start.offset),
      name: node.name,
      kind: "local",
      type,
      uri: this.parse.uri,
      range: node.range,
      selectionRange: node.nameRange,
      moduleName: this.currentModule?.name,
      className: this.currentClass?.name,
      decl: node,
    });
    this.define(node.name, symbol);
  }

  private checkAssignment(stmt: AssignmentStmtNode): void {
    if (!isLvalue(stmt.target)) {
      this.addDiagnostic("vela.sem.invalidAssignmentTarget", `assignment '${stmt.op}' requires an assignable target`, stmt.target.range, "assign to a variable, field, pointer dereference, or indexed pointer element");
    }
    const targetType = this.checkExpr(stmt.target, true);
    if (this.staticRoot(stmt.target)) this.addDiagnostic("vela.sem.staticObjectWrite", "cannot reassign or mutate a static object directly", stmt.target.range, "bind the reference to a local variable to rebind it; static object storage is immutable");
    const valueType = this.checkExpr(stmt.value);
    if (targetType.kind === "unknown" || valueType.kind === "unknown") {
      return;
    }
    if (isBoolLike(targetType) && !isBoolLike(valueType) && !this.typesCompatible(targetType, valueType)) {
      this.addDiagnostic("vela.sem.boolAssignment", `cannot assign ${typeToString(valueType)} to ${sourceTypeToString(targetType, stmt.target.declaredType)}; use true, false, or a comparison`, stmt.value.range);
      return;
    }
    if (isBoolLike(valueType) && !isBoolLike(targetType) && !this.typesCompatible(targetType, valueType)) {
      this.addDiagnostic("vela.sem.boolAssignment", `cannot assign Bool to ${sourceTypeToString(targetType, stmt.target.declaredType)}`, stmt.value.range);
      return;
    }
    if (this.hasOutOfRangeLiteralForSameIntType(targetType, valueType, stmt.value)) {
      return;
    }
    if (!this.argumentCompatible(targetType, valueType, stmt.value)) {
      this.addDiagnostic("vela.sem.incompatibleAssignment", `cannot assign ${this.actualTypeDescription(valueType, stmt.value, targetType)} to ${sourceTypeToString(targetType, stmt.target.declaredType)}`, stmt.value.range, this.compatibilityHint(targetType, valueType));
    }
  }

  private checkReturn(stmt: ReturnStmtNode): void {
    const expected = this.currentFunction ? this.resolveType(this.currentFunction.returnType) : U0;
    if (stmt.value) {
      const actual = this.checkExpr(stmt.value);
      if (expected.kind === "void") {
        this.addDiagnostic("vela.sem.returnValueInVoid", `function '${this.currentFunction?.name ?? "<unknown>"}' returns U0 and must not return a value`, stmt.value.range, "use 'ret;' or change the function return type");
      } else if (this.hasOutOfRangeLiteralForSameIntType(expected, actual, stmt.value)) {
        return;
      } else if (!this.argumentCompatible(expected, actual, stmt.value)) {
        this.addDiagnostic("vela.sem.incompatibleReturn", `function '${this.currentFunction?.name ?? "<unknown>"}' returns ${sourceTypeToString(expected, this.currentFunction?.returnType)}, got ${this.actualTypeDescription(actual, stmt.value, expected)}`, stmt.value.range, this.compatibilityHint(expected, actual, "return a value compatible with the function declaration"));
      }
    } else if (expected.kind !== "unknown" && expected.kind !== "void") {
      this.addDiagnostic("vela.sem.returnMissingValue", `function '${this.currentFunction?.name ?? "<unknown>"}' must return ${sourceTypeToString(expected, this.currentFunction?.returnType)}`, stmt.range, "return a value or change the function return type to U0");
    }
  }

  private checkCondition(kind: "if" | "while" | "for", expr: ExprNode): void {
    const type = this.checkExpr(expr);
    if (isBoolLike(type)) this.booleanResultType(expr.range);
    if (type.kind !== "unknown" && !isBoolLike(type)) {
      this.addDiagnostic(`vela.sem.${kind}Condition`, `${kind} condition must be Bool, got ${typeToString(type)}; use a comparison (e.g. ${kind === "for" ? "i < n" : "x != 0"})`, expr.range);
    }
  }

  private checkAsm(stmt: AsmBlockNode): void {
    for (const binding of stmt.bindings) {
      if (binding.tags.length === 0) {
        this.addDiagnostic(
          "vela.sem.invalidAsmTag",
          "ASM binding must have an 'in' or 'out' direction tag",
          binding.range,
          "use [[in]] for an input or [[out]] for an output",
        );
      }
      binding.tags.forEach((tag, index) => {
        if (!ASM_TAG_NAMES.includes(tag as (typeof ASM_TAG_NAMES)[number])) {
          this.addDiagnostic("vela.sem.invalidAsmTag", `ASM binding tag must be 'in' or 'out', got '${tag}'`, binding.tagRanges[index] ?? binding.range, "use [[in]] for input bindings and [[out]] for output bindings");
        }
      });
      if (!ASM_REGISTER_NAMES.includes(binding.register as (typeof ASM_REGISTER_NAMES)[number])) {
        this.addDiagnostic("vela.sem.invalidAsmRegister", `ASM binding register must be R0..R9, got '${binding.register}'`, binding.registerRange, "use a concrete general-purpose register such as R0 or R1");
      }
      if (this.addUnsupportedReceiverNameDiagnostic(binding.variable, "ASM binding variable", binding.variableRange)) {
        continue;
      }
      const symbol = this.lookup(binding.variable, new Set(["local", "param", "global", "field"]));
      if (!symbol) {
        this.undefined("ASM binding variable", binding.variable, binding.variableRange, this.visibleNames(new Set(["local", "param", "global", "field"])));
      } else {
        const input = binding.tags.includes("in");
        const output = binding.tags.includes("out");
        if (input || !output) {
          this.addReference(symbol, binding.variable, binding.variableRange);
        }
        if (output) {
          this.addReference(symbol, binding.variable, binding.variableRange, true);
        }
      }
    }
    this.checkAsmBody(stmt);
  }

  /** The code generator's inline ASM rules (cpu_target.py), with its messages. */
  private checkAsmBody(stmt: AsmBlockNode): void {
    const lines = asmLines(stmt.bodyTokens);
    const problems: AsmProblem[] = [];
    const local = asmLabels(lines, problems);
    lines.forEach((line) => asmShiftProblems(line, problems));
    for (const reference of asmNonlocalReferences(lines, local)) {
      if ((this.inlineAsmLabelDefinitions().get(reference.name) ?? 0) > 1) {
        problems.push({ message: `ambiguous nonlocal inline ASM label '${reference.name}'`, range: reference.range });
      }
    }
    for (const problem of problems) {
      this.addDiagnostic("vela.sem.invalidInlineAsm", problem.message, problem.range);
    }
  }

  /**
   * Number of ASM blocks defining each label across this file's modules and their imports. The
   * compiler resolves a nonlocal label among every compiled block; it raises the ambiguity only
   * for reachable code, the LSP for every block.
   */
  private inlineAsmLabelDefinitions(): Map<string, number> {
    if (!this.asmLabelDefinitions) {
      const modules = new Set(this.parse.program.modules.flatMap((module) => [module, ...this.importClosure(module)]));
      this.asmLabelDefinitions = new Map();
      for (const block of collectAsmBlocks([...modules])) {
        for (const name of asmLabels(asmLines(block.bodyTokens), []).keys()) {
          this.asmLabelDefinitions.set(name, (this.asmLabelDefinitions.get(name) ?? 0) + 1);
        }
      }
    }
    return this.asmLabelDefinitions;
  }

  /**
   * Compiler warning for an expression statement whose value is thrown away: a call whose
   * result is not U0 has its return value ignored; an expression with no call, Init, Malloc
   * or increment anywhere inside it does nothing at all. Unknown types stay silent, since
   * the expression already has an error or is still being typed.
   */
  private warnUnusedValue(expr: ExprNode, type: VelaType): void {
    if (type.kind === "unknown") {
      return;
    }
    if (expr.kind === "CallExpr" || expr.kind === "MethodCallExpr" || expr.kind === "InitExpr" || expr.kind === "MallocExpr") {
      if (type.kind !== "void") {
        this.addDiagnostic(
          "vela.sem.unusedResult",
          `return value of ${callDisplay(expr)} is ignored`,
          expr.range,
          "store the result in a variable, or remove the call if it is not needed",
          undefined,
          DiagnosticSeverity.Warning,
        );
      }
    } else if (!hasSideEffect(expr)) {
      this.addDiagnostic(
        "vela.sem.noEffect",
        "statement has no effect",
        expr.range,
        "the expression computes a value that is never used",
        undefined,
        DiagnosticSeverity.Warning,
      );
    }
  }

  private checkExpr(expr: ExprNode, write = false): VelaType {
    // Parsed documents can be analyzed again after an imported signature edit.
    // Source metadata belongs to this analysis, just like inferredType.
    delete expr.declaredType;
    let type: VelaType = UNKNOWN;
    switch (expr.kind) {
      case "IntLiteral":
        if (expr.value < 0 || expr.value > 0xffff) {
          this.addDiagnostic("vela.sem.integerOutOfRange", `integer literal ${expr.value} is outside the 16-bit range`, expr.range, "use a value between 0 and 65535");
        }
        type = expr.value <= 0x7fff ? I16 : U16;
        break;
      case "FloatLiteral":
        type = F16;
        break;
      case "StringLiteral":
        type = { kind: "ptr", inner: U8 };
        break;
      case "CharLiteral":
        if ((expr.value.codePointAt(0) ?? 0) > 0xff) {
          this.addDiagnostic("vela.sem.charOutOfRange", `char literal is outside the U8 range`, expr.range, "Char is U8; use a character with codepoint 0..255");
        }
        type = U8;
        break;
      case "NullLiteral":
        type = NULL_PTR;
        break;
      case "IdentifierExpr": {
        if (this.addUnsupportedReceiverNameDiagnostic(expr.name, "receiver", expr.nameRange)) {
          type = UNKNOWN;
          break;
        }
        const symbol = this.lookup(expr.name, new Set(["local", "param", "global", "field"]));
        if (!symbol) {
          const other = this.lookup(expr.name);
          if (other) {
            this.addDiagnostic("vela.sem.notAValue", `'${expr.name}' is a ${other.kind}, not a value`, expr.nameRange, "use variables, parameters, fields, or call functions with parentheses");
          } else {
            this.undefined("identifier", expr.name, expr.nameRange, this.visibleNames());
          }
          type = UNKNOWN;
        } else {
          this.addReference(symbol, expr.name, expr.nameRange, write);
          this.expressionSymbols.set(expr, symbol);
          expr.declaredType = symbol.declaredType;
          type = symbol.type;
          if (["true", "false"].includes(expr.name) && symbol.decl && this.canonicalBoolModule()?.body.includes(symbol.decl as DeclNode)) {
            this.booleanResultType(expr.range);
          }
        }
        break;
      }
      case "BinaryExpr":
        type = this.checkBinary(expr);
        break;
      case "UnaryExpr":
        type = this.checkUnary(expr, write);
        break;
      case "CallExpr":
        type = this.checkCall(expr);
        break;
      case "MethodCallExpr":
        type = this.checkMethodCall(expr);
        break;
      case "FieldAccessExpr":
        type = this.checkFieldAccess(expr, write);
        break;
      case "IndexExpr": {
        const objectType = this.checkExpr(expr.obj);
        const indexType = this.checkExpr(expr.index);
        if (objectType.kind === "unknown") {
          type = UNKNOWN;
        } else if (objectType.kind !== "ptr") {
          this.addDiagnostic("vela.sem.indexNonPointer", `indexing requires a pointer, got ${typeToString(objectType)}`, expr.obj.range, "index only Ptr<T> values");
          type = UNKNOWN;
        } else if (objectType.inner.kind === "void") {
          this.addDiagnostic("vela.sem.indexVoidPointer", "cannot index Ptr<U0>", expr.obj.range, "cast the pointer to Ptr<T> with a concrete element type first");
          type = UNKNOWN;
        } else {
          type = objectType.inner;
        }
        if (indexType.kind !== "unknown" && !isInteger(indexType)) {
          this.addDiagnostic("vela.sem.pointerIndexType", `pointer index must be an integer, got ${typeToString(indexType)}`, expr.index.range);
        }
        break;
      }
      case "DerefExpr": {
        const operandType = this.checkExpr(expr.operand);
        if (operandType.kind === "unknown") {
          type = UNKNOWN;
        } else if (operandType.kind !== "ptr") {
          this.addDiagnostic("vela.sem.derefNonPointer", `dereference requires a pointer, got ${typeToString(operandType)}`, expr.operand.range, "use '*' only on Ptr<T> values");
          type = UNKNOWN;
        } else if (operandType.inner.kind === "void") {
          this.addDiagnostic("vela.sem.derefVoidPointer", "cannot dereference Ptr<U0>", expr.operand.range, "cast the pointer to Ptr<T> with a concrete element type first");
          type = UNKNOWN;
        } else {
          type = operandType.inner;
        }
        break;
      }
      case "AddressOfExpr": {
        const operandType = this.checkExpr(expr.operand);
        const operand = expr.operand;
        if (operand.kind === "IdentifierExpr" && this.staticRoot(operand)) {
          this.addDiagnostic("vela.sem.staticObjectAddress", "cannot take the writable binding address of a static object", expr.range);
        }
        if (operand.kind === "IdentifierExpr") {
          const symbol = this.lookup(operand.name);
          if (symbol && symbol.kind !== "global" && symbol.kind !== "field") {
            this.addDiagnostic("vela.sem.addressOfLocal", `cannot take address of local or parameter '${operand.name}'; only globals, fields, dereferences and indexed pointers are addressable`, expr.range);
          }
        } else if (!["DerefExpr", "FieldAccessExpr", "IndexExpr"].includes(operand.kind)) {
          this.addDiagnostic("vela.sem.addressOfNonAddressable", "address-of requires an addressable expression", expr.range);
        }
        type = { kind: "ptr", inner: operandType };
        break;
      }
      case "InitExpr":
        type = this.checkInit(expr);
        break;
      case "MallocExpr":
        type = this.checkMalloc(expr);
        break;
      case "SizeOfExpr":
        this.resolveType(expr.targetType);
        type = U16;
        break;
      case "CastExpr":
        type = this.checkCast(expr);
        break;
      case "MultiDispatchExpr":
        type = this.checkMultiDispatch(expr);
        break;
      case "MissingExpr":
        type = UNKNOWN;
        break;
    }
    expr.inferredType = type;
    this.expressionTypes.push({ range: expr.range, type });
    return type;
  }

  private checkBinary(expr: BinaryExprNode): VelaType {
    const left = this.checkExpr(expr.left);
    const right = this.checkExpr(expr.right);
    if (["==", "!=", "<", ">", "<=", ">="].includes(expr.op)) {
      this.checkComparison(expr.op, left, right, expr);
      return this.booleanResultType(expr.range);
    }
    if (expr.op === "&&" || expr.op === "||") {
      if (left.kind !== "unknown" && !isBoolLike(left)) {
        this.addDiagnostic("vela.sem.logicalOperand", `left operand of '${expr.op}' must be Bool, got ${typeToString(left)}`, expr.left.range);
      }
      if (right.kind !== "unknown" && !isBoolLike(right)) {
        this.addDiagnostic("vela.sem.logicalOperand", `right operand of '${expr.op}' must be Bool, got ${typeToString(right)}`, expr.right.range);
      }
      return this.booleanResultType(expr.range);
    }
    if (["+", "-", "*", "/", "%"].includes(expr.op)) {
      let invalidOperand = false;
      if (left.kind !== "unknown" && !isNumeric(left)) {
        this.addDiagnostic("vela.sem.arithmeticOperand", `left operand of '${expr.op}' must be numeric, got ${typeToString(left)}`, expr.left.range, "use arithmetic only with integer or F16 values");
        invalidOperand = true;
      }
      if (right.kind !== "unknown" && !isNumeric(right)) {
        this.addDiagnostic("vela.sem.arithmeticOperand", `right operand of '${expr.op}' must be numeric, got ${typeToString(right)}`, expr.right.range, "use arithmetic only with integer or F16 values");
        invalidOperand = true;
      }
      const invalidModulo = expr.op === "%"
        && ((left.kind !== "unknown" && isFloat(left)) || (right.kind !== "unknown" && isFloat(right)));
      if (invalidModulo) {
        this.addDiagnostic("vela.sem.moduloFloat", "operator '%' requires integer operands", expr.range, "use '/' for F16 division; modulo is integer-only");
      }
      if (left.kind === "unknown" || right.kind === "unknown" || invalidOperand || invalidModulo) {
        return UNKNOWN;
      }
      const common = this.numericCommonType(left, right, expr.left, expr.right);
      if (!common) {
        this.addDiagnostic("vela.sem.incompatibleNumericOperands", `operator '${expr.op}' requires compatible numeric operands, got ${typeToString(left)} and ${typeToString(right)}`, expr.range, "use Cast<T>(expr) when signedness conversion is intentional");
        return UNKNOWN;
      }
      return common;
    }
    return left;
  }

  private checkUnary(expr: UnaryExprNode, write: boolean): VelaType {
    const operand = this.checkExpr(expr.operand, write || expr.op.startsWith("post"));
    if (expr.op === "!") {
      if (operand.kind !== "unknown" && !isBoolLike(operand)) {
        this.addDiagnostic("vela.sem.notOperand", `operand of '!' must be Bool, got ${typeToString(operand)}`, expr.operand.range);
      }
      return this.booleanResultType(expr.range);
    }
    if (expr.op === "post++" || expr.op === "post--") {
      if (this.staticRoot(expr.operand)) this.addDiagnostic("vela.sem.staticObjectWrite", "cannot mutate a static object directly", expr.operand.range);
      if (!isLvalue(expr.operand)) {
        this.addDiagnostic("vela.sem.incrementTarget", `operator '${expr.op.slice(-2)}' requires an assignable target`, expr.operand.range, "use increment or decrement on variables, fields, dereferences, or indexed elements");
      }
      if (operand.kind !== "unknown" && !isInteger(operand)) {
        this.addDiagnostic("vela.sem.incrementInteger", `operator '${expr.op.slice(-2)}' requires an integer target, got ${typeToString(operand)}`, expr.operand.range);
      }
      return operand;
    }
    if (expr.op === "-") {
      if (operand.kind !== "unknown" && !isNumeric(operand)) {
        this.addDiagnostic("vela.sem.unaryMinus", `operator '-' requires a numeric operand, got ${typeToString(operand)}`, expr.operand.range);
      }
      const literal = intLiteralValue(expr);
      if (literal !== undefined && !intFits(literal, I16)) {
        this.addDiagnostic("vela.sem.integerOutOfRange", `integer literal ${literal} is outside the I16 range`, expr.range, "use a value between -32768 and 32767");
      }
      return literal !== undefined ? I16 : operand;
    }
    return operand;
  }

  private checkCall(expr: CallExprNode): VelaType {
    if (expr.callee.kind !== "IdentifierExpr") {
      this.addDiagnostic("vela.sem.nonIdentifierCall", "call target must be a function name", expr.callee.range);
      return UNKNOWN;
    }
    if (this.addUnsupportedReceiverNameDiagnostic(expr.callee.name, "function", expr.callee.nameRange)) {
      expr.args.forEach((arg) => this.checkExpr(arg));
      return UNKNOWN;
    }
    const symbol = this.lookup(expr.callee.name, new Set(["function"]));
    const argTypes = expr.args.map((arg) => this.checkExpr(arg));
    if (!symbol) {
      const other = this.lookup(expr.callee.name);
      if (other) {
        this.addDiagnostic("vela.sem.notFunction", `'${expr.callee.name}' is a ${other.kind}, not a function`, expr.callee.nameRange);
      } else {
        this.undefined("function", expr.callee.name, expr.callee.nameRange, this.visibleNames(new Set(["function"])));
      }
      return UNKNOWN;
    }
    this.addReference(symbol, expr.callee.name, expr.callee.nameRange);
    this.addCallEdge(symbol, expr.callee.nameRange);
    this.checkArity(symbol.name, symbol.params?.length ?? 0, expr.args.length, expr.range);
    this.checkArgumentTypes(symbol.name, symbol.params ?? [], argTypes, expr.args);
    expr.declaredType = symbol.declaredType;
    return symbol.returnType ?? symbol.type;
  }

  private checkMethodCall(expr: MethodCallExprNode): VelaType {
    const objectType = this.checkExpr(expr.obj);
    for (const arg of expr.args) {
      this.checkExpr(arg);
    }
    if (objectType.kind === "unknown") {
      return UNKNOWN;
    }
    const actual = objectType.kind === "ptr" ? objectType.inner : objectType;
    if (actual.kind === "unknown") {
      return UNKNOWN;
    }
    const boxed = primitiveBoxedSuggestion(actual);
    if (boxed) {
      this.addDiagnostic("vela.sem.primitiveMethod", `primitive type '${typeToString(actual)}' has no methods; use the boxed type '${boxed}' instead`, expr.methodRange);
      return UNKNOWN;
    }
    if (actual.kind !== "class") {
      this.addDiagnostic("vela.sem.methodNonClass", `method call requires a class instance, got ${typeToString(objectType)}`, expr.obj.range, "use methods only on class values or Ptr<Class> values");
      return UNKNOWN;
    }
    const classSymbol = this.classSymbolForType(actual);
    const method = classSymbol ? this.findMethodDeclForClassSymbol(classSymbol, expr.method) : this.findMethodDecl(actual.name, expr.method);
    if (!method) {
      this.undefined("method", expr.method, expr.methodRange, this.classMethodNames(actual.name), `type '${actual.name}'`);
      return UNKNOWN;
    }
    const signature = this.signatureFor(method);
    const methodSymbol = classSymbol ? this.symbolForClassMethodSymbol(classSymbol, method.name) : this.symbolForClassMethod(actual.name, method.name);
    if (methodSymbol) {
      this.addReference(methodSymbol, expr.method, expr.methodRange);
      this.addCallEdge(methodSymbol, expr.methodRange);
    }
    const argTypes = expr.args.map((arg) => arg.inferredType ?? this.checkExpr(arg));
    this.checkArity(`${actual.name}.${expr.method}`, signature.params.length, expr.args.length, expr.range);
    this.checkArgumentTypes(`${actual.name}.${expr.method}`, signature.params, argTypes, expr.args);
    expr.declaredType = method.returnType;
    return signature.returnType;
  }

  private checkFieldAccess(expr: FieldAccessExprNode, write: boolean): VelaType {
    const objectType = this.checkExpr(expr.obj);
    if (objectType.kind === "unknown") {
      return UNKNOWN;
    }
    const actual = objectType.kind === "ptr" ? objectType.inner : objectType;
    if (actual.kind === "unknown") {
      return UNKNOWN;
    }
    const boxed = primitiveBoxedSuggestion(actual);
    if (boxed) {
      this.addDiagnostic("vela.sem.primitiveField", `primitive type '${typeToString(actual)}' has no fields; use the boxed type '${boxed}' instead`, expr.fieldRange);
      return UNKNOWN;
    }
    if (objectType.kind !== "ptr" || actual.kind !== "class") {
      this.addDiagnostic("vela.sem.fieldNonClass", `field access requires a class instance, got ${typeToString(objectType)}`, expr.obj.range, "use fields only on class values or Ptr<Class> values");
      return UNKNOWN;
    }
    const field = actual.fields.find((item) => item.name === expr.fieldName);
    if (!field) {
      this.undefined("field", expr.fieldName, expr.fieldRange, actual.fields.map((item) => item.name), `type '${actual.name}'`);
      return UNKNOWN;
    }
    const classSymbol = this.classSymbolForType(actual);
    const symbol = classSymbol ? this.symbolForClassFieldSymbol(classSymbol, field.name) : this.symbolForClassField(actual.name, field.name);
    if (symbol) {
      this.addReference(symbol, expr.fieldName, expr.fieldRange, write);
    }
    expr.declaredType = field.declaredType;
    return field.type;
  }

  private checkInit(expr: InitExprNode): VelaType {
    const argTypes = expr.kwargs.map((arg) => this.checkExpr(arg.value));
    const classSymbol = this.lookup(expr.className, new Set(["class"]));
    if (!classSymbol) {
      this.undefined("class", expr.className, expr.classNameRange, this.visibleNames(new Set(["class"])));
      return UNKNOWN;
    }
    const classType = classSymbol.decl?.kind === "ClassDecl"
      ? this.ensureClassType(expr.className, new Set(), classSymbol.decl)
      : this.ensureClassType(expr.className, new Set());
    if (classType.kind !== "class" || classSymbol.decl?.kind !== "ClassDecl") {
      this.undefined("class", expr.className, expr.classNameRange, this.visibleNames(new Set(["class"])));
      return UNKNOWN;
    }
    this.addReference(classSymbol, expr.className, expr.classNameRange);
    // Compiler warning: bool.vl itself must build true/false with Init<Bool>; everyone else uses them.
    if (classType.canonicalBool && this.currentModule !== this.canonicalBoolModule()) {
      this.addDiagnostic(
        "vela.sem.explicitBoolInit",
        "explicit Init<Bool> creates a separate mutable Bool; use true or false",
        expr.range,
        "use the shared true or false objects (Bool flag = true;) or a comparison",
        undefined,
        DiagnosticSeverity.Warning,
      );
    }
    const constructorDecl = classSymbol.decl.onAlloc;
    for (const arg of expr.kwargs) {
      const param = constructorDecl?.params.find((candidate) => candidate.name === arg.name);
      if (constructorDecl && param) {
        this.addReference({ id: paramSymbolId(classSymbol.uri, constructorDecl, param) }, arg.name, arg.nameRange);
      }
    }
    const onAlloc = this.directLifecycleSymbolForClassSymbol(classSymbol, "OnAlloc");
    if (onAlloc) {
      this.addCallEdge(onAlloc, expr.classNameRange);
    }
    for (const problem of this.initArgumentProblems(classSymbol.decl, expr, argTypes)) {
      this.addDiagnostic(problem.code, problem.message, problem.range, problem.hint);
    }
    return { kind: "ptr", inner: classType };
  }

  /** `_check_init_args`: arity, then each argument's name and type against the class's own OnAlloc. */
  private initArgumentProblems(cls: ClassDeclNode, expr: InitExprNode, argTypes: VelaType[]): { code: string; message: string; range: VelaRange; hint?: string }[] {
    const problems: { code: string; message: string; range: VelaRange; hint?: string }[] = [];
    const params = cls.onAlloc?.params ?? [];
    if (params.length !== expr.kwargs.length) {
      problems.push({ code: "vela.sem.arity", message: `Init<${expr.className}> expects ${params.length} ${params.length === 1 ? "argument" : "arguments"}, got ${expr.kwargs.length}`, range: expr.range, hint: "adjust the argument list to match the declaration" });
    }
    const expectedNames = params.map((param) => param.name);
    expr.kwargs.forEach((arg, index) => {
      const param = params[index];
      if (!param) {
        return;
      }
      if (arg.name !== param.name) {
        problems.push({ code: "vela.sem.initArgName", message: `argument ${index + 1} of Init<${expr.className}> is named '${arg.name}', expected '${param.name}'`, range: arg.nameRange, hint: didYouMean(arg.name, expectedNames) ?? "Init<T> arguments are named but lowered in OnAlloc parameter order" });
      }
      const actual = argTypes[index]!;
      const expected = this.resolveType(param.typeExpr);
      if (!this.argumentCompatible(expected, actual, arg.value) && !this.hasOutOfRangeLiteralForSameIntType(expected, actual, arg.value)) {
        problems.push({ code: "vela.sem.initArgType", message: `argument '${arg.name}' of Init<${expr.className}> expects ${sourceTypeToString(expected, param.typeExpr)}, got ${this.actualTypeDescription(actual, arg.value, expected)}`, range: arg.value.range, hint: this.compatibilityHint(expected, actual) });
      }
    });
    return problems;
  }

  private checkMalloc(expr: MallocExprNode): VelaType {
    const sizeType = this.checkExpr(expr.size);
    if (sizeType.kind !== "unknown" && !isInteger(sizeType)) {
      this.addDiagnostic("vela.sem.mallocSize", `Malloc size must be an integer, got ${typeToString(sizeType)}`, expr.size.range, "pass the allocation size in bytes as an integer expression");
    }
    const literal = intLiteralValue(expr.size);
    if (literal !== undefined && literal < 0) {
      this.addDiagnostic("vela.sem.mallocNegative", `Malloc size must be non-negative, got ${literal}`, expr.size.range);
    }
    return NULL_PTR;
  }

  private checkCast(expr: CastExprNode): VelaType {
    expr.declaredType = expr.targetType;
    const source = this.checkExpr(expr.operand);
    const target = this.resolveType(expr.targetType);
    if (source.kind !== "unknown" && target.kind !== "unknown" && source.kind === "float" !== (target.kind === "float")) {
      this.addDiagnostic("vela.sem.floatCast", `cannot cast ${typeToString(source)} to ${typeToString(target)}`, expr.range, "integer and pointer conversions to or from F16 are not supported by the CPU backend");
    }
    return target;
  }

  private checkMultiDispatch(expr: MultiDispatchExprNode): VelaType {
    const argTypes = expr.args.map((arg) => this.checkExpr(arg));
    for (const target of expr.targets) {
      const targetType = this.checkExpr(target);
      if (targetType.kind === "unknown") {
        continue;
      }
      const actual = targetType.kind === "ptr" ? targetType.inner : targetType;
      if (actual.kind === "unknown") {
        continue;
      }
      if (actual.kind !== "class") {
        this.addDiagnostic("vela.sem.multiDispatchTarget", `multi-dispatch target must be a class instance, got ${typeToString(targetType)}`, target.range);
        continue;
      }
      const classSymbol = this.classSymbolForType(actual);
      const method = classSymbol ? this.findMethodDeclForClassSymbol(classSymbol, expr.method) : this.findMethodDecl(actual.name, expr.method);
      if (!method) {
        this.undefined("method", expr.method, expr.methodRange, this.classMethodNames(actual.name), `type '${actual.name}'`);
        continue;
      }
      const signature = this.signatureFor(method);
      const methodSymbol = classSymbol ? this.symbolForClassMethodSymbol(classSymbol, method.name) : this.symbolForClassMethod(actual.name, method.name);
      if (methodSymbol) {
        this.addReference(methodSymbol, expr.method, expr.methodRange);
        this.addCallEdge(methodSymbol, expr.methodRange);
      }
      this.checkArity(`${actual.name}.${expr.method}`, signature.params.length, expr.args.length, expr.range);
      this.checkArgumentTypes(`${actual.name}.${expr.method}`, signature.params, argTypes, expr.args);
    }
    return U0;
  }

  private resolveType(typeExpr: TypeExprNode | undefined): VelaType {
    if (!typeExpr) return U0;
    const cached = this.resolvedTypes.get(typeExpr);
    if (cached) return cached;
    const owner = this.typeExpressionModules.get(typeExpr);
    const scope = owner ? this.moduleScopes.get(owner) : undefined;
    const previousModule = this.currentModule;
    const previousScope = this.currentScope;
    if (owner && scope) {
      this.currentModule = owner;
      this.currentScope = scope;
    }
    try {
      const type = this.resolveTypeExpression(typeExpr);
      // Names are registered before any type is resolved, so an unknown result is final. Caching it
      // reports a global or signature type once, not once per resolution pass.
      this.resolvedTypes.set(typeExpr, type);
      return type;
    } finally {
      this.currentModule = previousModule;
      this.currentScope = previousScope;
    }
  }

  private resolveTypeExpression(typeExpr: TypeExprNode | undefined): VelaType {
    if (!typeExpr) {
      return U0;
    }
    if (typeExpr.kind === "MissingType") {
      return UNKNOWN;
    }
    if (typeExpr.kind === "NamedType") {
      const primitive = PRIMITIVE_TYPES[typeExpr.name];
      if (primitive) {
        return primitive;
      }
      const symbol = this.lookup(typeExpr.name, new Set(["alias", "class", "type"]));
      if (symbol) {
        this.addReference(symbol, typeExpr.name, typeExpr.nameRange);
        if (symbol.kind === "alias") {
          if (symbol.type.kind === "unknown" && symbol.decl?.kind === "AliasDecl") {
            if (this.failedAliasIds.has(symbol.id)) return UNKNOWN;
            if (this.resolvingAliases.has(symbol)) {
              for (const active of this.resolvingAliases) this.failedAliasIds.add(active.id);
              this.addDiagnostic("vela.sem.unknownType", `cyclic alias involving '${symbol.name}'`, typeExpr.nameRange);
              return UNKNOWN;
            }
            this.resolvingAliases.add(symbol);
            try {
              symbol.type = this.resolveType(symbol.decl.targetType);
            } finally {
              this.resolvingAliases.delete(symbol);
            }
          }
          return symbol.type;
        }
        if (symbol.kind === "class") {
          const classType = symbol.decl?.kind === "ClassDecl"
            ? this.ensureClassType(typeExpr.name, new Set(), symbol.decl)
            : this.ensureClassType(typeExpr.name, new Set());
          return { kind: "ptr", inner: classType, implicitClassReference: true };
        }
        if (symbol.kind === "type") {
          return symbol.type;
        }
      }
      if (!this.currentModule && this.classDecls.has(typeExpr.name)) {
        return { kind: "ptr", inner: this.ensureClassType(typeExpr.name, new Set()), implicitClassReference: true };
      }
      if (!this.currentModule && this.typeDecls.has(typeExpr.name)) {
        const decl = this.typeDecls.get(typeExpr.name)!;
        return { kind: "interface", name: decl.name, methods: decl.methods.map((method) => method.name) };
      }
      this.addDiagnostic("vela.sem.unknownType", `unknown type '${typeExpr.name}'`, typeExpr.nameRange, didYouMean(typeExpr.name, this.typeCandidateNames()) ?? "use a primitive type, class name, type declaration, alias, or Ptr<T>");
      return { kind: "unknown", name: typeExpr.name };
    }
    if (typeExpr.kind === "PtrType") {
      let inner = this.resolveType(typeExpr.inner);
      if (inner.kind === "ptr" && inner.inner.kind === "class" && inner.implicitClassReference) {
        inner = inner.inner;
      }
      return { kind: "ptr", inner };
    }
    return UNKNOWN;
  }

  private signatureFor(fn: FunctionDeclNode): FunctionSignature {
    const returnType = this.resolveType(fn.returnType);
    const params = fn.params.map((param) => ({
      name: param.name,
      type: this.resolveType(param.typeExpr),
      declaredType: param.typeExpr,
      range: param.nameRange,
    }));
    return {
      name: fn.name,
      returnType,
      params,
      decl: fn,
      symbol: makeLocalSymbol(fn.name, "function", returnType, fn.nameRange, this.parse.uri),
    };
  }

  private checkSignatureValueTypes(fn: FunctionDeclNode): void {
    for (const param of fn.params) {
      this.addUnsupportedReceiverNameDiagnostic(param.name, "parameter", param.nameRange, `function '${fn.name}'`);
      this.checkValueStorageType(this.resolveType(param.typeExpr), `parameter '${param.name}'`, param.nameRange);
    }
  }

  private checkValueStorageType(type: VelaType, subject: string, range: VelaRange): void {
    if (type.kind === "void") {
      this.addDiagnostic("vela.sem.voidStorage", `${subject} cannot have type U0`, range, "use U0 only as a function return type or inside Ptr<U0>");
    }
  }

  private checkInitializerCompatible(target: VelaType, source: VelaType, expr: ExprNode, declaredType?: TypeExprNode): void {
    if (this.initializerCompatible(target, source, expr)) {
      return;
    }
    if (this.hasOutOfRangeLiteralForSameIntType(target, source, expr)) {
      return;
    }
    this.addDiagnostic("vela.sem.incompatibleInitializer", `cannot initialise ${sourceTypeToString(target, declaredType)} from ${this.actualTypeDescription(source, expr, target)}`, expr.range, this.compatibilityHint(target, source));
  }

  private initializerCompatible(target: VelaType, source: VelaType, expr: ExprNode): boolean {
    if (this.argumentCompatible(target, source, expr)) {
      return true;
    }
    if (!(target.kind === "ptr" && target.inner.kind === "class" && source.kind !== "ptr")) {
      return false;
    }
    const owner = this.classSymbolForType(target.inner);
    const cls = owner?.decl?.kind === "ClassDecl" ? owner.decl : this.classDeclForName(target.inner.name);
    const first = cls?.onAlloc?.params[0];
    return !!first && this.argumentCompatible(this.resolveType(first.typeExpr), source, expr);
  }

  private isStaticGlobalInitializer(target: VelaType, expr: ExprNode): boolean {
    if (target.kind === "int") {
      return intLiteralValue(expr) !== undefined || expr.kind === "CharLiteral";
    }
    if (target.kind === "float") {
      return floatLiteralValue(expr) !== undefined;
    }
    if (target.kind === "ptr") {
      return expr.kind === "NullLiteral" || expr.kind === "IdentifierExpr" && this.lookup(expr.name)?.staticObject === true;
    }
    return false;
  }

  private isStaticArgument(expr: ExprNode): boolean {
    return intLiteralValue(expr) !== undefined || floatLiteralValue(expr) !== undefined
      || ["CharLiteral", "StringLiteral", "NullLiteral"].includes(expr.kind)
      || expr.kind === "IdentifierExpr" && this.lookup(expr.name)?.staticObject === true;
  }

  private staticRoot(expr: ExprNode): VelaSymbol | undefined {
    if (expr.kind === "IdentifierExpr") {
      const symbol = this.lookup(expr.name);
      return symbol?.staticObject ? symbol : undefined;
    }
    if (expr.kind === "FieldAccessExpr") return this.staticRoot(expr.obj);
    return undefined;
  }

  private argumentCompatible(expected: VelaType, actual: VelaType, expr: ExprNode): boolean {
    const literal = intLiteralValue(expr);
    if (expected.kind === "int" && actual.kind === "int" && literal !== undefined) {
      return intFits(literal, expected);
    }
    return this.typesCompatible(expected, actual);
  }

  private actualTypeDescription(actual: VelaType, expr: ExprNode, expected: VelaType): string {
    if (expected.kind === "ptr" && expected.inner.kind === "class") {
      if (actual.kind === "class") return `${typeToString(actual)} class value`;
    }
    return sourceTypeToString(actual, expr.declaredType);
  }

  private compatibilityHint(expected: VelaType, actual: VelaType, fallback = "use Cast<T>(expr) only when the conversion is intentional"): string {
    if (expected.kind === "ptr" && expected.inner.kind === "class" && actual.kind === "class") {
      return "pass an object reference, not a dereferenced class layout";
    }
    return fallback;
  }

  private typesCompatible(target: VelaType, source: VelaType): boolean {
    if (target.kind === "unknown" || source.kind === "unknown") {
      return true;
    }
    if (this.typeEquals(target, source)) {
      return true;
    }
    if (target.kind === "int" && source.kind === "int") {
      if (target.signed === source.signed) {
        return target.bits >= source.bits;
      }
      if (target.signed && !source.signed) {
        return target.bits > source.bits;
      }
      return false;
    }
    if (target.kind === "float" && source.kind === "float") {
      return true;
    }
    if (target.kind === "ptr" && source.kind === "ptr") {
      if (target.inner.kind === "void" || source.inner.kind === "void") {
        return true;
      }
      return this.typeEquals(target.inner, source.inner);
    }
    return false;
  }

  private typeEquals(left: VelaType, right: VelaType): boolean {
    if (left.kind !== right.kind) {
      return false;
    }
    switch (left.kind) {
      case "void":
        return true;
      case "int":
        return right.kind === "int" && left.bits === right.bits && left.signed === right.signed;
      case "float":
        return right.kind === "float" && left.bits === right.bits;
      case "ptr":
        return right.kind === "ptr" && this.typeEquals(left.inner, right.inner);
      case "class": {
        if (right.kind !== "class" || left.name !== right.name) {
          return false;
        }
        const leftSymbol = this.classTypeSymbols.get(left);
        const rightSymbol = this.classTypeSymbols.get(right);
        return !leftSymbol || !rightSymbol ? true : leftSymbol.id === rightSymbol.id;
      }
      case "interface":
        return right.kind === "interface" && left.name === right.name;
      case "unknown":
        return right.kind === "unknown";
    }
  }

  private sameSignature(left: FunctionSignature, right: FunctionSignature): boolean {
    return this.typeEquals(left.returnType, right.returnType)
      && left.params.length === right.params.length
      && left.params.every((param, index) => this.typeEquals(param.type, right.params[index]!.type));
  }

  private hasOutOfRangeLiteralForSameIntType(expected: VelaType, actual: VelaType, expr: ExprNode): boolean {
    const literal = intLiteralValue(expr);
    return literal !== undefined
      && expected.kind === "int"
      && actual.kind === "int"
      && this.typeEquals(expected, actual)
      && !intFits(literal, expected);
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

  private checkComparison(op: string, left: VelaType, right: VelaType, expr: BinaryExprNode): void {
    if (["<", ">", "<=", ">="].includes(op)) {
      let invalidOperand = false;
      if (left.kind !== "unknown" && !isNumeric(left)) {
        this.addDiagnostic("vela.sem.comparisonOperands", `left operand of '${op}' must be numeric, got ${typeToString(left)}`, expr.left.range, "ordered comparisons are only defined for integer and F16 values");
        invalidOperand = true;
      }
      if (right.kind !== "unknown" && !isNumeric(right)) {
        this.addDiagnostic("vela.sem.comparisonOperands", `right operand of '${op}' must be numeric, got ${typeToString(right)}`, expr.right.range, "ordered comparisons are only defined for integer and F16 values");
        invalidOperand = true;
      }
      if (left.kind === "unknown" || right.kind === "unknown" || invalidOperand) {
        return;
      }
      if (!this.numericCommonType(left, right, expr.left, expr.right)) {
        this.addDiagnostic("vela.sem.comparisonOperands", `operator '${op}' requires compatible numeric operands, got ${typeToString(left)} and ${typeToString(right)}`, expr.range);
      }
      return;
    }
    if (left.kind === "unknown" || right.kind === "unknown") {
      return;
    }
    if (isBoolLike(left) || isBoolLike(right)) {
      if (!isBoolLike(left) || !isBoolLike(right)) {
        this.addDiagnostic("vela.sem.equalityOperands", `operator '${op}' requires compatible operands, got ${typeToString(left)} and ${typeToString(right)}`, expr.range, "Bool values only compare with Bool values");
      }
      return;
    }
    if (isNumeric(left) && isNumeric(right)) {
      if (!this.numericCommonType(left, right, expr.left, expr.right)) {
        this.addDiagnostic("vela.sem.equalityOperands", `operator '${op}' requires compatible operands, got ${typeToString(left)} and ${typeToString(right)}`, expr.range);
      }
      return;
    }
    if (!this.argumentCompatible(left, right, expr.right) && !this.argumentCompatible(right, left, expr.left)) {
      this.addDiagnostic("vela.sem.equalityOperands", `operator '${op}' requires compatible operands, got ${typeToString(left)} and ${typeToString(right)}`, expr.range);
    }
  }

  private checkArity(name: string, expected: number, actual: number, range: VelaRange): void {
    if (expected === actual) {
      return;
    }
    this.addDiagnostic("vela.sem.arity", `${name} expects ${expected} ${expected === 1 ? "argument" : "arguments"}, got ${actual}`, range, "adjust the argument list to match the declaration");
  }

  private checkArgumentTypes(name: string, expected: FunctionSignature["params"], actual: VelaType[], args: ExprNode[]): void {
    expected.forEach((param, index) => {
      const expectedType = param.type;
      const actualType = actual[index];
      const arg = args[index];
      if (!actualType || !arg || this.argumentCompatible(expectedType, actualType, arg)) {
        return;
      }
      if (this.hasOutOfRangeLiteralForSameIntType(expectedType, actualType, arg)) {
        return;
      }
      this.addDiagnostic("vela.sem.argumentType", `argument ${index + 1} of ${name} expects ${sourceTypeToString(expectedType, param.declaredType)}, got ${this.actualTypeDescription(actualType, arg, expectedType)}`, arg.range, this.compatibilityHint(expectedType, actualType));
    });
  }

  private blockAlwaysReturns(stmts: StmtNode[]): boolean {
    return stmts.some((stmt) => this.stmtAlwaysReturns(stmt));
  }

  private stmtAlwaysReturns(stmt: StmtNode): boolean {
    if (stmt.kind === "ReturnStmt") {
      return true;
    }
    if (stmt.kind === "IfStmt") {
      return stmt.thenBody.length > 0 && stmt.elseBody.length > 0 && this.blockAlwaysReturns(stmt.thenBody) && this.blockAlwaysReturns(stmt.elseBody);
    }
    if (stmt.kind === "WhileStmt") {
      return this.provablyTrueCondition(stmt.condition) && this.blockAlwaysReturns(stmt.body);
    }
    if (stmt.kind === "ForStmt") {
      return (!stmt.condition || this.provablyTrueCondition(stmt.condition)) && this.blockAlwaysReturns(stmt.body);
    }
    if (stmt.kind === "BlockStmt") {
      return this.blockAlwaysReturns(stmt.body);
    }
    return false;
  }

  /** `_is_canonical_true`: `true` or `false` whose payload, read through Bool's one-assignment constructor, is nonzero. */
  private provablyTrueCondition(expr: ExprNode): boolean {
    const decl = this.expressionSymbols.get(expr)?.decl;
    const module = this.canonicalBoolModule();
    if (decl?.kind !== "VarDecl" || !["true", "false"].includes(decl.name) || !module?.body.includes(decl)) return false;
    const cls = module.body.find((node): node is ClassDeclNode => node.kind === "ClassDecl" && node.name === "Bool");
    const constructor = cls?.onAlloc;
    if (!constructor || constructor.body.length !== 1) return false;
    const assignment = constructor.body[0]!;
    if (assignment.kind !== "Assignment" || assignment.op !== "=" || assignment.value.kind !== "IdentifierExpr") return false;
    const target = assignment.target;
    const payloadTarget = target.kind === "IdentifierExpr" && target.name === "value"
      || target.kind === "FieldAccessExpr" && target.fieldName === "value" && target.obj.kind === "IdentifierExpr" && target.obj.name === "self";
    const parameterName = assignment.value.name;
    // dict(kwargs): a repeated argument name keeps its last value.
    const value = decl.initializer?.kind === "InitExpr" ? [...decl.initializer.kwargs].reverse().find((arg) => arg.name === parameterName)?.value : undefined;
    const payload = value ? intLiteralValue(value) : undefined;
    return payloadTarget && payload !== undefined && payload !== 0;
  }

  private checkMain(): void {
    const hasMainFunction = this.parse.program.modules.some((module) =>
      module.body.some((node) => node.kind === "FunctionDecl" && node.name === "main" && !node.isSkeleton));
    if (!hasMainFunction) {
      const range = this.parse.program.modules[0]?.nameRange ?? this.parse.program.range;
      this.addDiagnostic("vela.sem.missingMain", "program has no concrete top-level main function", range, "set vela.requireMainDiagnostic to off or currentFile/workspaceEntry according to project role");
    }
  }

  private collectClassFields(className: string): ClassFieldInfo[] {
    const type = this.ensureClassType(className, new Set());
    return type.kind === "class" ? type.fields : [];
  }

  private classDeclForName(className: string): ClassDeclNode | undefined {
    return (this.currentModule ? this.classDeclsByModule.get(classDeclKey(this.currentModule.name, className)) : undefined)
      ?? this.classDecls.get(className);
  }

  private classSymbolForDecl(cls: ClassDeclNode): VelaSymbol | undefined {
    return this.classSymbolsByDecl.get(cls);
  }

  /** First member of the class symbol's own declaration (same class name, uri and module) with this kind and name. */
  private memberOfClassSymbol(kind: "method" | "field", classSymbol: VelaSymbol, name: string): VelaSymbol | undefined {
    return this.membersByKey.get(memberKey(kind, classSymbol.name, name))
      ?.find((symbol) => symbol.uri === classSymbol.uri && symbol.moduleName === classSymbol.moduleName);
  }

  /** First member of any class with this name, preferring the current module's. */
  private memberOfClassName(kind: "method" | "field", className: string, name: string): VelaSymbol | undefined {
    const members = this.membersByKey.get(memberKey(kind, className, name));
    const direct = this.currentModule ? members?.find((symbol) => symbol.moduleName === this.currentModule?.name) : undefined;
    return direct ?? members?.[0];
  }

  private classSymbolForType(type: VelaType): VelaSymbol | undefined {
    return type.kind === "class" ? this.classTypeSymbols.get(type) : undefined;
  }

  private classTypeKey(cls: ClassDeclNode): string {
    const module = this.classModules.get(cls);
    return module ? classDeclKey(module.name, cls.name) : cls.name;
  }

  private parentSymbolForClassDecl(cls: ClassDeclNode, kinds: Set<string> = new Set(["class", "type"])): VelaSymbol | undefined {
    const parentName = this.effectiveClassParent(cls);
    if (!parentName) {
      return undefined;
    }
    const module = this.classModules.get(cls);
    const scope = module ? this.moduleScopes.get(module) : undefined;
    if (scope) {
      return this.lookupInScope(scope, parentName, kinds);
    }
    return this.symbols.find((symbol) => kinds.has(symbol.kind) && symbol.name === parentName);
  }

  private findMethodDeclForClassSymbol(classSymbol: VelaSymbol, methodName: string): FunctionDeclNode | undefined {
    if (classSymbol.decl?.kind !== "ClassDecl") {
      return this.findMethodDecl(classSymbol.name, methodName);
    }
    return this.findMethodDeclForClassDecl(classSymbol.decl, methodName, new Set());
  }

  private findMethodDeclForClassDecl(cls: ClassDeclNode, methodName: string, seen: Set<string>): FunctionDeclNode | undefined {
    if (isLifecycleName(methodName)) {
      return undefined;
    }
    const key = this.classTypeKey(cls);
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    const method = cls.methods.find((item) => item.name === methodName);
    if (method) {
      return method;
    }
    const parent = this.parentSymbolForClassDecl(cls, new Set(["class"]));
    return parent?.decl?.kind === "ClassDecl" ? this.findMethodDeclForClassDecl(parent.decl, methodName, seen) : undefined;
  }

  private symbolForClassMethodSymbol(classSymbol: VelaSymbol, methodName: string, seen: Set<string> = new Set()): VelaSymbol | undefined {
    if (seen.has(classSymbol.id)) {
      return undefined;
    }
    seen.add(classSymbol.id);
    const direct = this.memberOfClassSymbol("method", classSymbol, methodName);
    if (direct) {
      return direct;
    }
    if (classSymbol.decl?.kind !== "ClassDecl") {
      return this.symbolForClassMethod(classSymbol.name, methodName);
    }
    const parent = this.parentSymbolForClassDecl(classSymbol.decl, new Set(["class"]));
    return parent ? this.symbolForClassMethodSymbol(parent, methodName, seen) : undefined;
  }

  private directLifecycleSymbolForClassSymbol(classSymbol: VelaSymbol, lifecycleName: "OnAlloc" | "OnFree"): VelaSymbol | undefined {
    return this.memberOfClassSymbol("method", classSymbol, lifecycleName);
  }

  private symbolForClassFieldSymbol(classSymbol: VelaSymbol, fieldName: string, seen: Set<string> = new Set()): VelaSymbol | undefined {
    if (seen.has(classSymbol.id)) {
      return undefined;
    }
    seen.add(classSymbol.id);
    const direct = this.memberOfClassSymbol("field", classSymbol, fieldName);
    if (direct) {
      return direct;
    }
    if (classSymbol.decl?.kind !== "ClassDecl") {
      return this.symbolForClassField(classSymbol.name, fieldName);
    }
    const parent = this.parentSymbolForClassDecl(classSymbol.decl, new Set(["class"]));
    return parent ? this.symbolForClassFieldSymbol(parent, fieldName, seen) : undefined;
  }

  private effectiveClassParent(cls: ClassDeclNode | undefined): string | undefined {
    if (!cls) {
      return undefined;
    }
    if (cls.parent) {
      return this.parentVisibleForClass(cls, cls.parent) ? cls.parent : undefined;
    }
    return cls.name !== "Storeable" && this.storeableVisibleForClass(cls) ? "Storeable" : undefined;
  }

  private parentVisibleForClass(cls: ClassDeclNode, parentName: string): boolean {
    const module = this.classModules.get(cls);
    const scope = module ? this.moduleScopes.get(module) : undefined;
    if (!scope) {
      return true;
    }
    return !!this.lookupInScope(scope, parentName, new Set(["class", "type"]));
  }

  private storeableVisibleForClass(cls: ClassDeclNode): boolean {
    const module = this.classModules.get(cls);
    const scope = module ? this.moduleScopes.get(module) : undefined;
    if (!scope) {
      return this.classDecls.has("Storeable");
    }
    return !!this.lookupInScope(scope, "Storeable", new Set(["class"]));
  }

  private findMethodDecl(className: string, methodName: string): FunctionDeclNode | undefined {
    if (isLifecycleName(methodName)) {
      return undefined;
    }
    const seen = new Set<string>();
    let cls = this.classDeclForName(className);
    while (cls) {
      const key = this.classTypeKey(cls);
      if (seen.has(key)) {
        return undefined;
      }
      seen.add(key);
      const method = cls.methods.find((item) => item.name === methodName);
      if (method) {
        return method;
      }
      const parent = this.effectiveClassParent(cls);
      cls = parent ? this.classDeclForName(parent) : undefined;
    }
    return undefined;
  }

  private classMethodNames(className: string): string[] {
    const names = new Set<string>();
    const seen = new Set<string>();
    let cls = this.classDeclForName(className);
    while (cls) {
      const key = this.classTypeKey(cls);
      if (seen.has(key)) {
        break;
      }
      seen.add(key);
      for (const method of cls.methods) {
        names.add(method.name);
      }
      const parent = this.effectiveClassParent(cls);
      cls = parent ? this.classDeclForName(parent) : undefined;
    }
    return [...names];
  }

  private symbolForClassMethod(className: string, methodName: string, seen: Set<string> = new Set()): VelaSymbol | undefined {
    const fallback = this.memberOfClassName("method", className, methodName);
    if (fallback) {
      return fallback;
    }
    const cls = this.classDeclForName(className);
    if (!cls) {
      return undefined;
    }
    const key = this.classTypeKey(cls);
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    const parent = this.effectiveClassParent(cls);
    if (!parent) {
      return undefined;
    }
    return this.symbolForClassMethod(parent, methodName, seen);
  }

  private symbolForClassField(className: string, fieldName: string, seen: Set<string> = new Set()): VelaSymbol | undefined {
    const fallback = this.memberOfClassName("field", className, fieldName);
    if (fallback) {
      return fallback;
    }
    const cls = this.classDeclForName(className);
    if (!cls) {
      return undefined;
    }
    const key = this.classTypeKey(cls);
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    const parent = this.effectiveClassParent(cls);
    if (!parent) {
      return undefined;
    }
    return this.symbolForClassField(parent, fieldName, seen);
  }

  private addModuleSymbol(module: ModuleDeclNode): void {
    const uri = this.env.moduleUri(module) ?? this.parse.uri;
    this.addSymbol({
      id: topLevelId(uri, module.name, "module", module.name),
      name: module.name,
      kind: "module",
      type: UNKNOWN,
      uri,
      range: module.range,
      selectionRange: module.nameRange,
      moduleName: module.name,
      defaultLibrary: this.env.isDefaultLibraryUri(uri),
      decl: module,
    });
  }

  private syntheticClassSymbol(cls: ClassDeclNode, name: string, type: VelaType): VelaSymbol {
    const module = this.classModules.get(cls);
    const uri = (module ? this.env.moduleUri(module) : undefined) ?? this.parse.uri;
    return this.addSymbol({
      ...makeLocalSymbol(name, "param", type, cls.nameRange, uri),
      moduleName: module?.name ?? this.currentModule?.name,
      className: cls.name,
      generated: true,
      decl: cls,
    });
  }

  private addSymbol(symbol: VelaSymbol): VelaSymbol {
    const decl = symbol.decl;
    symbol.staticObject = decl?.kind === "VarDecl" && symbol.kind === "global" && decl.tags.includes("static");
    symbol.declaredType = decl?.kind === "FunctionDecl" ? decl.returnType
      : decl?.kind === "ParamDecl" || decl?.kind === "VarDecl" ? decl.typeExpr
      : decl?.kind === "AliasDecl" ? decl.targetType : symbol.declaredType;
    symbol.documentation = sourceDocumentationForSymbol(symbol);
    if (!this.symbolIds.has(symbol.id)) {
      this.symbolIds.add(symbol.id);
      this.symbols.push(symbol);
      if ((symbol.kind === "method" || symbol.kind === "field") && symbol.className !== undefined) {
        const key = memberKey(symbol.kind, symbol.className, symbol.name);
        const members = this.membersByKey.get(key);
        if (members) members.push(symbol);
        else this.membersByKey.set(key, [symbol]);
      } else if (symbol.kind === "class" && decl?.kind === "ClassDecl" && !this.classSymbolsByDecl.has(decl)) {
        this.classSymbolsByDecl.set(decl, symbol);
      }
    }
    return symbol;
  }

  private define(name: string, symbol: VelaSymbol, imported = false): void {
    if (!imported) {
      this.currentScope.symbols.set(name, symbol);
      return;
    }
    if (!this.currentScope.symbols.has(name)) {
      this.currentScope.symbols.set(name, symbol);
    }
  }

  private lookup(name: string, kinds?: Set<string>): VelaSymbol | undefined {
    return this.lookupInScope(this.currentScope, name, kinds);
  }

  private lookupInScope(start: Scope, name: string, kinds?: Set<string>): VelaSymbol | undefined {
    let scope: Scope | undefined = start;
    while (scope) {
      const symbol = scope.symbols.get(name);
      if (symbol && (!kinds || kinds.has(symbol.kind))) {
        return symbol;
      }
      scope = scope.parent;
    }
    return undefined;
  }

  private visibleNames(kinds?: Set<string>): string[] {
    const names = new Set<string>();
    let scope: Scope | undefined = this.currentScope;
    while (scope) {
      for (const [name, symbol] of scope.symbols) {
        if (!kinds || kinds.has(symbol.kind)) {
          names.add(name);
        }
      }
      scope = scope.parent;
    }
    return [...names];
  }

  private typeCandidateNames(): string[] {
    if (this.currentModule) {
      return [
        ...Object.keys(PRIMITIVE_TYPES),
        "Ptr",
        ...this.visibleNames(new Set(["alias", "class", "type"])),
      ];
    }
    return [
      ...Object.keys(PRIMITIVE_TYPES),
      "Ptr",
      ...this.aliases.keys(),
      ...this.classDecls.keys(),
      ...this.typeDecls.keys(),
    ];
  }

  private inheritableTypeNames(): string[] {
    if (this.currentModule) {
      return this.visibleNames(new Set(["class", "type"]));
    }
    return [
      ...this.classDecls.keys(),
      ...this.typeDecls.keys(),
    ];
  }

  private pushScope(name: string): void {
    this.currentScope = { name, parent: this.currentScope, symbols: new Map() };
  }

  private popScope(): void {
    if (this.currentScope.parent) {
      this.currentScope = this.currentScope.parent;
    }
  }

  private addReference(symbol: Pick<VelaSymbol, "id">, name: string, range: VelaRange, write = false): void {
    if (this.currentModule && !this.rootModules.has(this.currentModule)) {
      return;
    }
    const key = `${symbol.id}\u0000${range.uri}\u0000${range.start.offset}:${range.end.offset}\u0000${name}\u0000${write ? "write" : "read"}`;
    if (this.referenceKeys.has(key)) {
      return;
    }
    this.referenceKeys.add(key);
    this.references.push({
      symbolId: symbol.id,
      name,
      range,
      uri: range.uri,
      write,
    });
  }

  private addCallEdge(to: VelaSymbol, range: VelaRange): void {
    if (!this.currentFunctionSymbol) {
      return;
    }
    this.callEdges.push({ from: this.currentFunctionSymbol, to, range });
  }

  private undefined(kind: string, name: string, range: VelaRange, candidates: Iterable<string>, owner?: string): void {
    const subject = `${kind} '${name}'`;
    const message = owner ? `${owner} has no ${subject}` : `undefined ${subject}`;
    this.addDiagnostic("vela.sem.unknownIdentifier", message, range, didYouMean(name, candidates) ?? "check the spelling, declaration order, and imports");
  }

  private addDiagnostic(
    code: string,
    message: string,
    range: VelaRange,
    hint?: string,
    related?: { message: string; range: VelaRange }[],
    severity: DiagnosticSeverity = DiagnosticSeverity.Error,
  ): void {
    if (this.currentModule && !this.rootModules.has(this.currentModule)) {
      return;
    }
    this.diagnostics.push({
      code,
      message,
      severity,
      range,
      hint,
      related,
      source: "vela-lsp",
    });
  }

  private addReservedReceiverNameDiagnostic(kind: string, range: VelaRange, owner?: string): void {
    const subject = owner ? `${owner}: ${kind}` : kind;
    this.addDiagnostic(
      "vela.sem.reservedReceiverName",
      `${subject} name '${IMPLICIT_RECEIVER_NAME}' is reserved for the current object`,
      range,
      `rename it; '${IMPLICIT_RECEIVER_NAME}' is the implicit receiver inside class methods`,
    );
  }

  private addUnsupportedReceiverNameDiagnostic(name: string, kind: string, range: VelaRange, owner?: string): boolean {
    if (name !== UNSUPPORTED_RECEIVER_NAME) {
      return false;
    }
    const subject = owner ? `${owner}: ${kind}` : kind;
    this.addDiagnostic(
      "vela.sem.unsupportedReceiverName",
      `${subject} name '${UNSUPPORTED_RECEIVER_NAME}' is reserved; use '${IMPLICIT_RECEIVER_NAME}' for the current object`,
      range,
      `'${IMPLICIT_RECEIVER_NAME}' is the implicit receiver inside class methods; '${UNSUPPORTED_RECEIVER_NAME}' is not part of Vela`,
    );
    return true;
  }

  private isBuiltinStoreable(module: ModuleDeclNode): boolean {
    const uri = this.env.moduleUri(module) ?? this.parse.uri;
    return module.name === "storeable" && uri.replaceAll("\\", "/").endsWith("stdlib/core/storeable.vl");
  }
}

function sourceDocumentationForSymbol(symbol: VelaSymbol): string | undefined {
  const decl = symbol.decl;
  if (!decl || decl.documentation === undefined) {
    return undefined;
  }
  switch (decl.kind) {
    case "ModuleDecl":
      return symbol.kind === "module" && symbol.name === decl.name ? decl.documentation : undefined;
    case "AliasDecl":
      return symbol.kind === "alias" && symbol.name === decl.name ? decl.documentation : undefined;
    case "VarDecl":
      return ["field", "global", "local"].includes(symbol.kind) && symbol.name === decl.name
        ? decl.documentation
        : undefined;
    case "FunctionDecl":
      return ["function", "method"].includes(symbol.kind) && symbol.name === decl.name
        ? decl.documentation
        : undefined;
    case "ClassDecl":
      return symbol.kind === "class" && symbol.name === decl.name ? decl.documentation : undefined;
    case "TypeDecl":
      return symbol.kind === "type" && symbol.name === decl.name ? decl.documentation : undefined;
    case "ParamDecl":
      return symbol.kind === "param" && symbol.name === decl.name ? decl.documentation : undefined;
    case "ImportDecl":
      return undefined;
  }
}

function hasName(node: DeclNode): node is AliasDeclNode | VarDeclNode | FunctionDeclNode | ClassDeclNode | TypeDeclNode {
  return ["AliasDecl", "VarDecl", "FunctionDecl", "ClassDecl", "TypeDecl"].includes(node.kind);
}

function declKindDescription(node: AliasDeclNode | VarDeclNode | FunctionDeclNode | ClassDeclNode | TypeDeclNode): string {
  if (node.kind === "AliasDecl") {
    return `alias '${node.name}'`;
  }
  if (node.kind === "VarDecl") {
    return `variable '${node.name}'`;
  }
  if (node.kind === "FunctionDecl") {
    return `function '${node.name}'`;
  }
  if (node.kind === "ClassDecl") {
    return `class '${node.name}'`;
  }
  return `type '${node.name}'`;
}

function sameIncludedEntry(left: IncludedEntry, right: IncludedEntry): boolean {
  return left.declarationKey === right.declarationKey;
}

function formatImport(imp: ImportDeclNode): string {
  return `${imp.package.join("::")}::{${imp.modules.join(", ")}}`;
}

function importPackageRelatedInfo(imp: ImportDeclNode): { message: string; range: VelaRange }[] | undefined {
  const range = imp.packageRanges[0] && imp.packageRanges.at(-1)
    ? { ...imp.packageRanges[0], end: imp.packageRanges.at(-1)!.end }
    : undefined;
  return range ? [{ message: "import package path", range }] : undefined;
}

function pascal(prefix: string, fieldName: string): string {
  return `${prefix}${fieldName.charAt(0).toUpperCase()}${fieldName.slice(1)}`;
}

function makeGeneratedGetter(field: VarDeclNode, name: string): FunctionDeclNode {
  return {
    kind: "FunctionDecl",
    documentation: field.documentation,
    returnType: field.typeExpr,
    name,
    nameRange: field.nameRange,
    params: [],
    body: [
      {
        kind: "ReturnStmt",
        value: {
          kind: "FieldAccessExpr",
          obj: {
            kind: "IdentifierExpr",
            name: "self",
            nameRange: field.nameRange,
            range: field.nameRange,
          },
          fieldName: field.name,
          fieldRange: field.nameRange,
          range: field.nameRange,
        },
        range: field.range,
      },
    ],
    isSkeleton: false,
    generated: true,
    range: field.range,
  };
}

function makeGeneratedSetter(field: VarDeclNode, name: string): FunctionDeclNode {
  return {
    kind: "FunctionDecl",
    documentation: field.documentation,
    returnType: { kind: "NamedType", name: "U0", nameRange: field.nameRange, range: field.nameRange },
    name,
    nameRange: field.nameRange,
    params: [
      {
        kind: "ParamDecl",
        typeExpr: field.typeExpr,
        name: "value",
        nameRange: field.nameRange,
        range: field.range,
      },
    ],
    body: [
      {
        kind: "Assignment",
        target: {
          kind: "FieldAccessExpr",
          obj: {
            kind: "IdentifierExpr",
            name: "self",
            nameRange: field.nameRange,
            range: field.nameRange,
          },
          fieldName: field.name,
          fieldRange: field.nameRange,
          range: field.nameRange,
        },
        value: {
          kind: "IdentifierExpr",
          name: "value",
          nameRange: field.nameRange,
          range: field.nameRange,
        },
        op: "=",
        range: field.range,
      },
    ],
    isSkeleton: false,
    generated: true,
    range: field.range,
  };
}

function isLvalue(expr: ExprNode): boolean {
  return ["IdentifierExpr", "FieldAccessExpr", "DerefExpr", "IndexExpr"].includes(expr.kind);
}

function primitiveBoxedSuggestion(type: VelaType): string | undefined {
  if (type.kind === "int" || type.kind === "float") {
    return PRIMITIVE_TO_BOXED[typeToString(type)];
  }
  return undefined;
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
  const low = type.signed ? -(1 << (type.bits - 1)) : 0;
  const high = type.signed ? (1 << (type.bits - 1)) - 1 : (1 << type.bits) - 1;
  return low <= value && value <= high;
}

function assemblyLabelsFor(node: DeclNode): { name: string; description: string; range: VelaRange }[] {
  if (node.kind === "FunctionDecl" && !node.isSkeleton) {
    return [{ name: node.name, description: `function '${node.name}'`, range: node.nameRange }];
  }
  if (node.kind === "VarDecl") {
    return [{ name: node.name, description: `global variable '${node.name}'`, range: node.nameRange }];
  }
  if (node.kind !== "ClassDecl") {
    return [];
  }
  const labels = [
    { name: `__vtable_${node.name}`, description: `vtable for class '${node.name}'`, range: node.nameRange },
    { name: `${node.name}_OnFree`, description: `OnFree slot for class '${node.name}'`, range: node.onFree?.nameRange ?? node.nameRange },
  ];
  if (node.onAlloc && !node.onAlloc.isSkeleton) {
    labels.push({ name: `${node.name}_OnAlloc`, description: `OnAlloc for class '${node.name}'`, range: node.onAlloc.nameRange });
  }
  for (const method of node.methods) {
    if (!method.isSkeleton) {
      labels.push({ name: `${node.name}_${method.name}`, description: `method '${node.name}.${method.name}'`, range: method.nameRange });
    }
  }
  return labels;
}

function topLevelId(uri: string, moduleName: string, kind: string, name: string): string {
  return `${uri}#${moduleName}.${kind}.${name}`;
}

function classDeclKey(moduleName: string, className: string): string {
  return `${moduleName}.${className}`;
}

function memberId(uri: string, className: string, kind: string, name: string, moduleName?: string): string {
  return `${uri}#${className}.${kind}.${name}${moduleName ? `@${moduleName}` : ""}`;
}

function paramSymbolId(uri: string, fn: FunctionDeclNode, param: ParamDeclNode): string {
  return localId(uri, fn.name, "param", param.name, param.nameRange.start.offset);
}

function localId(uri: string, owner: string, kind: string, name: string, offset: number): string {
  return `${uri}#${owner}.${kind}.${name}@${offset}`;
}

function makeLocalSymbol(name: string, kind: VelaSymbol["kind"], type: VelaType, range: VelaRange, uri: string): VelaSymbol {
  return {
    id: localId(uri, "<generated>", kind, name, range.start.offset),
    name,
    kind,
    type,
    uri,
    range,
    selectionRange: range,
  };
}

function didYouMean(name: string, candidates: Iterable<string>): string | undefined {
  const candidate = closestName(name, candidates);
  return candidate ? `did you mean '${candidate}'?` : undefined;
}

function closestName(name: string, candidates: Iterable<string>): string | undefined {
  const unique = [...new Set([...candidates].filter(Boolean))].sort();
  const threshold = Math.max(2, Math.floor(name.length / 3));
  let best: { distance: number; candidate: string } | undefined;
  for (const candidate of unique) {
    const distance = levenshtein(name.toLowerCase(), candidate.toLowerCase());
    if (distance > threshold) {
      continue;
    }
    if (!best || distance < best.distance || (distance === best.distance && candidate < best.candidate)) {
      best = { distance, candidate };
    }
  }
  return best?.candidate;
}

function levenshtein(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  if (!left) {
    return right.length;
  }
  if (!right) {
    return left.length;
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
