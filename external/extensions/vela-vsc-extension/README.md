# Vela VS Code Extension

This extension adds VS Code and Cursor support for Vela `.vl` files. It ships the official
`vela-lsp` language server and the runtime assets that server needs to resolve
stdlib imports and run compile-oriented commands.

## Features

- Syntax highlighting for Vela and generated Vela assembly, including type
  parameters and type arguments (`class Pair<A, B>`, `Init<Pair<U8, P>>(...)`),
  named arguments (`y0: 4`), `primitive`, `true`, `false` and `Self`. The
  prelude's names (`I16`, `B8`, `Ptr`, `Ref`, `Init`, `Print`, ...) are coloured
  as library types and functions.
- Language configuration for brackets, comments, indentation, auto-closing, and
  Vela identifier words.
- Vela source recognizes `//` line comments and `/* ... */` block comments,
  including `/*@docs ... */` source documentation blocks.
- Vela assembly highlighting (`.de1`) recognizes `//` and `/* ... */` comments;
  `#` does not start a comment. It remains valid only as the optional prefix
  of a shift amount, for example `LSL R0, R1, #5`. Its remaining syntax
  includes case-insensitive mnemonics, `R0`–`R15`, `SP`, `LR`, `PC`, `LE`,
  `HEX`, and `V`/`VB`/`F` immediates.
- Snippets for common modules, functions, classes, types, lifecycle methods,
  generic classes and functions, objects in place (`Init<T>`) and on the heap
  (`Init<Ptr<T>>`), the prelude functions, the `Int` and `Array` imports, and
  inline ASM.
- LSP features from the official server: completions, hover, diagnostics,
  semantic tokens, formatting, rename, references, code actions, inlay hints,
  folding, document links, workspace symbols, call hierarchy, and type
  hierarchy.
- Read-only virtual documents for the bundled stdlib, its prelude
  (`vela-stdlib:/core/prelude.vl`) included, and generated assembly.

## Requirements

VS Code provides the Node runtime used to start the TypeScript language server.
Python 3.12 or newer is required for compile and assembly commands. Running a
program through the CPU simulator requires Python 3.13 or newer, matching the
CPU project's runtime requirement. Run also requires the Icarus Verilog
executables `iverilog` and `vvp` on the workspace extension host's `PATH`.
The extension runs in the workspace extension host, so Remote SSH, WSL, and
development-container workspaces resolve Python on the remote side.

## Opening A Vela Project

Open the directory that contains your Vela source tree. Files ending in `.vl`
use the `vela` language id automatically. Imports are resolved from the
owning workspace folder, from `vela.projectRoot` when set for that folder, and
from the bundled standard library. In a multi-root workspace, commands use the
folder containing the active file rather than the first folder in the window.

## Comments And Documentation

Vela `.vl` source uses `//` for line comments and `/* ... */` for non-nesting
block comments, which may span lines. The `#` character is not a Vela comment
delimiter. The same comment delimiters apply inside an inline
`ASM(...) { ... }` block and in standalone/generated `.de1` assembly. In
assembly only, `#` remains an optional prefix for pseudo- and barrel-shift
amounts (`LSL R0, R1, #5` or `ADD R0, R1, R2, LSR # V3`). It is invalid in
other code positions: in particular, `MOV R0, #5` is not a valid generic
immediate and `# text` is not a comment. Hashes inside strings, character
literals, `//` comments, and `/* ... */` comments remain data.

ASM bindings such as `[[in]] R0 = x;` belong only in the `ASM(...)` list. The
body is raw DE1 assembly, so `[[...]]` written there is reported as an error,
as the compiler does.

The external CPU project retains its own assembler syntax. Vela targets its
current assembler with legal symbols, removes source slash comments, and
normalizes optional shift prefixes. Literal hashes and other string bytes are
preserved. No modifications to CPU sources, tools, examples, or documentation
are required.

A block beginning with `/*@docs` documents the immediately following symbol
when only whitespace separates the closing `*/` from its declaration:

```vl
/*@docs
# Length

Returns **the vector length** $\sqrt{x^2 + y^2}$.
*/
F16 Length() {
    // ...
}
```

The payload is Markdown, so headings, emphasis, code, lists, and paragraphs are
rendered in documentation tooltips. Inline LaTeX between single dollar signs,
such as `$x^2$`, is rendered alongside the Markdown. Ordinary block comments
do not become documentation, and an intervening comment or token breaks the
immediate association.

Hover, completion, and signature help use only these source documentation
blocks. A declaration without VelaDoc still has its signature, but receives no
documentation from external Markdown files.

