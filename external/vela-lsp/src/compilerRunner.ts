import { existsSync } from "node:fs";
import { pythonInvocation, runProcess, type ProcessCancellationToken } from "./pythonProcess.js";

export interface CompilerRunResult {
  ok: boolean;
  exitCode: number;
  output: string;
  stdout: string;
  stderr: string;
  error?: string;
  cancelled?: boolean;
  timedOut?: boolean;
}

export interface CompilerRuntimeOptions {
  pythonCommand?: string;
  stdlibRoot?: string;
  projectRoots?: string[];
  /** Maximum compiler runtime before the child is terminated. */
  timeoutMs?: number;
}

const DEFAULT_COMPILER_TIMEOUT_MS = 60_000;

export async function runCompiler(
  inputPath: string,
  outputPath: string,
  projectRoot: string,
  compilerRoot: string,
  sourceText?: string,
  token?: ProcessCancellationToken,
  options: CompilerRuntimeOptions = {},
): Promise<CompilerRunResult> {
  if (!inputPath || (sourceText === undefined && !existsSync(inputPath))) {
    return { ok: false, exitCode: -1, output: outputPath, stdout: "", stderr: "", error: `Vela source file not found: ${inputPath}` };
  }
  const mode = sourceText === undefined ? "--disk" : "--stdin";
  const python = pythonInvocation(options.pythonCommand);
  const result = await runProcess(
    python.command,
    [...python.args, "-c", compileScript(), inputPath, outputPath, projectRoot, options.stdlibRoot ?? "", JSON.stringify(options.projectRoots ?? [projectRoot]), mode],
    compilerRoot,
    "compiler",
    compilerTimeout(options.timeoutMs),
    sourceText,
    token,
  );
  return {
    ok: result.code === 0 && !result.cancelled && !result.timedOut && !result.failure,
    exitCode: result.code ?? -1,
    output: outputPath,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.cancelled
      ? "compiler cancelled"
      : result.timedOut
        ? `compiler timed out after ${compilerTimeout(options.timeoutMs)}ms`
        : result.failure
          ? result.failure
      : result.code === 0
        ? undefined
        : result.code === -1
          ? `could not start Python command '${python.command}'; set vela.pythonPath to Python 3.12 or newer`
          : `compiler exited with code ${result.code}`,
    cancelled: result.cancelled,
    timedOut: result.timedOut,
  };
}

function compilerTimeout(configured: number | undefined): number {
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? Math.max(1, Math.trunc(configured))
    : DEFAULT_COMPILER_TIMEOUT_MS;
}

function compileScript(): string {
  return [
    "import sys",
    "from pathlib import Path",
    "from src.diagnostics import DiagnosticCollector",
    "from src.errors import VelaError",
    "from src.main import compile_source",
    "import json",
    // Node writes the source and reads the diagnostics as UTF-8, whatever the console's locale encoding.
    "sys.stdout.reconfigure(encoding='utf-8')",
    "sys.stderr.reconfigure(encoding='utf-8')",
    "input_file, output_file, project_root, stdlib_root, project_roots_json, mode = sys.argv[1:7]",
    "project_roots = json.loads(project_roots_json)",
    "source = sys.stdin.buffer.read().decode('utf-8') if mode == '--stdin' else Path(input_file).read_text(encoding='utf-8')",
    // Warnings go to stdout as the command line prints them, before the error if there is one.
    "diagnostics = DiagnosticCollector()",
    "try:",
    "    asm = compile_source(source, input_file, project_root=project_root, stdlib_root=stdlib_root or None, project_roots=project_roots, diagnostics=diagnostics)",
    "except VelaError as error:",
    "    if diagnostics.diagnostics:",
    "        print(diagnostics.dump(), flush=True)",
    "    print(str(error), file=sys.stderr)",
    "    sys.exit(1)",
    "if diagnostics.diagnostics:",
    "    print(diagnostics.dump())",
    "Path(output_file).parent.mkdir(parents=True, exist_ok=True)",
    "Path(output_file).write_text(asm, encoding='utf-8')",
    "print(f'[velac] Compiled {input_file} -> {output_file}')",
  ].join("\n");
}
