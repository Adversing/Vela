"""Subtyping: implicit upcast, `type` references, `Ptr<U0>` needs Cast (3.3)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from src.main import compile_source
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]

HIERARCHY = """
    class Base {
        I16 tag;
        I16 Who() { ret 1; }
    }
    class Derived : Base {
        I16 extra;
        I16 Who() { ret 2; }
    }
"""

SHAPES = """
    type Shape {
        skeleton I16 Area();
    }
    class Sq : Shape {
        I16 side;
        OnAlloc(I16 s) { side = s; }
        I16 Area() { ret side * side; }
    }
"""


def _r0(body: str) -> int:
    source = f"module app {{\n{body}\n}}\n"
    assembly = compile_source(source, "subtyping.vl", project_root=ROOT)
    return run_program(assembly, max_cycles=400_000, timeout=60)["registers"]["R0"]["dec"]


def _error(body: str) -> SemanticError:
    source = f"module app {{\n{body}\n}}\n"
    with pytest.raises(SemanticError) as caught:
        compile_source(source, "subtyping.vl", project_root=ROOT)
    return caught.value


def test_initialising_an_ancestor_reference_dispatches_to_the_dynamic_class():
    assert _r0(HIERARCHY + """
    I16 main() { Base x = Init<Derived>(); I16 who = x.Who(); Free(x); ret who; }
    """) == 2


def test_passing_a_derived_reference_where_an_ancestor_is_expected():
    assert _r0(HIERARCHY + """
    I16 F(Base p) { ret p.Who() * 10; }
    I16 main() { Derived d = Init<Derived>(); I16 r = F(d) + F(Init<Base>()); Free(d); ret r; }
    """) == 30


def test_type_reference_initialised_from_an_implementing_class():
    assert _r0(SHAPES + """
    I16 main() { Shape s = Init<Sq>(s: 3); I16 area = s.Area(); Free(s); ret area; }
    """) == 9


def test_upcast_in_assignment_return_and_comparison():
    assert _r0(HIERARCHY + """
    Base Make() { ret Init<Derived>(); }
    I16 main() {
        Derived d = Init<Derived>();
        Base b = Make();
        Base same = null;
        same = d;
        I16 r = 0;
        if (same == d) { r = r + 1; }
        if (b != d) { r = r + 10; }
        r = r + b.Who() * 100;
        Free(b); Free(d);
        ret r;
    }
    """) == 211


def test_explicit_pointer_spelling_is_the_same_reference_level():
    assert _r0(HIERARCHY + """
    I16 main() { Ptr<Derived> d = Init<Derived>(); Base b = d; Ptr<Base> p = d; ret b.Who() + p.Who(); }
    """) == 4


def test_unrelated_classes_through_ptr_u0_need_cast():
    error = _error("""
    class A { I16 a; }
    class B { I16 b; }
    I16 main() { A x = Init<A>(); Ptr<U0> raw = x; B y = raw; ret 0; }
    """)
    assert "cannot initialise B from Ptr<U0>" in error.message
    assert "Cast" in (error.diagnostic.hint or "")
    assert _r0("""
    class A { I16 a; }
    class B { I16 b; }
    I16 main() { A x = Init<A>(); x.a = 6; Ptr<U0> raw = x; B y = Cast<B>(raw); ret y.b; }
    """) == 6


def test_ptr_u0_stays_implicit_for_primitive_pointers_and_from_objects():
    assert _r0("""
    class A { I16 a; }
    I16 main() {
        Ptr<I16> words = Malloc(4);
        words[0] = 5;
        A x = Init<A>();
        Ptr<U0> raw = x;
        Ptr<U0> back = words;
        I16 r = words[0];
        Free(back); Free(x);
        ret r;
    }
    """) == 5


def test_double_pointers_are_not_covariant():
    error = _error(HIERARCHY + """
    Derived global = null;
    I16 main() { Ptr<Ptr<Derived>> dd = &global; Ptr<Ptr<Base>> bb = dd; ret 0; }
    """)
    assert "cannot initialise Ptr<Ptr<Base>> from Ptr<Ptr<Derived>>" in error.message


def test_downcast_requires_cast():
    error = _error(HIERARCHY + """
    I16 main() { Base b = Init<Derived>(); Derived d = b; ret 0; }
    """)
    assert "cannot initialise Derived from Base" in error.message
    assert _r0(HIERARCHY + """
    I16 main() { Base b = Init<Derived>(); Derived d = Cast<Derived>(b); ret d.Who(); }
    """) == 2


def test_type_reference_accepts_null_comparison_and_free():
    assert _r0(SHAPES + """
    I16 main() {
        Shape s = null;
        I16 r = 0;
        if (s == null) { r = r + 1; }
        Free(s);
        s = Init<Sq>(s: 2);
        if (s != null) { r = r + 10; }
        Free(s);
        ret r;
    }
    """) == 11


def test_class_under_a_type_parent_has_storeable_methods():
    assert _r0(SHAPES + """
    I16 main() {
        Sq q = Init<Sq>(s: 4);
        Shape s = q;
        I16 r = q.GetSize() * 10 + s.GetSize();
        Free(q);
        ret r;
    }
    """) == 44


def test_type_parent_skeletons_must_be_implemented():
    error = _error("""
    type A { skeleton I16 F(); }
    type B : A { skeleton I16 G(); }
    class C : B { I16 G() { ret 1; } }
    I16 main() { ret 0; }
    """)
    assert "class 'C' must implement skeleton method 'F'" in error.message


def test_type_cycles_are_rejected():
    error = _error("""
    type A : B { skeleton I16 F(); }
    type B : A { skeleton I16 G(); }
    I16 main() { ret 0; }
    """)
    assert "cycle" in error.message and "'A'" in error.message


def test_type_chain_upcast_and_inherited_skeleton_calls():
    assert _r0("""
    type A { skeleton I16 F(); }
    type B : A { skeleton I16 G(); }
    class C : B { I16 F() { ret 3; } I16 G() { ret 4; } }
    I16 UseA(A a) { ret a.F(); }
    I16 main() { B b = Init<C>(); I16 r = UseA(b) * 10 + b.G() + b.F() * 100 + b.GetSize(); Free(b); ret r; }
    """) == 336


def test_one_type_slot_for_direct_and_indirect_implementations():
    assert _r0("""
    type Named { skeleton I16 Id(); }
    class Direct : Named { I16 Id() { ret 1; } }
    class Middle : Named { I16 Own() { ret 50; } I16 Id() { ret 2; } }
    class Leaf : Middle { I16 More() { ret 60; } I16 Id() { ret 3; } }
    I16 Read(Named n) { ret n.Id(); }
    I16 main() {
        Named a = Init<Direct>();
        Named b = Init<Leaf>();
        Middle m = Init<Middle>();
        I16 r = Read(a) * 100 + Read(b) * 10 + Read(m);
        Free(a); Free(b); Free(m);
        ret r;
    }
    """) == 132


def test_free_through_an_ancestor_reference_runs_the_dynamic_chain():
    assert _r0("""
    I16 log = 0;
    class Base { OnFree { log = log * 10 + 1; } }
    class Derived : Base { OnFree { log = log * 10 + 2; } }
    I16 main() { Base b = Init<Derived>(); Free(b); ret log; }
    """) == 21


def test_free_through_a_type_reference_runs_the_class_hook():
    assert _r0("""
    I16 log = 0;
    type Shape { skeleton I16 Area(); }
    class Sq : Shape { I16 Area() { ret 1; } OnFree { log = 7; } }
    I16 main() { Shape s = Init<Sq>(); Free(s); ret log; }
    """) == 7


def test_polymorphism_example_uses_type_references():
    source = (ROOT / "examples" / "polymorphism.vl").read_text(encoding="utf-8")
    assert "F16 TotalArea(Drawable a, Drawable b)" in source
    assembly = compile_source(source, "polymorphism.vl", project_root=ROOT)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 0