## Settings

- `vela.projectRoot`: optional project root for workspace imports.
- `vela.stdlibPath`: optional path to `stdlib` or to the parent containing it.
- `vela.pythonPath`: optional Python executable path or command name. Compile
  and assembly require 3.12+; Run Current Program requires 3.13+. It is an
  executable only, not a shell command, so do not append arguments.
- `vela.workspaceEntry`: entry `.vl` file relative to the project root.
- `vela.requireMainDiagnostic`: `off`, `currentFile`, or `workspaceEntry`.
- `vela.diagnostics.mode`: `openFiles` or `workspace`.
- `vela.inlayHints.parameterNames`: parameter name hints.
- `vela.inlayHints.inferredTypes`: inferred expression type hints.
- `vela.inlayHints.layout`: class size, field offset, and vslot hints.
- `vela.formatting.enabled`: formatter handlers.
- `vela.trace.server`: server trace logging in the Vela output channel.
- `vela.devCommands.dumpSymbolIndex`: enables the development symbol dump.
- `vela.statusBar.enabled`: shows LSP and Python runtime state in the status bar.
- `vela.cpuSimulatorPath`: path to the CPU repository root (the directory containing `src/cpu/simulation/runner.py`).

Project paths and Python settings are resource-scoped and can be set separately
in each folder of a multi-root workspace. Relative `vela.projectRoot` values are
resolved from that workspace folder; relative `vela.stdlibPath` values are
resolved from the resulting project root.

When `vela.pythonPath` is empty, the extension checks, in order:

1. `python.defaultInterpreterPath` and the legacy `python.pythonPath` setting
   used by compatible Python extensions in VS Code and Cursor.
2. `VIRTUAL_ENV`, `CONDA_PREFIX`, and `UV_PROJECT_ENVIRONMENT`.
3. `.venv` and `venv` under the Vela project root.
4. `python3`/`python` on Linux and macOS, or `python.exe`, `python3.exe`, and the
   `py` launcher on Windows.

Configured interpreter paths support `${workspaceFolder}` and `${env:NAME}`.
Every candidate is probed without a shell. The cached probe records the actual
version, which each command validates against its own 3.12 or 3.13 minimum.
Failed Python and external-tool probes are not retained, so installing a
runtime or updating `PATH` can succeed on the next command without reloading.
An invalid explicit `vela.pythonPath` produces an error instead of silently
running a different interpreter.

## Commands

- `Vela: Compile Current File`
- `Vela: Compile Workspace Entry`
- `Vela: Show Assembly`
- `Vela: Run Current Program`
- `Vela: Restart Language Server`
- `Vela: Show Language and Runtime Status`
- `Vela: Dump Symbol Index` when `vela.devCommands.dumpSymbolIndex` is enabled.

Command stdout, stderr, errors, and structured results are written to the
dedicated `Vela` output channel.

In an untrusted workspace, syntax highlighting and language-server features
remain available, while compile, assembly generation, run commands, runtime
probes, and Vela tasks remain disabled until trust is granted. This prevents a
workspace from starting its configured Python or simulator executables.

Compile Current File, Show Assembly, and Run Current Program are available as
icons in the editor title and in the Vela editor context menu. Compile Workspace
Entry is also available from the context menu. The Vela status-bar item reports
the language-server state and, for the active `.vl` file, the resolved Python
version. Click it for the same actions, restart, output, and runtime details.

## Tasks

The extension contributes a `vela` TaskProvider. Run **Tasks: Run Task** to use
the automatically discovered Compile current file, Compile workspace entry, and
Run current program tasks. Multi-root workspaces get a workspace-entry task for
each folder.

Tasks can also be stored in `.vscode/tasks.json`:

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "Build Vela app",
      "type": "vela",
      "action": "compileWorkspace",
      "problemMatcher": []
    },
    {
      "label": "Run Vela main",
      "type": "vela",
      "action": "runCurrent",
      "file": "src/main.vl",
      "problemMatcher": []
    }
  ]
}
```

For `compileCurrent` and `runCurrent`, omit `file` to use the active `.vl` file.
Relative task paths resolve inside the task's workspace folder and traversal
outside that folder is rejected. Explicit absolute paths and `file:` URIs are
also supported. Tasks use VS Code/Cursor custom execution and the same safe
command path as the editor—no shell command is assembled. The task terminal
prints compiler/simulator output and artifact paths, preserves the command's
exit code, and forwards terminal cancellation to the active language-server
request. The extension does not contribute a debugger.

## Standard Library And Imports

The extension packages Vela's bundled `stdlib/`, including its VelaDoc source
blocks. Modules are namespaces: an import names a path of folders and modules,
then the elements it brings into scope. Standard-library and workspace imports
resolve through the language server:

```vela
module app {
    import stdlib::math::{Abs, Clamp};
    import stdlib::types::array::{Array};
    import pkg::{
        geo::{Point, Area},
        shapes::*,
    };

