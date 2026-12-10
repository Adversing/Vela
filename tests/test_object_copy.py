"""Assigning an object copies all its bytes between objects of the same class (§3.2)."""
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
        y = x;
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
        y = x;
        x.a = 0; x.b = 0; x.c = 0; x.d = 0;
        I16 ok = 0;
        if (y.a == 200) { ok = ok + 1; }
        if (y.b == -3) { ok = ok + 10; }
        if (y.c == 7) { ok = ok + 100; }
        if (y.d == 1234) { ok = ok + 1000; }
        ret ok;
    }
    """)) == 1111


def test_copy_into_raw_memory_writes_the_vtable():
    assert _r0(_app("""
    class Base { I16 v; I16 Who() { ret 1; } }
    class Derived : Base { I16 Who() { ret 2; } }
    I16 main() {
        Ptr<Derived> slots = Malloc(SizeOf<Derived>());
        Derived source = Init<Derived>();
        source.v = 9;
        slots[0] = source;
        Ptr<Base> seen = slots;
        I16 result = seen.Who() * 10 + seen.v;
        Free<U0>(slots);
        ret result;
    }
    """)) == 29


def test_copy_between_different_classes_is_rejected():
    source = _app("""
    class Base { I16 v; }
    class Derived : Base { I16 w; }
    I16 main() {
        Base b = Init<Base>();
        Derived d = Init<Derived>();
        b = d;
        ret 0;
    }
    """)
    error = _error(source)
    assert error.message == (
        "cannot assign Derived to Base: objects are copied only between the same class; "
        "use d.Reference() or d.Pointer()")
    assert _error_line(error) == _line_of(source, "b = d;")


@pytest.mark.parametrize("statement, expected", [
    ("Use(x);", 5),
    ("Box copy = x; copy.v = 7;", 5),
    ("I16 n = Weight(x) + 1; x.v = x.v + n;", 7),
])
def test_object_values_are_copied_where_they_are_used(statement, expected):
    assert _r0(_app(f"""
    class Box {{ I16 v; }}
    U0 Use(Box b) {{ b.v = 9; }}
    I16 Weight(Box b) {{ b.v = 0; ret 1; }}
    I16 main() {{
        Box x = Init<Box>();
        x.v = 5;
        {statement}
        ret x.v;
    }}
    """)) == expected


@pytest.mark.parametrize("statement, message", [
    ("B8 same = x == x;",
     "cannot compare Box objects with ==; use Equals, or a.Pointer() == b.Pointer() for identity"),
    ("Print(x);",
     "Print cannot print a Box object; pass a String, for example from a method that returns one"),
    ("Box y = *x;", "dereference requires a pointer, got Box"),
])
def test_object_values_where_no_copy_applies_are_rejected(statement, message):
    source = _app(f"""
    class Box {{ I16 v; }}
    I16 main() {{
        Box x = Init<Box>();
        {statement}
        ret 0;
    }}
    """)
    error = _error(source)
    assert error.message == message
    assert _error_line(error) == _line_of(source, statement)


def test_returning_an_object_value_returns_a_copy():
    assert _r0(_app("""
    class Box { I16 v; }
    Box Copy(Box b) {
        ret b;
    }
    I16 main() {
        Box x = Init<Box>();
        x.v = 4;
        Box y = Copy(x);
        y.v = y.v + 1;
        ret x.v * 10 + y.v;
    }
    """)) == 45


def test_assigning_to_a_literal_is_rejected():
    source = _app("""
    import stdlib::types::bool::{Bool};
    I16 main() {
        Bool h = true;
        true = h;
        ret 0;
    }
    """)
    error = _error(source)
    assert error.message == "assignment '=' requires an assignable target"
    assert _error_line(error) == _line_of(source, "true = h;")


def test_object_globals_are_writable_through_a_pointer():
    assembly = compile_with_symbols(_app("""
    import stdlib::types::bool::{Bool};
    Bool shared = false;
    I16 main() {
        Bool h = true;
        Ptr<Bool> view = shared.Pointer();
        view[0] = h;
        ret shared.ToInt();
    }
    """), "object_copy.vl", project_root=ROOT)
    snapshot = run_program(assembly, max_cycles=400_000, timeout=60)
    assert snapshot["registers"]["R0"]["dec"] == 1
    shared_address = snapshot["labels"][assembly.symbols.data(SHARED_KEY)]
    payload = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}[shared_address + 2]
    assert payload == 1


SHARED_KEY = "app::shared"
