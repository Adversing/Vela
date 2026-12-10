"""Where a standard library name is declared, for the import suggestion of an unknown name."""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from src.errors import VelaError
from src.lexer.lexer import Lexer
from src.parser.ast_nodes import ModuleDecl
from src.parser.parser import Parser

PRELUDE_PATH = ("stdlib", "core", "prelude")


@lru_cache(maxsize=4)
def _visible_declarations(stdlib_root: Path) -> tuple[tuple[str, str], ...]:
    """(name, module path) of every `[[visible]]` declaration of the stdlib files, sorted by path."""
    found: list[tuple[str, str]] = []
    folder = stdlib_root / "stdlib"
    for path in sorted(folder.rglob("*.vl")):
        segments = path.relative_to(stdlib_root).with_suffix("").parts
        if segments == PRELUDE_PATH:
            continue
        try:
            program = Parser(Lexer(path.read_text(encoding="utf-8"), str(path)).tokenize(), str(path)).parse()
        except VelaError:
            continue
        for module in program.modules:
            _collect(module, "::".join(segments[:-1] + (module.name,)), found)
    return tuple(found)


def _collect(module: ModuleDecl, key: str, found: list[tuple[str, str]]) -> None:
    for node in module.body:
        if "visible" not in getattr(node, "tags", ()):
            continue
        if isinstance(node, ModuleDecl):
            _collect(node, f"{key}::{node.name}", found)
        else:
            found.append((getattr(node, "name"), key))


def import_suggestion(name: str, stdlib_root: Path) -> str | None:
    """`import stdlib::types::int::{Int};` when a stdlib module declares ``name`` visibly."""
    for declared, module in _visible_declarations(stdlib_root.resolve()):
        if declared == name:
            return f"import {module}::{{{name}}};"
    return None
