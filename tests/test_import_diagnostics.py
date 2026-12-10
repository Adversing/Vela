"""Import warnings of PROMPT §3.8: text and line, and a clean standard library and examples."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.lexer.lexer import Lexer
from src.parser.parser import Parser
from src.semantic.module_resolver import ModuleResolver
from src.semantic.type_checker import TypeChecker


ROOT = Path(__file__).resolve().parents[1]


def located_warnings(source: str, path: Path) -> list[tuple[str, str, int]]:
    ast = Parser(Lexer(source, str(path)).tokenize(), str(path)).parse()
    checker = TypeChecker(ModuleResolver(ROOT))
    checker.check(ast)
    result = []
    for diagnostic in checker.diagnostics.diagnostics:
        assert diagnostic.location is not None
        result.append((diagnostic.message, diagnostic.location.file, diagnostic.location.line))
    return result


def warnings(source: str) -> list[tuple[str, int]]:
    return [(message, line) for message, _, line in located_warnings(source, ROOT / "imports.vl")]


@pytest.mark.parametrize(("source", "expected"), [
    pytest.param("module app {\nimport stdlib::math::{Abs, Abs};\nI16 main() { ret Abs(-1); }\n}",
                 [("duplicate import of 'Abs' (already imported at line 2)", 2)], id="duplicate-in-braces"),
    pytest.param("module app {\nimport stdlib::math::{Abs};\nimport stdlib::math::{Abs};\nI16 main() { ret Abs(-1); }\n}",
                 [("duplicate import of 'Abs' (already imported at line 2)", 3)], id="duplicate-repeated-import"),
    pytest.param("module app {\nimport stdlib::{math};\nimport stdlib::{math};\nI16 main() { ret math::Abs(-1); }\n}",
                 [("duplicate import of 'math' (already imported at line 2)", 3)], id="duplicate-module"),
    pytest.param("module app {\nimport stdlib::core::prelude::{Ptr};\nI16 main() { Ptr<I16> p = null;\nret 0; }\n}",
                 [("redundant import of 'Ptr': it is in the prelude", 2)], id="redundant-prelude-name"),
    pytest.param("module app {\nimport stdlib::math::{Abs, Clamp};\nI16 main() { ret Abs(-1); }\n}",
                 [("unused import 'Clamp'", 2)], id="unused-item"),
    pytest.param("module app {\nimport stdlib::math::*;\nI16 main() { ret 0; }\n}",
                 [("unused import 'stdlib::math::*'", 2)], id="unused-glob"),
    pytest.param("module app {\nimport stdlib::math::{Abs};\nimport stdlib::math::*;\nI16 main() { ret Abs(-1); }\n}",
                 [("unused import 'stdlib::math::*'", 3)], id="glob-covered-by-explicit-imports"),
    pytest.param("module app {\nimport stdlib::math::*;\nI16 Abs(I16 x) { ret x; }\nI16 main() { ret Abs(-1); }\n}",
                 [("unused import 'stdlib::math::*'", 2)], id="glob-covered-by-a-declaration"),
    pytest.param("module app {\nimport stdlib::math::{Abs};\nimport stdlib::math::*;\nI16 main() { ret Abs(-1) + Clamp(5, 0, 3); }\n}",
                 [], id="glob-with-one-used-name"),
])
def test_import_warning_text_and_line(source, expected):
    assert warnings(source) == expected


STDLIB_MODULES = sorted(
    path.relative_to(ROOT).with_suffix("").as_posix().replace("/", "::")
    for path in (ROOT / "stdlib").rglob("*.vl")
)


@pytest.mark.parametrize("module", STDLIB_MODULES)
def test_stdlib_module_compiles_without_warnings(module):
    # Importing a module checks all of it and reports its own warnings in its file;
    # only the probe's own unused glob is expected.
    probe = ROOT / "imports.vl"
    if module == "stdlib::core::prelude":
        # Every program loads the prelude: a program without imports checks it.
        assert located_warnings("module app {\nI16 main() { ret 0; }\n}", probe) == []
        return
    source = f"module app {{\nimport {module}::*;\nI16 main() {{ ret 0; }}\n}}"
    assert located_warnings(source, probe) == [(f"unused import '{module}::*'", str(probe), 2)]


# examples/tags.vl is the owner's working file, outside the PROMPT.
@pytest.mark.parametrize("example", sorted(path.name for path in (ROOT / "examples").glob("*.vl")
                                            if path.name != "tags.vl"))
def test_example_compiles_without_warnings(example):
    path = ROOT / "examples" / example
    assert located_warnings(path.read_text(encoding="utf-8"), path) == []


def _documented_modules():
    import re

    for doc in sorted((ROOT / "docs").glob("*.md")) + [ROOT / "README.md"]:
        text = doc.read_text(encoding="utf-8")
        for index, match in enumerate(re.finditer(r"```vl\r?\n([\s\S]*?)```", text), start=1):
            block = match.group(1)
            if block.lstrip().startswith(("module ", "/*@docs")) and "module " in block:
                line = text[:match.start()].count("\n") + 2
                yield pytest.param(block, id=f"{doc.name}:{line}")


@pytest.mark.parametrize("block", list(_documented_modules()))
def test_documented_module_compiles_without_warnings(block):
    # §3.8: the code blocks of the documentation compile without warnings.
    assert located_warnings(block, ROOT / "documented.vl") == []
