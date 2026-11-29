import type { ModuleDeclNode } from "./model.js";

/** Discover an implicit source dependency without mistaking a shadowed name for a literal. */
export function moduleNeedsCanonicalBool(module: ModuleDeclNode, importedNames: Iterable<string> = []): boolean {
  const globals = new Set([...importedNames, ...module.body.filter((node) => node.kind === "VarDecl").map((node) => node.name)]);
  const visit = (value: unknown, names: Set<string>): boolean => {
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) {
      const localNames = new Set(names);
      for (const node of value) {
        if (visit(node, localNames)) return true;
        if (node?.kind === "VarDecl") localNames.add(node.name);
      }
      return false;
    }
    const node = value as Record<string, any>;
    if (node.kind === "IdentifierExpr") {
      return (node.name === "true" || node.name === "false") && !names.has(node.name);
    }
    if (node.kind === "BinaryExpr" && ["==", "!=", "<", ">", "<=", ">=", "&&", "||"].includes(node.op)) return true;
    if (node.kind === "UnaryExpr" && node.op === "!") return true;
    if (node.kind === "FunctionDecl") {
      const functionNames = new Set([...names, ...node.params.map((param: { name: string }) => param.name)]);
      return visit(node.body, functionNames);
    }
    if (node.kind === "ForStmt") {
      if (visit(node.init, names)) return true;
      const loopNames = new Set(names);
      if (node.init?.kind === "VarDecl") loopNames.add(node.init.name);
      return visit(node.condition, loopNames) || visit(node.update, loopNames) || visit(node.body, loopNames);
    }
    if (node.kind === "ClassDecl") {
      const classNames = new Set([...names, ...node.fields.map((field: { name: string }) => field.name)]);
      // As _module_uses_booleans: only the methods and lifecycle hooks are walked, not the fields.
      return visit(node.methods, classNames) || visit(node.onAlloc, classNames) || visit(node.onFree, classNames);
    }
    if (node.kind === "CallExpr") return visit(node.args, names);
    return Object.entries(node).some(([key, child]) => !["range", "nameRange", "inferredType", "declaredType", "documentation"].includes(key) && visit(child, names));
  };
  return module.body.some((node) => visit(node, globals));
}
