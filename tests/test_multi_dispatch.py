"""`{a, b, ...}.Method(...)` dispatches through the nearest common ancestor (3.5)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from src.main import compile_source
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def _r0(body: str) -> int:
    source = f"module app {{\nI16 log = 0;\n{body}\n}}\n"
    assembly = compile_source(source, "dispatch.vl", project_root=ROOT)
    return run_program(assembly, max_cycles=400_000, timeout=60)["registers"]["R0"]["dec"]


def _error(body: str) -> SemanticError:
    source = f"module app {{\nI16 log = 0;\n{body}\n}}\n"
    with pytest.raises(SemanticError) as caught:
        compile_source(source, "dispatch.vl", project_root=ROOT)
    return caught.value


def test_unrelated_classes_are_rejected_naming_the_targets():
    error = _error("""
    class A { U0 Hit() { log = 1; } }
    class B { U0 Hit() { log = 2; } }
    I16 main() { A x = Init<A>(); B y = Init<B>(); {x, y}.Hit(); ret log; }
    """)
    assert "multi-dispatch targets A and B" in error.message
    assert "no common ancestor" in error.message


def test_method_must_return_u0():
    error = _error("""
    class A { I16 Hit() { ret 1; } }
    I16 main() { A x = Init<A>(); A y = Init<A>(); {x, y}.Hit(); ret 0; }
    """)
    assert "multi-dispatch method 'A.Hit' must return U0, got I16" in error.message


def test_base_and_derived_run_their_own_override_on_the_cpu():
    assert _r0("""
    class Base { U0 Hit() { log = log * 10 + 1; } }
    class Derived : Base { U0 Hit() { log = log * 10 + 2; } }
    I16 main() {
        Base b = Init<Base>();
        Derived d = Init<Derived>();
        {b, d}.Hit();
        {d, b}.Hit();
        ret log;
    }
    """) == 1221


def test_siblings_dispatch_through_their_common_type():
    assert _r0("""
    type Drawable { skeleton U0 Draw(I16 scale); }
    class Circle : Drawable { U0 Draw(I16 scale) { log = log + 1 * scale; } }
    class Square : Drawable { U0 Draw(I16 scale) { log = log + 10 * scale; } }
    I16 main() {
        Circle c = Init<Circle>();
        Square s = Init<Square>();
        {c, s}.Draw(3);
        ret log;
    }
    """) == 33


def test_siblings_with_a_common_class_ancestor_lacking_the_method_are_rejected():
    error = _error("""
    class Base {}
    class Left : Base { U0 Hit() {} }
    class Right : Base { U0 Hit() {} }
    I16 main() { Left l = Init<Left>(); Right r = Init<Right>(); {l, r}.Hit(); ret 0; }
    """)
    assert "multi-dispatch targets Left and Right" in error.message


def test_arguments_with_side_effects_are_evaluated_once():
    assert _r0("""
    I16 calls = 0;
    I16 Next() { calls++; ret calls * 7; }
    class Base { U0 Add(I16 v) { log = log + v; } }
    class Derived : Base { U0 Add(I16 v) { log = log + v * 100; } }
    I16 main() {
        Base b = Init<Base>();
        Derived d = Init<Derived>();
        {b, d}.Add(Next());
        ret log * 10 + calls;
    }
    """) == 7071


def test_arguments_are_checked_once_against_the_common_ancestor():
    error = _error("""
    class Base { U0 Add(I16 v) {} }
    class Derived : Base { U0 Add(I16 v) {} }
    I16 main() { Base b = Init<Base>(); Derived d = Init<Derived>(); {d, b}.Add(); ret 0; }
    """)
    assert "Base.Add" in error.message


def test_common_type_reached_through_a_type_chain_and_a_class_parent():
    assert _r0("""
    type A { skeleton U0 F(); }
    type B : A { skeleton U0 G(); }
    class X : B { U0 F() { log = log * 10 + 1; } U0 G() {} }
    class Mid : A { U0 F() { log = log * 10 + 2; } }
    class Y : Mid { U0 F() { log = log * 10 + 3; } }
    I16 main() {
        X x = Init<X>();
        Y y = Init<Y>();
        Mid m = Init<Mid>();
        {x, y, m}.F();
        ret log;
    }
    """) == 132
