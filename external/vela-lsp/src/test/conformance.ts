import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { runCompiler } from "../compilerRunner.js";
import type { VelaDiagnostic } from "../vela/model.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { findPythonCommand } from "./python.js";

/** Compiler and LSP verdicts on the same entry file, with the same project and stdlib roots. */

export const lspRoot = resolve(".");
export const velaRoot = resolve("..", "..");

export interface CompilerVerdict {
  ok: boolean;
  /** The warnings of an accepted program, as `file:line: text`; the compiler prints them only on success. */
  warnings: string[];
  message?: string;
  hint?: string;
  file?: string;
  line?: number;
  column?: number;
}

export interface LspVerdict {
  /** Errors on the entry file, including the ones raised on its imports. */
  entryErrors: VelaDiagnostic[];
  /** Errors of every analyzed file, keyed by normalized path. */
  errorsByFile: Map<string, VelaDiagnostic[]>;
  /** Every diagnostic of every analyzed file, for duplicate checks. */
  diagnosticsByFile: Map<string, VelaDiagnostic[]>;
}

export interface ConformanceCase {
  entry: string;
  projectRoot: string;
  /** Directory holding `stdlib/`; the shipped stdlib when omitted. */
  stdlibParent?: string;
}

const python = findPythonCommand();

export function pathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export async function compilerVerdict(testCase: ConformanceCase): Promise<CompilerVerdict> {
  const outDir = mkdtempSync(join(tmpdir(), "vela-conformance-"));
  try {
    const result = await runCompiler(testCase.entry, join(outDir, "out.de1"), testCase.projectRoot, velaRoot, undefined, undefined, {
      pythonCommand: python,
      projectRoots: [testCase.projectRoot],
      stdlibRoot: testCase.stdlibParent,
    });
    if (result.ok) {
      const warnings = [...result.stdout.matchAll(/^warning: (.*)\r?\n --> (.*):(\d+):\d+\s*$/gmu)]
        .map((match) => `${pathKey(match[2]!)}:${match[3]}: ${match[1]!.trim()}`);
      return { ok: true, warnings };
    }
    const message = /^error: (.*)$/mu.exec(result.stderr)?.[1]?.trim();
    const location = /^ --> (.*):(\d+):(\d+)\s*$/mu.exec(result.stderr);
    const hint = /^help: (.*)$/mu.exec(result.stderr)?.[1]?.trim();
    if (!message) {
      throw new Error(`compiler failed without a diagnostic (${result.error}): ${result.stderr}`);
    }
    return {
      ok: false,
      warnings: [],
      message,
      hint,
      file: location ? pathKey(location[1]!) : undefined,
      line: location ? Number(location[2]) : undefined,
      column: location ? Number(location[3]) : undefined,
    };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

export function lspVerdict(testCase: ConformanceCase): LspVerdict {
  const index = new WorkspaceIndex(lspRoot);
  index.configure([testCase.projectRoot], {
    requireMainDiagnostic: "currentFile",
    ...(testCase.stdlibParent ? { stdlibPath: join(testCase.stdlibParent, "stdlib") } : {}),
  });
  const uri = pathToFileURL(testCase.entry).toString();
  index.updateOpenDocument(uri, readFileSync(testCase.entry, "utf8"));
  const isError = (diagnostic: VelaDiagnostic) => diagnostic.severity === DiagnosticSeverity.Error;
  // Queried first: this analyzes the entry's whole import closure.
  const entryErrors = index.diagnostics(uri).filter(isError);
  const diagnosticsByFile = new Map(index.allFiles().map((state) => [pathKey(state.path), index.diagnostics(state.uri)]));
  const errorsByFile = new Map([...diagnosticsByFile].map(([path, diagnostics]) => [path, diagnostics.filter(isError)]));
  return { entryErrors, errorsByFile, diagnosticsByFile };
}

/** A description of every disagreement; empty when the verdicts conform. */
export function conformanceProblems(compiler: CompilerVerdict, lsp: LspVerdict): string[] {
  const lspMessages = lsp.entryErrors.map((diagnostic) => `${diagnostic.range.start.line}: ${diagnostic.message}`);
  if (compiler.ok) {
    if (lspMessages.length > 0) {
      return [`compiler accepts, LSP reports ${JSON.stringify(lspMessages)}`];
    }
    // The same warnings: on the same line of the same file, with the compiler's text.
    const lspWarnings = [...lsp.diagnosticsByFile].flatMap(([file, diagnostics]) => diagnostics
      .filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Warning)
      .map((diagnostic) => `${file}:${diagnostic.range.start.line}: ${diagnostic.message}`));
    const missing = compiler.warnings.filter((warning) => !lspWarnings.includes(warning));
    const extra = lspWarnings.filter((warning) => !compiler.warnings.includes(warning));
    return [
      ...missing.map((warning) => `compiler warning '${warning}' has no LSP warning with that text on that line`),
      ...extra.map((warning) => `LSP warning '${warning}' is not a compiler warning`),
    ];
  }
  if (lspMessages.length === 0) {
    return [`compiler rejects (${compiler.message} at ${compiler.file}:${compiler.line}), LSP reports no error`];
  }
  if (compiler.file === undefined || compiler.line === undefined) {
    // An error without a location (an imported file's module shape): the same text, wherever the LSP puts it.
    return [...lsp.errorsByFile.values()].flat().some((diagnostic) => diagnostic.message === compiler.message)
      ? []
      : [`compiler error '${compiler.message}' has no LSP error with that text; LSP: ${JSON.stringify(lspMessages)}`];
  }
  // The same error: on the compiler's line, with the text the compiler prints after `error: `.
  const sameError = (lsp.errorsByFile.get(compiler.file) ?? [])
    .some((diagnostic) => diagnostic.range.start.line === compiler.line && diagnostic.message === compiler.message);
  return sameError ? [] : [`compiler error '${compiler.message}' at ${compiler.file}:${compiler.line} has no LSP error with that text on that line; LSP: ${JSON.stringify(
    [...lsp.errorsByFile].flatMap(([file, diagnostics]) => diagnostics.map((diagnostic) => `${file}:${diagnostic.range.start.line}: ${diagnostic.message}`)),
  )}`];
}

/** Diagnostics repeated with the same range, code and message (PROMPT 3.5). */
export function duplicateDiagnostics(lsp: LspVerdict): string[] {
  const duplicates: string[] = [];
  for (const [file, diagnostics] of lsp.diagnosticsByFile) {
    const seen = new Set<string>();
    for (const diagnostic of diagnostics) {
      const key = JSON.stringify([diagnostic.range.start.offset, diagnostic.range.end.offset, diagnostic.code, diagnostic.message]);
      if (seen.has(key)) {
        duplicates.push(`${file}: ${key}`);
      }
      seen.add(key);
    }
  }
  return duplicates;
}

/** Runs `work` over `items` with at most `limit` in flight, keeping input order in the result. */
export async function mapLimited<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const current = next++;
      results[current] = await work(items[current]!);
    }
  });
  await Promise.all(workers);
  return results;
}
