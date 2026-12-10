import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { InlayHint, Range } from "vscode-languageserver/node";
import { inlayHints } from "../lsp/features.js";
import { WorkspaceIndex, type FileState } from "../workspace/workspaceIndex.js";
import { lspRoot, velaRoot } from "./conformance.js";

// PROMPT 3.2: edits and inlay hints stay linear on large files, and range-scoped hints equal the whole file's hints
// filtered on the range.
const ALL_HINTS = { inlayHints: { parameterNames: true, inferredTypes: true, layout: true } };

// The local objects `boxed` and `d` are destroyed at the end of their scope: no Free.
const header = "module app {\n    import stdlib::types::int::{Int};\n    import stdlib::types::{bool, char, float, string, array, matrix};\n    import stdlib::math::{Max};\n";
const fn = (i: number) => `    I16 f${i}(I16 a) { Int boxed = a; I16 r = boxed.Abs() + Max(a, ${i}); if (r > ${i} && a != 0) { ret r; } ret a; }\n`;
const cls = (i: number) => `    class C${i} { I16 v; OnAlloc(I16 x) { v = x; } I16 Get(I16 a) { ret v + a; } }\n    class D${i} : C${i} { OnAlloc(I16 x) { v = x; } I16 Twice() { ret self.Get(1) + self.Get(2); } }\n    I16 use${i}() { D${i} d = Init<D${i}>(x: ${i}); I16 r = d.Twice() + d.Get(3); ret r; }\n`;

/** The PROMPT 3.2 file: N functions, then `main` calling `f0(k)`. */
function generated(n: number, k: number): string {
  return header + Array.from({ length: n }, (_, i) => fn(i)).join("") + `    I16 main() { ret f0(${k}); }\n}\n`;
}

function classes(n: number): string {
  return "module app {\n" + Array.from({ length: n }, (_, i) => cls(i)).join("") + "    I16 main() { ret use0(); }\n}\n";
}

function open(source: string, name: string, projectRoot = velaRoot) {
  const index = new WorkspaceIndex(lspRoot);
  index.configure([projectRoot], { requireMainDiagnostic: "off", ...ALL_HINTS });
  const uri = pathToFileURL(resolve(name)).toString();
  index.updateOpenDocument(uri, source);
  index.lspDiagnostics(uri);
  return { index, uri };
}

/** The server's previous behaviour: every hint of the file, kept when its position is in the half-open range. */
function filtered(hints: InlayHint[], range: Range): InlayHint[] {
  return hints.filter(({ position }) => !(position.line < range.start.line || position.line > range.end.line
    || (position.line === range.start.line && position.character < range.start.character)
    || (position.line === range.end.line && position.character >= range.end.character)));
}

/** Line windows of several sizes and alignments, including ranges that start and end inside a line. */
function ranges(source: string): Range[] {
  const lines = source.split(/\r?\n/u);
  const result: Range[] = [{ start: { line: 0, character: 0 }, end: { line: lines.length, character: 0 } }];
  for (const size of [1, 3, 60]) {
    const step = Math.max(1, Math.floor(lines.length / 40));
    for (let line = 0; line < lines.length; line += step) {
      result.push({ start: { line, character: 0 }, end: { line: line + size, character: 0 } });
      const width = lines[line]!.length;
      result.push({ start: { line, character: Math.floor(width / 2) }, end: { line: line + size - 1, character: Math.floor(width / 3) + 1 } });
    }
  }
  return result;
}

function expectRangeEquivalence(source: string, name: string, projectRoot?: string): number {
  const { index, uri } = open(source, name, projectRoot);
  const state = index.get(uri)!;
  const all = inlayHints(index, state);
  for (const range of ranges(source)) {
    expect(inlayHints(index, state, range), `${name} ${JSON.stringify(range)}`).toEqual(filtered(all, range));
  }
  return all.length;
}

function corpus(): { name: string; entry: string; projectRoot: string }[] {
  const conformance = join(lspRoot, "src", "test", "fixtures", "conformance");
  const examples = join(velaRoot, "examples");
  return [
    ...readdirSync(conformance, { withFileTypes: true }).map((entry) => entry.isDirectory()
      ? { name: entry.name, entry: join(conformance, entry.name, "main.vl"), projectRoot: join(conformance, entry.name) }
      : { name: entry.name, entry: join(conformance, entry.name), projectRoot: conformance }),
    ...readdirSync(examples)
      .filter((name) => name.endsWith(".vl") && name !== "tags.vl")
      .map((name) => ({ name: `examples/${name}`, entry: join(examples, name), projectRoot: examples })),
  ];
}

/** Smallest of `runs` timings, to keep scheduler noise out of the budgets. */
function fastest(runs: number, work: (run: number) => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    work(run);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

function measure(n: number) {
  const { index, uri } = open(generated(n, 1), `perf-edit-${n}.vl`);
  const edit = fastest(3, (run) => index.updateOpenDocument(uri, generated(n, run + 2)));
  // The hints of one analysis are cached: each timed request follows an untimed edit, so it computes them.
  let version = 10;
  const afterEdit = (request: (state: FileState) => void) => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const state = index.updateOpenDocument(uri, generated(n, version++));
      best = Math.min(best, fastest(1, () => request(state)));
    }
    return best;
  };
  const full = afterEdit((state) => inlayHints(index, state));
  const middle = Math.floor(n / 2);
  const window = afterEdit((state) => inlayHints(index, state, { start: { line: middle, character: 0 }, end: { line: middle + 60, character: 0 } }));
  return { edit, full, window };
}

describe("range-scoped inlay hints (PROMPT 3.2)", () => {
  it("equal the whole file's hints filtered on the range, on every corpus program and example", () => {
    let total = 0;
    for (const item of corpus()) {
      total += expectRangeEquivalence(readFileSync(item.entry, "utf8"), item.name, item.projectRoot);
    }
    expect(total).toBeGreaterThan(50);
  }, 120_000);

  it("equal the whole file's hints filtered on the range, on generated files", () => {
    expect(expectRangeEquivalence(generated(300, 1), "inlay-generated.vl")).toBeGreaterThan(300);
    expect(expectRangeEquivalence(generated(300, 1).replace(/\n/gu, "\r\n"), "inlay-generated-crlf.vl")).toBeGreaterThan(300);
    expect(expectRangeEquivalence(classes(100), "inlay-classes.vl")).toBeGreaterThan(300);
  }, 120_000);
});

describe("editing performance on large files (PROMPT 3.2)", () => {
  it("keeps an edit and inlay hints within budget and linear from N=1000 to N=3000", () => {
    const small = measure(1000);
    const large = measure(3000);
    const report = JSON.stringify({ small, large });
    expect(large.edit, report).toBeLessThan(1500);
    expect(large.window, report).toBeLessThan(200);
    expect(large.edit / small.edit, report).toBeLessThanOrEqual(3.6);
    expect(large.full / small.full, report).toBeLessThanOrEqual(3.6);
  }, 180_000);
});
