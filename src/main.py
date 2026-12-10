from __future__ import annotations

import argparse
import sys
from collections.abc import Callable
from pathlib import Path

from src.lexer.lexer import Lexer
from src.parser.parser import Parser
from src.semantic.type_checker import TypeChecker
from src.semantic.module_resolver import ModuleResolver
from src.ir.builder import IRBuilder
from src.ir.instructions import IROp, IRInstr
from src.optimizer.constant_folder import constant_fold
from src.optimizer.dead_code import eliminate_dead_code
from src.optimizer.strength_reduction import strength_reduce
from src.optimizer.devirtualizer import devirtualize
from src.optimizer.inliner import inline_functions
from src.optimizer.escape_analysis import escape_analyze
from src.codegen.asm_emitter import AsmEmitter
from src.codegen.cpu_target import validate_inline_asm
from src.errors import DiagnosticCollector, SemanticError, VelaError
from src.parser.ast_nodes import FunctionDecl, Program
from src.semantic.inheritance import DESTROY_SLOT, VtableInfo

# The destroy target of a class without destruction, in `_devirtualize_unique_vcalls`.
DESTROY_SLOT_TRIVIAL = ""


def _require_main_function(ast: Program) -> None:
    """Require a source-level main function before backend entry selection."""
    for module in ast.modules:
        for item in module.body:
            if (
                isinstance(item, FunctionDecl)
                and item.name == "main"
                and not item.is_skeleton
            ):
                return

    location = ast.modules[0].location if ast.modules else None
    raise SemanticError(
        "program entry point 'main' is not defined",
        location,
        hint="define a top-level function named 'main'",
    )


def _devirtualize_unique_vcalls(
    instrs: list[IRInstr],
    vtables: dict[str, VtableInfo],
    is_subtype: Callable[[str, str], bool] | None = None,
) -> list[IRInstr]:
    """Resolve a VCALL only when its method and slot have one implementation.

    With ``is_subtype``, only classes below the receiver's static class or
    type count: the whole program's classes are known.
    """
    def candidates_for(instr: IRInstr) -> set[str]:
        found: set[str] = set()
        for vtable in vtables.values():
            if (instr.receiver_class is not None and is_subtype is not None
                    and not is_subtype(vtable.class_name, instr.receiver_class)):
                continue
            entry = vtable.entry_at(instr.imm)
            if entry is None and instr.imm == DESTROY_SLOT:
                # A class whose objects need no destruction is a target too.
                found.add(DESTROY_SLOT_TRIVIAL)
            elif entry is not None and entry.method_name == instr.label:
                found.add(entry.mangled_name)
        return found

    result: list[IRInstr] = []
    for instr in instrs:
        candidates = (
            candidates_for(instr)
            if instr.op == IROp.VCALL
            and instr.label is not None
            and isinstance(instr.imm, int)
            else set()
        )
        if len(candidates) == 1 and DESTROY_SLOT_TRIVIAL not in candidates:
            result.append(IRInstr(
                op=IROp.CALL,
                dest=instr.dest,
                label=next(iter(candidates)),
                arg_count=instr.arg_count,
            ))
        else:
            result.append(instr)
    return result


