"""Names in inline ASM operands resolve like bare names in the enclosing function (3.2)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from src.main import compile_source
from tests.cpu_helpers import assemble_programs, run_program


GEO = """
module geo {
    [[visible]] I16 count = 5;
    I16 secret = 9;
}
"""


def _project(tmp_path: Path) -> Path:
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "geo.vl").write_text(GEO, encoding="utf-8")
    return tmp_path


def _compile(root: Path, source: str) -> str:
    return compile_source(source, str(root / "app.vl"), project_root=root)


def _run(root: Path, source: str) -> int:
    return run_program(_compile(root, source), max_cycles=400_000, timeout=60)["registers"]["R0"]["dec"]


def _error(root: Path, source: str) -> SemanticError:
    with pytest.raises(SemanticError) as caught:
        _compile(root, source)
    return caught.value


def _line_of(source: str, needle: str) -> int:
    return next(index for index, line in enumerate(source.splitlines(), start=1) if needle in line)


def _load(name: str, prelude: str = "") -> str:
    return f"""
module app {{
    {prelude}
    I16 main() {{
        I16 result = 0;
        ASM([[out]] R0 = result;) {{
            MOV R1, ={name}
            MOVM R0, [R1]
        }}
        ret result;
    }}
}}
"""


# --- names that resolve ----------------------------------------------------------


@pytest.mark.parametrize("prelude", [
    "I16 count = 5;",
    "import pkg::geo::{count};",
    "import pkg::geo::*;",
    "import pkg::{geo::*};",
])
def test_global_reachable_without_prefix(tmp_path, prelude):
    assert _run(_project(tmp_path), _load("count", prelude)) == 5


def test_global_of_an_enclosing_module(tmp_path):
    assert _run(_project(tmp_path), """
    module app {
        I16 count = 6;
        module inner {
            [[visible]] I16 Read() {
                I16 result = 0;
                ASM([[out]] R0 = result;) {
                    MOV R1, =count
                    MOVM R0, [R1]
                }
                ret result;
            }
        }
        I16 main() { ret inner::Read(); }
    }
    """) == 6


@pytest.mark.parametrize("jump", ["B finish", "MOV R2, finish\nMOV PC, R2"])
def test_label_of_another_block(tmp_path, jump):
    assert _run(_project(tmp_path), f"""
    module app {{
        I16 main() {{
            I16 result = 0;
            ASM() {{
                {jump}
            }}
            ASM([[out]] R0 = result;) {{
                MOV R0, V99
                finish:
                MOV R0, V42
            }}
            ret result;
        }}
    }}
    """) == 42


def test_runtime_names(tmp_path):
    assembly = _compile(_project(tmp_path), """
    module app {
        I16 main() {
            I16 result = 0;
            ASM([[out]] R0 = result;) {
                MOVM R0, [__heap_start]
                MOV R2, __malloc
            }
            ret result;
        }
    }
    """)
    _, labels = assemble_programs(assembly)[0]
    assert run_program(assembly)["registers"]["R0"]["dec"] == labels["_vela_end"] + 4


def test_identifiers_inside_strings_and_characters_are_not_names(tmp_path):
    assert _run(_project(tmp_path), """
    module app {
        I16 main() {
            I16 result = 0;
            ASM([[out]] R0 = result;) {
                TEXT V0, V0, "coutn and undefined words", V255
                MOV R0, 'q'
            }
            ret result;
        }
    }
    """) == ord("q")


def test_expression_markers_and_shift_operands_are_not_names(tmp_path):
    source = """
    module app {
        I16 Seven() { ret 7; }
        I16 main() {
            I16 result = 0;
            ASM([[out]] R0 = result;) {
                MOV R3, V(Seven + 0)
                MOV R0, V3
                MOV R1, V2
                ADD R0, R0, R1, LSL V2
                ADD R0, R0, R1 LSL #1
                ADD R0, R0, R1, ASR # VB1
                MOV R4, V(5 + 2)
                ADD R0, R0, R4
            }
            ret result;
        }
    }
    """
    assembly = _compile(_project(tmp_path), source)
    assert "V( _vela_f1 + 0 )" in assembly
    # 3 + (2 << 2) + (2 << 1) + (2 >> 1) + 7
    assert run_program(assembly, max_cycles=400_000, timeout=60)["registers"]["R0"]["dec"] == 23


# --- names that do not resolve ---------------------------------------------------


@pytest.mark.parametrize(("prelude", "name", "hint"), [
    ("import pkg::{geo};", "count", None),
    ("I16 count = 5;", "coutn", "did you mean 'count'?"),
])
def test_unknown_operand_is_a_compile_error_on_the_block(tmp_path, prelude, name, hint):
    source = _load(name, prelude)
    error = _error(_project(tmp_path), source)
    assert error.message == (
        f"ASM operand '{name}' is neither a label of an ASM block, a runtime symbol, "
        "nor a function or global visible in this module"
    )
    assert error.location.line == _line_of(source, "ASM(")
    if hint is not None:
        assert error.diagnostic.hint == hint


def test_unknown_branch_target_uses_the_same_check(tmp_path):
    source = """
    module app {
        I16 main() {
            ASM() {
                BL Missing
            }
            ret 0;
        }
    }
    """
    error = _error(_project(tmp_path), source)
    assert error.message.startswith("ASM operand 'Missing' is neither a label of an ASM block")
    assert error.location.line == _line_of(source, "ASM(")


@pytest.mark.parametrize(("declaration", "use", "subject"), [
    ("I16 x = 1;", "x", "local variable 'x'"),
    ("", "v", "parameter 'v'"),
])
def test_local_variables_and_parameters_must_be_bound(tmp_path, declaration, use, subject):
    source = f"""
    module app {{
        I16 Read(I16 v) {{
            {declaration}
            ASM() {{
                MOV R1, ={use}
            }}
            ret v;
        }}
        I16 main() {{ ret Read(1); }}
    }}
    """
    error = _error(_project(tmp_path), source)
    assert error.message == f"{subject} cannot be named inside ASM; bind it with [[in]] or [[out]]"
    assert error.location.line == _line_of(source, "ASM(")


def test_fields_must_be_bound(tmp_path):
    source = """
    module app {
        class Box {
            I16 width;
            I16 Read() {
                ASM() {
                    MOV R1, =width
                }
                ret width;
            }
        }
        I16 main() { Box b = Init<Box>(); ret b.Read(); }
    }
    """
    error = _error(_project(tmp_path), source)
    assert error.message == "field 'width' cannot be named inside ASM; bind it with [[in]] or [[out]]"
    assert error.location.line == _line_of(source, "ASM(")


@pytest.mark.parametrize(("declaration", "name", "kind"), [
    ("class P { I16 x; }", "P", "class"),
    ("type P { skeleton U0 Hit(); }", "P", "type"),
    ("alias P <- I16;", "P", "alias"),
    ("module P { }", "P", "module"),
])
def test_declarations_that_are_not_functions_or_globals(tmp_path, declaration, name, kind):
    source = f"""
    module app {{
        {declaration}
        I16 main() {{
            ASM() {{
                MOV R1, ={name}
            }}
            ret 0;
        }}
    }}
    """
    error = _error(_project(tmp_path), source)
    assert error.message == (
        f"'{name}' is a {kind}; ASM operands can name only functions, globals, labels and runtime symbols"
    )
    assert error.location.line == _line_of(source, "ASM(")


def test_private_element_of_another_module(tmp_path):
    source = _load("secret", "import pkg::geo::*;")
    error = _error(_project(tmp_path), source)
    assert error.message == "'pkg::geo::secret' is private to module 'pkg::geo'"
    assert error.diagnostic.hint == "mark it [[visible]] in module pkg::geo"
    assert error.location.line == _line_of(source, "ASM(")
