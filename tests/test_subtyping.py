"""Subtyping: implicit upcast between Ptr and between Ref, `type` references, `Ptr<U0>` (§3.2)."""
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
    I16 main() { Ptr<Base> x = Init<Ptr<Derived>>(); I16 who = x.Who(); Free(x); ret who; }
    """) == 2


def test_passing_a_derived_reference_where_an_ancestor_is_expected():
    assert _r0(HIERARCHY + """
    I16 F(Ref<Base> p) { ret p.Who() * 10; }
    I16 main() { Derived d = Init<Derived>(); Base b = Init<Base>(); ret F(d.Reference()) + F(b.Reference()); }
    """) == 30


def test_type_reference_initialised_from_an_implementing_class():
    assert _r0(SHAPES + """
    I16 main() { Ptr<Shape> s = Init<Ptr<Sq>>(s: 3); I16 area = s.Area(); Free(s); ret area; }
    """) == 9


def test_upcast_in_assignment_return_and_comparison():
    assert _r0(HIERARCHY + """
    Ptr<Base> Make() { ret Init<Ptr<Derived>>(); }
    I16 main() {
        Ptr<Derived> d = Init<Ptr<Derived>>();
        Ptr<Base> b = Make();
        Ptr<Base> same = null;
        same = d;
        I16 r = 0;
        if (same == d) { r = r + 1; }
        if (b != d) { r = r + 10; }
        r = r + b.Who() * 100;
        Free(b); Free(d);
        ret r;
    }
    """) == 211


def test_ref_and_ptr_upcasts_reach_the_same_object():
    assert _r0(HIERARCHY + """
    I16 main() {
        Derived d = Init<Derived>();
        Ref<Base> b = d.Reference();
        Ptr<Base> p = d.Pointer();
        Ptr<Base> q = b;
        ret b.Who() + p.Who() + q.Who();
    }
    """) == 6


def test_ptr_u0_converts_to_any_pointer_but_never_to_an_object():
    error = _error("""
    class A { I16 a; }
    class B { I16 b; }
    I16 main() { A x = Init<A>(); Ptr<U0> raw = x.Pointer(); B y = raw; ret 0; }
    """)
    assert error.message == "cannot initialise B from Ptr<U0>"
    assert error.diagnostic.hint == "an object holds its fields; reach the pointed object's fields with '.', or keep the pointer"
    assert _r0("""
    class A { I16 a; }
    class B { I16 b; }
    I16 main() { A x = Init<A>(); x.a = 6; Ptr<U0> raw = x.Pointer(); Ptr<B> y = raw; ret y.b; }
    """) == 6


def test_ptr_u0_stays_implicit_for_primitive_pointers_and_from_objects():
    assert _r0("""
    class A { I16 a; }
    I16 main() {
        Ptr<I16> words = Malloc(4);
        words[0] = 5;
        Ptr<A> x = Init<Ptr<A>>();
        Ptr<U0> raw = x;
        Ptr<U0> back = words;
        I16 r = words[0];
        Free(back); Free(raw);
        ret r;
    }
    """) == 5


def test_double_pointers_are_not_covariant():
    error = _error(HIERARCHY + """
    Ptr<Derived> global = null;
    I16 main() { Ptr<Ptr<Derived>> dd = &global; Ptr<Ptr<Base>> bb = dd; ret 0; }
    """)
    assert "cannot initialise Ptr<Ptr<Base>> from Ptr<Ptr<Derived>>" in error.message


def test_downcast_requires_cast():
    error = _error(HIERARCHY + """
    I16 main() { Derived x = Init<Derived>(); Ref<Base> b = x.Reference(); Ref<Derived> d = b; ret 0; }
    """)
    assert "cannot initialise Ref<Derived> from Ref<Base>" in error.message
    assert _r0(HIERARCHY + """
    I16 main() {
        Derived x = Init<Derived>();
        Ref<Base> b = x.Reference();
        Ref<Derived> d = Cast<Ref<Derived>>(b);
        Ptr<Base> p = x.Pointer();
        Ptr<Derived> q = Cast<Ptr<Derived>>(p);
        ret d.Who() * 10 + q.Who();
    }
    """) == 22


def test_type_reference_accepts_null_comparison_and_free():
    assert _r0(SHAPES + """
    I16 main() {
        Ptr<Shape> s = null;
        I16 r = 0;
        if (s == null) { r = r + 1; }
        Free(s);
        s = Init<Ptr<Sq>>(s: 2);
        if (s != null) { r = r + 10; }
        Free(s);
        ret r;
    }
    """) == 11


def test_class_under_a_type_parent_has_storeable_methods():
    assert _r0(SHAPES + """
    I16 main() {
        Sq q = Init<Sq>(s: 4);
        Ref<Shape> s = q.Reference();
        ret q.GetSize() * 10 + s.GetSize();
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
    I16 UseA(Ref<A> a) { ret a.F(); }
    I16 main() { C c = Init<C>(); Ref<B> b = c.Reference(); ret UseA(b) * 10 + b.G() + b.F() * 100 + b.GetSize(); }
    """) == 336


def test_one_type_slot_for_direct_and_indirect_implementations():
    assert _r0("""
    type Named { skeleton I16 Id(); }
    class Direct : Named { I16 Id() { ret 1; } }
    class Middle : Named { I16 Own() { ret 50; } I16 Id() { ret 2; } }
    class Leaf : Middle { I16 More() { ret 60; } I16 Id() { ret 3; } }
    I16 Read(Ref<Named> n) { ret n.Id(); }
    I16 main() {
        Direct a = Init<Direct>();
        Leaf b = Init<Leaf>();
        Middle m = Init<Middle>();
        ret Read(a.Reference()) * 100 + Read(b.Reference()) * 10 + Read(m.Reference());
    }
    """) == 132


def test_free_through_an_ancestor_reference_runs_the_dynamic_chain():
    assert _r0("""
    I16 log = 0;
    class Base { OnFree { log = log * 10 + 1; } }
    class Derived : Base { OnFree { log = log * 10 + 2; } }
    I16 main() { Ptr<Base> b = Init<Ptr<Derived>>(); Free(b); ret log; }
    """) == 21


def test_free_through_a_type_reference_runs_the_class_hook():
    assert _r0("""
    I16 log = 0;
    type Shape { skeleton I16 Area(); }
    class Sq : Shape { I16 Area() { ret 1; } OnFree { log = 7; } }
    I16 main() { Ptr<Shape> s = Init<Ptr<Sq>>(); Free(s); ret log; }
    """) == 7


def test_polymorphism_example_uses_type_references():
    source = (ROOT / "examples" / "polymorphism.vl").read_text(encoding="utf-8")
    assert "F16 TotalArea(Ref<Drawable> a, Ref<Drawable> b)" in source
    assembly = compile_source(source, "polymorphism.vl", project_root=ROOT)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 0
