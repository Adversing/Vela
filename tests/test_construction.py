"""Object construction: zeroed fields, one construction path, OnAlloc chain (3.1)."""
from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import pytest

from src import main as compiler
from src.codegen.asm_emitter import AsmEmitter
from src.errors import SemanticError
from src.ir.instructions import IROp
from src.main import compile_source
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def _r0(source: str) -> int:
    assembly = compile_source(source, "construction.vl", project_root=ROOT)
    snapshot = run_program(assembly, max_cycles=400_000, timeout=60)
    return snapshot["registers"]["R0"]["dec"]


def _app(body: str) -> str:
    return f"module app {{\n{body}\n}}\n"


def _error(source: str) -> SemanticError:
    with pytest.raises(SemanticError) as caught:
        compile_source(source, "construction.vl", project_root=ROOT)
    return caught.value


def _error_line(error: SemanticError) -> int:
    assert error.location is not None
    return error.location.line


def _line_of(source: str, needle: str) -> int:
    return next(index for index, line in enumerate(source.splitlines(), start=1) if needle in line)


def test_init_zeroes_every_field_before_onalloc():
    assert _r0(_app("""
    class Box { I16 a; I16 b; }
    I16 main() {
        Ptr<U0> junk = Malloc(8);
        Ptr<I16> words = Cast<Ptr<I16>>(junk);
        words[0] = 77; words[1] = 88; words[2] = 99; words[3] = 11;
        Free(junk);
        Box x = Init<Box>();
        ret x.a * 100 + x.b;
    }
    """)) == 0


def test_parent_onalloc_runs_for_child_without_onalloc():
    assert _r0(_app("""
    class Base { I16 a; OnAlloc() { a = 4; } }
    class Derived : Base { I16 b; }
    I16 main() {
        Derived d = Init<Derived>();
        ret d.a;
    }
    """)) == 4


def test_parent_onalloc_runs_before_child_onalloc():
    assert _r0(_app("""
    class Base { I16 a; OnAlloc() { a = 4; } }
    class Derived : Base { I16 b; OnAlloc() { b = 1; } }
    I16 main() {
        Derived d = Init<Derived>();
        ret d.a * 10 + d.b;
    }
    """)) == 41


def test_init_checks_inherited_effective_onalloc():
    assert _r0(_app("""
    class Base { I16 a; OnAlloc(I16 v) { a = v; } }
    class Derived : Base { I16 b; }
    I16 main() {
        Derived d = Init<Derived>(v: 6);
        ret d.a * 10 + d.b;
    }
    """)) == 60


def test_three_level_chain_runs_root_first():
    assert _r0(_app("""
    I16 log = 0;
    class A { OnAlloc() { log = log * 10 + 1; } }
    class B : A { OnAlloc() { log = log * 10 + 2; } }
    class C : B { OnAlloc() { log = log * 10 + 3; } }
    I16 main() {
        C c = Init<C>();
        ret log;
    }
    """)) == 123


def test_initializer_passes_arguments_to_parent():
    assert _r0(_app("""
    class Base {
        I16 a;
        OnAlloc(I16 v) { a = v; }
    }
    class Derived : Base {
        I16 b;
        OnAlloc(I16 v, I16 w) : Base(v: v * 2) {
            b = w;
        }
    }
    I16 main() {
        Derived d = Init<Derived>(v: 3, w: 1);
        ret d.a * 10 + d.b;
    }
    """)) == 61


def test_initializer_arguments_are_evaluated_before_parent_onalloc():
    assert _r0(_app("""
    I16 log = 0;
    I16 Mark(I16 value) { log = log * 10 + 1; ret value; }
    class Base { I16 a; OnAlloc(I16 v) { log = log * 10 + 2; a = v; } }
    class Derived : Base {
        OnAlloc(I16 w) : Base(v: Mark(w)) { log = log * 10 + 3; }
    }
    I16 main() {
        Derived d = Init<Derived>(w: 5);
        ret log * 10 + d.a;
    }
    """)) == 1235


def test_optional_empty_initializer_for_parameterless_parent():
    assert _r0(_app("""
    class Base { I16 a; OnAlloc() { a = 2; } }
    class Derived : Base { I16 b; OnAlloc() : Base() { b = 3; } }
    I16 main() {
        Derived d = Init<Derived>();
        ret d.a * 10 + d.b;
    }
    """)) == 23


def test_missing_initializer_names_expected_parent_parameters():
    source = _app("""
    class Base { I16 a; OnAlloc(I16 v, U8 k) { a = v; } }
    class Derived : Base {
        OnAlloc() { }
    }
    I16 main() { ret 0; }
    """)
    error = _error(source)
    assert "requires an initializer" in error.message
    assert "Base(v: I16, k: U8)" in error.message
    assert _error_line(error) == _line_of(source, "OnAlloc() { }")