    I16 main() {
        Point p = Init<Point>(x: 1);
        Array<Point> points = Init<Array<Point>>(cap: 4);
        points.Push(p);
        I16 total = Abs(-5) + Area() + Side() + stdlib::math::Max(1, 2);
        ret Clamp(total + points.Get(0).x, lo: 0, hi: 99);
    }
}
```

`p` and `points` are objects held by value: each is destroyed at the end of its
scope, so they are not freed. A path from the root, such as
`stdlib::math::Max`, needs no import. The prelude's names (`I16`, `B8`, `Ptr`,
`Ref`, `Init`, `SizeOf`, `Print`, ...) need neither: `stdlib/core/prelude.vl`
declares them. The box classes `Int` and `Bool` and the generic `Array<T>` are
stdlib classes, imported like any other element. Elements of another module are
reachable only when tagged `[[visible]]`; the code action
"Mark 'X' [[visible]] in module M" adds the tag in the declaring file.
Document links to stdlib open `vela-stdlib:` virtual documents with real
stdlib source provided by the server.

## CPU Simulator

`Vela: Run Current Program` first compiles the active file, then runs the
generated `.de1` through the resolved Python runtime, calling the CPU's public
`src.cpu.simulation.runner.run_snapshot` API. Set `vela.cpuSimulatorPath` to the
CPU repository root, the directory containing `src/cpu/simulation/runner.py`; a
`run.py` inside that checkout is accepted for older settings, but it is never
executed and is not required. The simulator setting is resource-scoped, so each
folder in a multi-root workspace can target a different CPU checkout. The Run
command requires Python 3.13+, even if compile commands already succeeded with
Python 3.12. Before starting the compiler, the extension checks that both
`iverilog` and `vvp` are available without invoking a shell. Simulator stderr is
written to the Vela output channel and its most useful final line is included in
the error notification.

## Development And Packaging

Use the checked-in lockfile for repeatable installs and packaging:

```text
npm ci
npm run lint
npm test
npm run package:check
npm run package:vsix -- --out vela-vsc-extension.vsix
```

`npm run build` stages the sibling `vela-lsp` sources inside the extension,
compiles them with the extension's locked TypeScript/runtime dependencies, and
then copies only runtime artifacts. It does not install packages in or clean the
sibling `external/vela-lsp` checkout.

The full test suite compiles and runs a packaged program through the sibling
CPU checkout (`CPU/src/cpu/simulation/runner.py`) and Icarus RTL. It requires that CPU checkout, Python 3.13+, and
`iverilog`/`vvp` on the test process's `PATH`; missing tools fail the smoke test.
After building the sibling LSP and a VSIX, Windows development builds can verify
the archive against the compiler, stdlib, and LSP output with
`powershell -File scripts/verify-vsix.ps1 -VsixPath <package.vsix>`.

## Troubleshooting

Server not found:
Run `npm run build` in `Vela/external/extensions/vela-vsc-extension`. The build
script builds `../../vela-lsp` and copies `ext/vela-lsp/dist`, `src/`,
and `stdlib/` into the extension layout. Human-readable repository docs are not
runtime documentation assets.

Python not found:
Install Python 3.12+ for compilation or 3.13+ for the CPU simulator, or set
`vela.pythonPath` to the exact executable.
On Windows, `py` is supported and selects Python 3. On VS Code and Cursor, a
resource-scoped `python.defaultInterpreterPath` is also considered.

`stdlibPath` is wrong:
Set `vela.stdlibPath` to the `stdlib` directory or to its parent. Relative paths
are resolved from the project root.

`workspaceEntry` is invalid:
Use a `.vl` path relative to `vela.projectRoot` or the workspace folder. The
entry must stay under that root.

CPU simulator is not configured:
Set `vela.cpuSimulatorPath` to the CPU repository root (the directory containing
`src/cpu/simulation/runner.py`) before using `Vela: Run Current Program`.

Icarus Verilog tools are missing:
Install Icarus Verilog and verify both `iverilog -V` and `vvp -V` in the same
local, SSH, WSL, or container environment that hosts the workspace extension.
After changing `PATH`, restart VS Code or Cursor so its extension host inherits
the new environment. The Run command reports the missing executable names
before compiling.
