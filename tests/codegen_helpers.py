"""Current emitted assembly with its real compilation-owned symbol metadata."""
from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

from src import main as compiler
from src.codegen.asm_emitter import AsmEmitter
from src.codegen.cpu_target import CpuSymbols
from src.ir.instructions import IRInstr


class Compilation(str):
    """An unchanged assembly string; membership never aliases historical names."""

    symbols: CpuSymbols

    def __new__(cls, assembly: str, symbols: CpuSymbols) -> Compilation:
        result = super().__new__(cls, assembly)
        result.symbols = symbols
        return result

    def local_labels(self, kind_prefix: str) -> list[str]:
        """Find retained compiler-local labels without assuming UID numbering."""
        definitions = set(self.splitlines())
        # This test-only inspection is confined here: semantic local identities
        # are internal metadata, not a reason to extend the production API.
        return [
            symbol
            for (_owner, name), symbol in self.symbols._roles.get("l", {}).items()
            if isinstance(name, tuple) and name and isinstance(name[0], str)
            and name[0].startswith(kind_prefix) and f"{symbol}:" in definitions
        ]


class _RecordingEmitter(AsmEmitter):
    def emit(self, func_ir: dict[str, list[IRInstr]]) -> Compilation:
        assembly = super().emit(func_ir)
        return Compilation(assembly, self.symbols)


def compile_with_symbols(
    source: str,
    filename: str = "<stdin>",
    project_root: str | Path | None = None,
    stdlib_root: str | Path | None = None,
    project_roots: list[str | Path] | None = None,
) -> Compilation:
    """Run the unchanged compiler pipeline and retain its emitter's symbol map."""
    with patch.object(compiler, "AsmEmitter", _RecordingEmitter):
        assembly = compiler.compile_source(
            source, filename, project_root, stdlib_root, project_roots,
        )
    assert isinstance(assembly, Compilation)
    return assembly