def test_initializer_must_name_direct_class_parent():
    source = _app("""
    class Base { I16 a; OnAlloc(I16 v) { a = v; } }
    class Other { }
    class Derived : Base {
        OnAlloc(I16 v) : Other(v: v) { }
    }
    I16 main() { ret 0; }
    """)
    error = _error(source)
    assert "initializer names 'Other'" in error.message
    assert "direct parent class 'Base'" in error.message
    assert _error_line(error) == _line_of(source, ": Other(v: v)")


@pytest.mark.parametrize("declaration", [
    "class Lone { OnAlloc() : Storeable() { } }",
    "type Shape { skeleton I16 Size(); }\n    class Sq : Shape { OnAlloc() : Shape() { } I16 Size() { ret 1; } }",
])
def test_initializer_requires_explicit_class_parent(declaration):
    source = _app(f"""
    {declaration}
    I16 main() {{ ret 0; }}
    """)
    error = _error(source)
    assert "initializer requires an explicit parent class" in error.message
    assert _error_line(error) == _line_of(source, ": ")


@pytest.mark.parametrize("initializer, message", [
    ("Base()", "Base expects 1 argument, got 0"),
    ("Base(w: 1)", "argument 1 of Base is named 'w', expected 'v'"),
    ("Base(v: 1.5)", "argument 'v' of Base expects I16, got F16"),
])
def test_initializer_arguments_are_checked_like_init(initializer, message):
    source = _app(f"""
    class Base {{ I16 a; OnAlloc(I16 v) {{ a = v; }} }}
    class Derived : Base {{
        OnAlloc() : {initializer} {{ }}
    }}
    I16 main() {{ ret 0; }}
    """)
    error = _error(source)
    assert message in error.message
    assert _error_line(error) == _line_of(source, initializer)


def test_unwritten_field_of_local_object_is_zero_and_scalarized():
    source = _app("""
    class Pair { I16 x; I16 y; OnAlloc(I16 a) { x = a; } }
    I16 main() {
        Pair p = Init<Pair>(a: 7);
        ret p.x * 10 + p.y;
    }
    """)
    captured: dict = {}

    class CapturingEmitter(AsmEmitter):
        def emit(self, func_ir):
            captured.update(func_ir)
            return super().emit(func_ir)

    with patch.object(compiler, "AsmEmitter", CapturingEmitter):
        assembly = compile_source(source, "construction.vl", project_root=ROOT)
    assert not any(instr.op == IROp.CALL and instr.label == "__malloc" for instr in captured["main"])
    assert run_program(assembly, max_cycles=100_000, timeout=30)["registers"]["R0"]["dec"] == 70


def test_autobox_uses_inherited_onalloc():
    assert _r0(_app("""
    class Base { I16 v; OnAlloc(I16 x) { v = x; } }
    class Wrapper : Base { I16 extra; }
    I16 main() {
        Wrapper w = 5;
        ret w.v * 10 + w.extra;
    }
    """)) == 50


def test_static_object_field_not_written_by_onalloc_is_zero():
    source = _app("""
    class Point { I16 x; I16 y; OnAlloc(I16 a) { x = a; } }
    [[static]] Point origin = Init<Point>(a: 3);
    I16 main() {
        ret origin.x * 10 + origin.y;
    }
    """)
    captured: dict = {}

    class CapturingEmitter(AsmEmitter):
        def emit(self, func_ir):
            captured.update(func_ir)
            return super().emit(func_ir)

    with patch.object(compiler, "AsmEmitter", CapturingEmitter):
        assembly = compile_source(source, "construction.vl", project_root=ROOT)
    static_init = next(body for name, body in captured.items() if name.startswith("__static_init_"))
    zero_stores = [instr for instr in static_init if instr.op in (IROp.STORE_16, IROp.STORE_8)]
    assert len(zero_stores) >= 3  # vtable word plus both fields
    assert run_program(assembly, max_cycles=100_000, timeout=30)["registers"]["R0"]["dec"] == 30


def test_implicit_primitive_conversion_requires_single_parameter():
    source = _app("""
    class P { I16 a; I16 b; OnAlloc(I16 x, I16 y) { a = x; b = y; } }
    I16 main() {
        P p = 5;
        ret p.a;
    }
    """)
    error = _error(source)
    assert "cannot initialise P from I16" in error.message
    assert _error_line(error) == _line_of(source, "P p = 5;")


def test_int_autoboxing_still_accepted():
    assert _r0(_app("""
    import stdlib::types::{int};
    I16 main() {
        Int n = 5;
        I16 value = n.GetValue();
        Free(n);
        ret value;
    }
    """)) == 5
