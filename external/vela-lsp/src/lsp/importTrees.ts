import type { ImportTreeNode } from "../vela/model.js";

/** An import tree as editor actions rewrite it: the source form without ranges. */
export interface ImportShape {
  segments: string[];
  /** Ends with `*`. */
  glob: boolean;
  list?: ImportShape[];
}

/** One leaf of an import tree: the full path it imports, and whether it imports with `*`. */
export interface ImportLeaf {
  path: string[];
  glob: boolean;
}

/** Longest line the import formatter writes on one line, indentation included. */
export const IMPORT_LINE_WIDTH = 100;

export function importShape(node: ImportTreeNode): ImportShape {
  return {
    segments: [...node.segments],
    glob: node.globRange !== undefined,
    list: node.list?.map(importShape),
  };
}

/** The shape of `import path::{last};` for the module or element `path`. */
export function importShapeFor(path: string[]): ImportShape {
  return { segments: path.slice(0, -1), glob: false, list: [{ segments: path.slice(-1), glob: false }] };
}

/** The tree written on one line, without `import` and `;`. */
export function printImportTree(shape: ImportShape): string {
  const path = shape.segments.join("::");
  const tail = shape.glob ? "*" : shape.list ? `{${shape.list.map(printImportTree).join(", ")}}` : "";
  return path && tail ? `${path}::${tail}` : path || tail;
}

/**
 * `import tree;` as lines with their nesting depth: one line when it fits in `width` columns
 * after `indent` columns, else one list element per line, each nested list the same way.
 */
export function importStatementLines(shape: ImportShape, indent: number, unit: number, width = IMPORT_LINE_WIDTH): { depth: number; text: string }[] {
  return treeLines(shape, "import ", ";", 0, indent, unit, width);
}

function treeLines(shape: ImportShape, prefix: string, suffix: string, depth: number, indent: number, unit: number, width: number): { depth: number; text: string }[] {
  const flat = `${prefix}${printImportTree(shape)}${suffix}`;
  if (!shape.list || indent + depth * unit + flat.length <= width) {
    return [{ depth, text: flat }];
  }
  const path = shape.segments.join("::");
  const lines = [{ depth, text: `${prefix}${path ? `${path}::` : ""}{` }];
  shape.list.forEach((child, index) => {
    lines.push(...treeLines(child, "", index < shape.list!.length - 1 ? "," : "", depth + 1, indent, unit, width));
  });
  lines.push({ depth, text: `}${suffix}` });
  return lines;
}

export function importLeaves(shape: ImportShape, prefix: string[] = []): ImportLeaf[] {
  const path = [...prefix, ...shape.segments];
  if (shape.list) {
    return shape.list.flatMap((child) => importLeaves(child, path));
  }
  return [{ path, glob: shape.glob }];
}

/** The tree with every list sorted by its elements' text, recursively. */
export function sortImportTree(shape: ImportShape): ImportShape {
  if (!shape.list) {
    return shape;
  }
  const list = shape.list.map(sortImportTree).sort((left, right) => printImportTree(left).localeCompare(printImportTree(right)));
  return { ...shape, list };
}

/** The tree without the leaves `remove` selects, or undefined when none remains. */
export function removeImportLeaves(shape: ImportShape, remove: (leaf: ImportLeaf) => boolean, prefix: string[] = []): ImportShape | undefined {
  const path = [...prefix, ...shape.segments];
  if (!shape.list) {
    return remove({ path, glob: shape.glob }) ? undefined : shape;
  }
  const list = shape.list.flatMap((child) => {
    const kept = removeImportLeaves(child, remove, path);
    return kept ? [kept] : [];
  });
  if (list.length === 0) {
    return undefined;
  }
  return list.length === shape.list.length && list.every((child, index) => child === shape.list![index]) ? shape : { ...shape, list };
}

/**
 * The tree also importing `path` (not with `*`), merged at the deepest list it shares a prefix
 * with; the tree itself when it already imports `path`; undefined when it shares no first
 * segment with `path`, or `path` would need the module itself inside its own list.
 */
export function addImportPath(shape: ImportShape, path: string[]): ImportShape | undefined {
  let common = 0;
  while (common < shape.segments.length && common < path.length && shape.segments[common] === path[common]) {
    common++;
  }
  const rest = path.slice(common);
  if (common < shape.segments.length) {
    if (common === 0 || rest.length === 0) {
      return undefined;
    }
    return {
      segments: shape.segments.slice(0, common),
      glob: false,
      list: [{ ...shape, segments: shape.segments.slice(common) }, { segments: rest, glob: false }],
    };
  }
  if (rest.length === 0) {
    return shape.list || shape.glob ? undefined : shape;
  }
  if (!shape.list) {
    return undefined;
  }
  for (let index = 0; index < shape.list.length; index++) {
    const child = shape.list[index]!;
    if (child.segments.length > 0 && child.segments[0] === rest[0]) {
      const merged = addImportPath(child, rest);
      if (merged) {
        return merged === child ? shape : { ...shape, list: shape.list.map((item, at) => at === index ? merged : item) };
      }
    }
  }
  return { ...shape, list: [...shape.list, { segments: rest, glob: false }] };
}

/**
 * The tree with the leaves under `oldPath` moved to `newPath`: in place when they keep the
 * path before the tree node naming them, otherwise returned in `moved` for the caller to merge.
 */
export function renameImportPath(shape: ImportShape, oldPath: string[], newPath: string[]): { shape: ImportShape | undefined; moved: ImportLeaf[] } {
  const moved: ImportLeaf[] = [];
  const renamed = renameIn(shape, [], oldPath, newPath, moved);
  return { shape: renamed, moved };
}

function renameIn(shape: ImportShape, prefix: string[], oldPath: string[], newPath: string[], moved: ImportLeaf[]): ImportShape | undefined {
  const path = [...prefix, ...shape.segments];
  const shared = Math.min(path.length, oldPath.length);
  if (!path.slice(0, shared).every((segment, index) => segment === oldPath[index])) {
    return shape;
  }
  if (path.length < oldPath.length) {
    if (!shape.list) {
      return shape;
    }
    const list = shape.list.flatMap((child) => {
      const kept = renameIn(child, path, oldPath, newPath, moved);
      return kept ? [kept] : [];
    });
    return list.length === 0 ? undefined : { ...shape, list };
  }
  // This node names the renamed path: rewrite it here when the path before it stays.
  if (prefix.every((segment, index) => newPath[index] === segment) && newPath.length > prefix.length) {
    return { ...shape, segments: [...newPath.slice(prefix.length), ...path.slice(oldPath.length)] };
  }
  moved.push(...importLeaves(shape, prefix).map((leaf) => ({ ...leaf, path: [...newPath, ...leaf.path.slice(oldPath.length)] })));
  return undefined;
}
