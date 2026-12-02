"""`*y = *x` copies the fields of same-class objects (3.4)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from src.main import compile_source
from tests.codegen_helpers import compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def _r0(source: str) -> int:
    assembly = compile_source(source, "object_copy.vl", project_root=ROOT)
    snapshot = run_program(assembly, max_cycles=400_000, timeout=60)
    return snapshot["registers"]["R0"]["dec"]


def _app(body: str) -> str:
    return f"module app {{\n{body}\n}}\n"


def _error(source: str) -> SemanticError:
    with pytest.raises(SemanticError) as caught:
        compile_source(source, "object_copy.vl", project_root=ROOT)
    return caught.value


def _error_line(error: SemanticError) -> int:
    assert error.location is not None
    return error.location.line


def _line_of(source: str, needle: str) -> int:
    return next(index for index, line in enumerate(source.splitlines(), start=1) if needle in line)


def test_copy_assigns_fields():
    assert _r0(_app("""
    class A { I16 a; }
    I16 main() {
        A x = Init<A>();
        A y = Init<A>();
        x.a = 5;
        *y = *x;
        ret y.a;
    }
    """)) == 5


def test_copy_handles_mixed_field_widths_field_by_field():
    assert _r0(_app("""
    class Mixed { U8 a; I16 b; U8 c; I16 d; }
    I16 main() {
        Mixed x = Init<Mixed>();
        Mixed y = Init<Mixed>();
        x.a = 200; x.b = -3; x.c = 7; x.d = 1234;
        y.a = 1; y.b = 1; y.c = 1; y.d = 1;
        *y = *x;
        x.a = 0; x.b = 0; x.c = 0; x.d = 0;
        I16 ok = 0;
        if (y.a == 200) { ok = ok + 1; }
        if (y.b == -3) { ok = ok + 10; }
        if (y.c == 7) { ok = ok + 100; }
        if (y.d == 1234) { ok = ok + 1000; }
        ret ok;
    }
    """)) == 1111


def test_copy_keeps_the_destination_vtable():
    assert _r0(_app("""
    class Base { I16 v; I16 Who() { ret 1; } }
    class Derived : Base { I16 Who() { ret 2; } }
    I16 main() {
        Base target = Cast<Base>(Init<Derived>());
        Base source = Init<Base>();
        source.v = 9;
        *target = *source;
        ret target.Who() * 10 + target.v;
    }
    """)) == 29


def test_copy_between_different_classes_is_rejected():
    source = _app("""
    class Base { I16 v; }
    class Derived : Base { I16 w; }
    I16 main() {
        Base b = Init<Base>();
        Derived d = Init<Derived>();
        *b = *d;
        ret 0;
    }
    """)
    error = _error(source)
    assert "cannot copy a Derived object into a Base object" in error.message
    assert _error_line(error) == _line_of(source, "*b = *d;")


@pytest.mark.parametrize("statement", [
    "Use(*x);",
    "Box copy = *x;",
    "I16 n = Weight(*x) + 1;",
    "Bool same = *x == *x;",
    "Print(*x);",
])
def test_object_value_outside_copy_is_rejected(statement):
    source = _app(f"""
    class Box {{ I16 v; }}
    U0 Use(Box b) {{ ret; }}
    I16 Weight(Box b) {{ ret 1; }}
    I16 main() {{
        Box x = Init<Box>();
        {statement}
        ret 0;
    }}
    """)
    error = _error(source)
    assert "objects are used by reference" in error.message
    assert _error_line(error) == _line_of(source, statement)


def test_returning_an_object_value_is_rejected():
    source = _app("""
    class Box { I16 v; }
    Box Copy(Box b) {
        ret *b;
    }
    I16 main() { ret 0; }
    """)
    error = _error(source)
    assert "objects are used by reference" in error.message
    assert _error_line(error) == _line_of(source, "ret *b;")


def test_copy_into_named_static_object_is_rejected():
    source = _app("""
    I16 main() {
        Bool h = Init<Bool>(val: 3);
        *true = *h;
        ret 0;
    }
    """)
    error = _error(source)
    assert "static object 'true' is immutable" in error.message
    assert _error_line(error) == _line_of(source, "*true = *h;")


def test_copy_into_static_object_through_alias_traps():
    assembly = compile_with_symbols(_app("""
    I16 main() {
        Bool h = Init<Bool>(val: 3);
        Bool t = true;
        *t = *h;
        ret 1;
    }
    """), "object_copy.vl", project_root=ROOT)
    snapshot = run_program(assembly, max_cycles=400_000, timeout=60)
    assert snapshot["registers"]["R0"]["dec"] == 65535
    true_address = snapshot["labels"][assembly.symbols.data(TRUE_KEY)]
    payload = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}[true_address + 2]
    assert payload == 1


TRUE_KEY = "stdlib::types::bool::true"
