from pathlib import Path

import pytest

from src.errors import SemanticError
from src.lexer.lexer import Lexer
from src.main import compile_source
from src.parser.parser import Parser
from src.semantic.module_resolver import ModuleResolver
from src.semantic.type_checker import TypeChecker
from tests.cpu_helpers import run_program


def _write_module(root: Path, name: str, source: str) -> None:
    package = root / "lib"
    package.mkdir(exist_ok=True)
    (package / f"{name}.vl").write_text(source, encoding="utf-8")


def _check(root: Path, source: str, filename: str = "app.vl") -> TypeChecker:
    source_path = root / filename
    program = Parser(
        Lexer(source, str(source_path)).tokenize(),
        str(source_path),
    ).parse()
    checker = TypeChecker(ModuleResolver(root))
    checker.check(program)
    return checker


def test_dependency_type_resolves_in_exporter_without_leaking_to_consumer(tmp_path):
    _write_module(tmp_path, "hidden", "module hidden { [[visible]] alias PrivateWord <- I16; }")
    _write_module(
        tmp_path,
        "api",
        """
        module api {
            import lib::hidden::{PrivateWord};
            PrivateWord Echo(PrivateWord value) { ret value; }
            [[visible]] I16 Public() { ret Echo(7); }
        }
        """,
    )

    _check(
        tmp_path,
        "module app { import lib::api::{Public}; I16 main() { ret Public(); } }",
    )

    with pytest.raises(SemanticError, match="unknown type 'PrivateWord'"):
        _check(
            tmp_path,
            """
            module app {
                import lib::api::{Public};
                I16 main() { PrivateWord leaked = 1; ret Public(); }
            }
            """,
        )


def test_duplicate_import_of_same_module_is_idempotent(tmp_path):
    _write_module(tmp_path, "value", "module value { [[visible]] I16 Value() { ret 7; } }")

    _check(
        tmp_path,
        """
        module app {
            import lib::{value, value};
            I16 main() { ret value::Value(); }
        }
        """,
    )


def test_diamond_import_reuses_resolved_dependency_signatures(tmp_path):
    _write_module(tmp_path, "common", "module common { [[visible]] alias Shared <- I16; }")
    _write_module(
        tmp_path,
        "left",
        "module left { import lib::common::{Shared}; [[visible]] Shared Left(Shared value) { ret value; } }",
    )
    _write_module(
        tmp_path,
        "right",
        "module right { import lib::common::{Shared}; [[visible]] Shared Right(Shared value) { ret value; } }",
    )

    _check(
        tmp_path,
        """
        module app {
            import lib::{left::{Left}, right::{Right}};
            I16 main() { ret Left(1) + Right(2); }
        }
        """,
    )


def test_missing_dependency_type_is_reported_in_declaring_module(tmp_path):
    _write_module(tmp_path, "hidden", "module hidden { [[visible]] alias PrivateWord <- I16; }")
    _write_module(
        tmp_path,
        "broken",
        "module broken { PrivateWord Broken(PrivateWord value) { ret value; } }",
    )

    with pytest.raises(SemanticError, match="unknown type 'PrivateWord'") as exc_info:
        _check(
            tmp_path,
            "module app { import lib::{broken}; I16 main() { ret 0; } }",
        )

    assert "broken.vl" in str(exc_info.value)


def test_circular_element_imports_compile_and_run(tmp_path):
    # Imports may form cycles, as in Rust: each module needs only the other's declarations.
    _write_module(
        tmp_path,
        "a",
        "module a { import lib::b::{FromB}; [[visible]] I16 FromA() { ret FromB(); } }",
    )
    _write_module(
        tmp_path,
        "b",
        "module b { import lib::a::{FromA}; [[visible]] I16 FromB() { ret 1; } }",
    )

    source = "module app { import lib::a::{FromA}; I16 main() { ret FromA(); } }"
    assembly = compile_source(source, str(tmp_path / "app.vl"), project_root=tmp_path)
    assert run_program(assembly, max_cycles=100_000, timeout=30)["registers"]["R0"]["dec"] == 1
