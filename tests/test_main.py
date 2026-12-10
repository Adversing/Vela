import io
import sys
from pathlib import Path

import pytest

from src import main as compiler
from src.errors import SemanticError
from src.main import compile_source, main
from tests.codegen_helpers import Compilation, compile_with_symbols
from tests.cpu_helpers import run_program


BUNDLED_CORE = Path(__file__).resolve().parents[1] / "stdlib" / "core"


def _custom_sdk(root: Path) -> Path:
    """A configured stdlib root replaces the bundled one, so it carries its own core modules."""
    for source in BUNDLED_CORE.glob("*.vl"):
        _write_module(root / "stdlib" / "core" / source.name, source.read_text(encoding="utf-8"))
    return root


def _write_module(path: Path, source: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(source, encoding="utf-8")


def test_compile_source_resolves_configured_stdlib_root(tmp_path):
    project_root = tmp_path / "project"
    stdlib_root = _custom_sdk(tmp_path / "custom-sdk")
    _write_module(
        stdlib_root / "stdlib" / "custom" / "answer.vl",
        "module answer { [[visible]] I16 CustomAnswer() { ret 42; } }",
    )

    asm = compile_source(
        """
        module app {
            import stdlib::custom::answer::{CustomAnswer};
            I16 main() { ret CustomAnswer(); }
        }
        """,
        str(project_root / "main.vl"),
        project_root=project_root,
        stdlib_root=stdlib_root,
    )

    assert "main:" in asm
    # The optimizer may inline the imported function, but its value proves
    # that the custom module was resolved and lowered.
    assert "V42" in asm


def test_compile_source_still_uses_bundled_stdlib_by_default(tmp_path):
    asm = compile_with_symbols(
        """
        module app {
            import stdlib::math::*;
            I16 main() { ret Abs(-5); }
        }
        """,
        str(tmp_path / "main.vl"),
        project_root=tmp_path,
    )

    assert "main:" in asm
    # Abs is a linear ASM body from the bundled stdlib, inlined at the call site.
    assert "ABS " in asm
    assert run_program(asm)["registers"]["R0"]["dec"] == 5


def test_cli_forwards_project_and_stdlib_roots(tmp_path, capsys):
    project_root = tmp_path / "project"
    stdlib_root = _custom_sdk(tmp_path / "custom-sdk")
    input_file = tmp_path / "entry.vl"
    output_file = tmp_path / "entry.de1"
    _write_module(
        project_root / "pkg" / "local.vl",
        "module local { [[visible]] I16 LocalValue() { ret 1; } }",
    )
    _write_module(
        stdlib_root / "stdlib" / "custom" / "extra.vl",
        "module extra { [[visible]] I16 ExtraValue() { ret 2; } }",
    )
    input_file.write_text(
        """
        module app {
            import pkg::local::{LocalValue};
            import stdlib::custom::extra::{ExtraValue};
            I16 main() { ret LocalValue() + ExtraValue(); }
        }
        """,
        encoding="utf-8",
    )

    main([
        str(input_file),
        "--project-root", str(project_root),
        "--stdlib-root", str(stdlib_root),
        "-o", str(output_file),
    ])

    assert "main:" in output_file.read_text(encoding="utf-8")
    assert str(output_file) in capsys.readouterr().out


def test_cli_prints_warnings_and_still_compiles(tmp_path, capsys):
    input_file = tmp_path / "main.vl"
    output_file = tmp_path / "main.de1"
    input_file.write_text(
        "module app {\n    import stdlib::types::bool::{Bool};\n    I16 main() {\n"
        "        B8 owned = true;\n        ret Cast<I16>(owned);\n    }\n}\n",
        encoding="utf-8",
    )

    main([str(input_file), "-o", str(output_file)])

    out = capsys.readouterr().out
    assert "warning: unused import 'Bool'" in out
    assert f" --> {input_file}:2:34" in out
    assert out.rstrip().endswith(f"[velac] Compiled {input_file} -> {output_file}")
    assert output_file.exists()


def test_cli_reports_errors_quoting_characters_the_console_cannot_encode(tmp_path, monkeypatch):
    # The diagnostic quotes the source line; a cp1252 console cannot encode U+0100, which is escaped
    # instead of crashing the compiler with a UnicodeEncodeError.
    source = tmp_path / "wide.vl"
    source.write_text("module app { I16 main() { I16 c = 'Ā'; ret c; } }\n", encoding="utf-8")
    console = io.BytesIO()
    monkeypatch.setattr(sys, "stdout", io.TextIOWrapper(console, encoding="cp1252"))

    with pytest.raises(SystemExit) as exit_info:
        main([str(source), "-o", str(tmp_path / "wide.de1")])

    sys.stdout.flush()
    assert exit_info.value.code == 1
    assert "char literal U+0100 is outside the U8 range" in console.getvalue().decode("cp1252")


def test_cli_keeps_legacy_input_and_short_output_invocation(tmp_path):
    input_file = tmp_path / "legacy.vl"
    output_file = tmp_path / "legacy.de1"
    input_file.write_text(
        "module app { I16 main() { ret 0; } }",
        encoding="utf-8",
    )

    main([str(input_file), "-o", str(output_file)])

    assert output_file.exists()
    assert "main:" in output_file.read_text(encoding="utf-8")


def test_compilation_metadata_preserves_plain_output_and_pruning():
    source = """
        module test {
            I16 counter = 7;
            I16 keep(I16 value) {
                ASM([[in]] R0 = value; [[out]] R0 = value;) {
                    keepBody:
                    ADD R0, R0, V0
                }
                ret value;
            }
            I16 unused() { ret 99; }
            I16 main() { ret keep(counter); }
        }
    """
    asm = compile_with_symbols(source)
    plain = compile_source(source)
    assert isinstance(asm, Compilation)
    assert type(plain) is str
    assert str(asm) == plain
    assert f"{asm.symbols.function('test::keep')}:" in asm
    assert f"{asm.symbols.function('test::unused')}:" not in asm
    assert f"{asm.symbols.data('test::counter')} = 0000011100000000" in asm
    assert "keep:" not in asm
    assert "counter =" not in asm


def test_compilation_symbol_metadata_is_isolated_between_calls():
    first = compile_with_symbols(
        "module test { I16 left = 7; I16 main() { Print(left); ret left; } }",
    )
    second = compile_with_symbols(
        "module test { I16 right = 9; I16 main() { ret right; } }",
    )
    assert first.symbols is not second.symbols
    assert first.symbols.resolve("test::left") is not None
    assert second.symbols.resolve("test::left") is None
    assert first.symbols.resolve("test::right") is None
    assert second.symbols.resolve("test::right") is not None
    assert first.symbols.runtime("__syscall") in first
    assert second.symbols.runtime("__syscall") not in second


def test_compilation_helper_restores_emitter_after_error():
    emitter = compiler.AsmEmitter
    with pytest.raises(SemanticError, match="program entry point 'main' is not defined"):
        compile_with_symbols("module test { I16 missingEntry() { ret 1; } }")
    assert compiler.AsmEmitter is emitter
    assert type(compile_source("module test { I16 main() { ret 0; } }")) is str


def test_compilation_local_metadata_only_reports_emitted_definitions():
    asm = compile_with_symbols(
        "module test { I16 a = -7; I16 b = 3; I16 main() { ret a % b; } }",
    )
    labels = asm.local_labels("smod_zero")
    assert labels and all(f"{label}:" in asm.splitlines() for label in labels)
    absent = asm.symbols.local("main", ("smod_unemitted", 100))
    assert f"{absent}:" not in asm
    assert not asm.local_labels("smod_unemitted")