def compile_source(
    source: str,
    filename: str = "<stdin>",
    project_root: str | Path | None = None,
    stdlib_root: str | Path | None = None,
    project_roots: list[str | Path] | None = None,
    diagnostics: DiagnosticCollector | None = None,
) -> str:
    """Compile Vela source code to .de1 assembly text.

    *project_root* is the directory used to resolve ``import pkg::{mod}``
    statements.  Defaults to the parent directory of *filename*.

    *stdlib_root* is the directory containing the ``stdlib/`` hierarchy used
    to resolve ``import stdlib::...`` declarations.  When omitted, the
    compiler's bundled standard library is used.

    *diagnostics*, when given, receives the warnings reported during
    compilation; errors are still raised as :class:`VelaError`.
    """
    if project_root is None:
        project_root = Path(filename).resolve().parent
    project_root = Path(project_root)
    configured_stdlib_root = Path(stdlib_root) if stdlib_root is not None else None

    # lex
    lexer = Lexer(source, filename)
    tokens = lexer.tokenize()

    # parse
    parser = Parser(tokens, filename)
    ast = parser.parse()

    # semantic analysis with import resolution
    resolver = ModuleResolver(
        project_root,
        stdlib_root=configured_stdlib_root,
        project_roots=[Path(root) for root in project_roots or []],
    )
    checker = TypeChecker(module_resolver=resolver, diagnostics=diagnostics)
    checker.check(ast)
    _require_main_function(ast)

    # IR generation covers every module the checker loaded, not only this file.
    builder = IRBuilder(checker)
    func_ir = builder.build(ast)
    # Inline ASM rules hold for the source, not only for the code optimization keeps.
    validate_inline_asm([instr.asm_lines for body in func_ir.values()
                         for instr in body if instr.op == IROp.ASM_INLINE])

    for name in func_ir:
        ir = func_ir[name]
        ir = constant_fold(ir)
        ir = strength_reduce(ir)
        ir = devirtualize(ir, checker.vtables)
        # Resolve receiver-independent virtual calls before taking the
        # snapshot used for call-count-aware inlining.
        ir = _devirtualize_unique_vcalls(ir, checker.vtables, checker.is_subtype)
        func_ir[name] = ir

    inline_bodies = {n: list(body) for n, body in func_ir.items()}

    for name in func_ir:
        ir = func_ir[name]
        ir = inline_functions(ir, inline_bodies)
        ir = constant_fold(ir) # re-fold after inlining
        # Inlining can expose an allocation and vtable store that make a
        # previously unresolved receiver's concrete class visible.
        ir = devirtualize(ir, checker.vtables)
        # A receiver-independent proof is also possible when every known
        # vtable maps this exact method/slot pair to the same implementation.
        ir = _devirtualize_unique_vcalls(ir, checker.vtables, checker.is_subtype)
        ir = escape_analyze(ir)
        ir = eliminate_dead_code(ir)
        func_ir[name] = ir

    # emit assembly
    emitter = AsmEmitter(checker)
    asm_text = emitter.emit(func_ir)

    return asm_text


def _argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="velac",
        description="Compile a Vela source file to .de1 assembly.",
    )
    parser.add_argument("input", type=Path, metavar="INPUT", help="input .vl source file")
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        metavar="OUTPUT",
        help="output .de1 file (default: INPUT stem in the current directory)",
    )
    parser.add_argument(
        "--project-root",
        type=Path,
        metavar="DIR",
        help="root used to resolve non-stdlib imports (default: input directory)",
    )
    parser.add_argument(
        "--stdlib-root",
        type=Path,
        metavar="DIR",
        help="root containing the stdlib/ directory (default: bundled stdlib)",
    )
    return parser


def _report(text: str) -> None:
    """Print to the console; a character its encoding lacks, quoted from the source, is escaped."""
    encoding = sys.stdout.encoding or "utf-8"
    print(text.encode(encoding, errors="backslashreplace").decode(encoding))


def main(argv: list[str] | None = None) -> None:
    args = _argument_parser().parse_args(argv)
    input_file: Path = args.input
    output_file: Path = args.output or Path(f"{input_file.stem}.de1")

    try:
        source = input_file.read_text(encoding="utf-8")
    except FileNotFoundError:
        print(f"error: file not found: {input_file}")
        raise SystemExit(1)

    diagnostics = DiagnosticCollector()
    try:
        asm = compile_source(
            source,
            str(input_file),
            project_root=args.project_root,
            stdlib_root=args.stdlib_root,
            diagnostics=diagnostics,
        )
    except VelaError as e:
        if diagnostics.diagnostics:
            _report(diagnostics.dump())
        _report(str(e))
        raise SystemExit(1)
    if diagnostics.diagnostics:
        _report(diagnostics.dump())

    output_file.write_text(asm, encoding="utf-8")

    print(f"[velac] Compiled {input_file} -> {output_file}")


if __name__ == "__main__":
    main()
