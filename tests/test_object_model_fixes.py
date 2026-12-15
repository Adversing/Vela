"""The P0 fixes of the by-value object model, executed on the CPU.

Temporaries of a short-circuit operand, calls and destruction through `p[i]`,
and the address of a temporary.
"""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from tests.codegen_helpers import Compilation, compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def compile_program(source: str) -> Compilation:
    return compile_with_symbols(source, str(ROOT / "object_model_fixes.vl"), project_root=ROOT)


def result(source: str, **limits) -> int:
    return run_program(compile_program(source), **limits)["registers"]["R0"]["dec"]


TEMPORARY = """
    I16 freed = 0;
    class T {
        I16 v;
        OnAlloc(I16 x) { v = x; }
        OnFree { freed = freed + 1; }
        B8 Ok() { ret true; }
    }
    T Make() { ret Init<T>(1); }
"""

SKIPPED_AND_TAKEN_BRANCHES = """
module app {
""" + TEMPORARY + """
    B8 Both(B8 flag) { ret flag && Make().Ok(); }
    I16 main() {
        B8 no = false;
        B8 yes = true;
        if (no && Make().Ok()) { ret 900; }
        if (yes || Make().Ok()) { }
        B8 b = no && Make().Ok();
        B8 c = Both(false);
        while (no && Make().Ok()) { }
        I16 skipped = freed;
        if (yes && Make().Ok()) { }
        B8 d = Both(true);
        ret skipped * 100 + freed;
    }
}
"""

NESTING_LOOPS_AND_ARGUMENTS = """
module app {
""" + TEMPORARY + """
    B8 Id(B8 x) { ret x; }
    I16 main() {
        B8 no = false;
        B8 yes = true;
        if (no && (no || Make().Ok())) { }
        I16 nested = freed;
        if (yes && (no || Make().Ok())) { }
        nested = nested * 10 + freed;
        I16 before = freed;
        I16 i = 0;
        while (i < 5 && Make().Ok()) { i++; }
        I16 loop = freed - before;
        before = freed;
        B8 r1 = Id(no && Make().Ok());
        B8 r2 = Id(yes && Make().Ok());
        I16 values = 0;
        if (r2) { values = 1; }
        if (r1) { values = values + 10; }
        ret nested * 1000 + loop * 100 + (freed - before) * 10 + values;
    }
}
"""

HEAP_STAYS_INTACT = """
module app {
    import stdlib::types::array::{Array};
    I16 main() {
        I16 i = 0;
        B8 flag = false;
        while (i < 50) {
            if (flag && Init<Array<I16>>(4).IsEmpty()) { }
            flag = !flag;
            i++;
        }
        Array<I16> a = Init<Array<I16>>(4);
        a.Push(7);
        ret a.Get(0);
    }
}
"""


@pytest.mark.parametrize(("source", "expected"), [
    pytest.param(SKIPPED_AND_TAKEN_BRANCHES, 2, id="skipped-and-taken-branches"),
    pytest.param(NESTING_LOOPS_AND_ARGUMENTS, 1511, id="nesting-loops-and-arguments"),
    pytest.param(HEAP_STAYS_INTACT, 7, id="heap-stays-intact"),
])
def test_short_circuit_operand_destroys_its_temporaries_only_when_evaluated(source, expected):
    assert result(source, max_cycles=3_000_000, timeout=120) == expected


SINGLE_AND_MULTI_CALL = """
module app {
    I16 total = 0;
    class Animal {
        I16 Speak() { ret 1; }
        U0 Count() { total = total + 1; }
    }
    class Dog : Animal {
        I16 Speak() { ret 2; }
        U0 Count() { total = total + 10; }
    }
    I16 main() {
        Ptr<Animal> p = Init<Ptr<Dog>>();
        Animal a = Init<Animal>();
        {p[0], a}.Count();
        ret p[0].Speak() * 1000 + p.Speak() * 100 + total;
    }
}
"""

ASSIGNMENT_DESTROYS_THE_DYNAMIC_CLASS = """
module app {
    I16 log = 0;
    class Animal {
        I16 a;
        OnFree { log = log * 10 + 1; }
        I16 Speak() { ret 1; }
    }
    class Dog : Animal {
        I16 b;
        OnFree { log = log * 10 + 2; }
        I16 Speak() { ret 2; }
    }
    I16 main() {
        Ptr<Animal> p = Init<Ptr<Dog>>();
        p[0] = Init<Animal>();
        I16 after = p.Speak();
        Free(p);
        ret log * 10 + after;
    }
}
"""

EXACT_PLACES_AND_SLICING = """
module app {
    class Animal { I16 a; I16 Speak() { ret 1; } }
    class Dog : Animal {
        I16 b;
        OnAlloc() { b = 40; }
        I16 Speak() { ret 2 + b; }
    }
    class Pen { Animal pet; }
    I16 main() {
        Ptr<Animal> p = Init<Ptr<Dog>>();
        Animal a = p[0];
        Ptr<Animal> q = a.Pointer();
        Ptr<Pen> pens = Init<Ptr<Pen>>();
        ret q.Speak() * 1000 + pens[0].pet.Speak() * 100 + p.Speak();
    }
}
"""

GENERIC_ELEMENTS = """
module app {
    import stdlib::types::array::{Array};
    class Animal { I16 a; I16 Speak() { ret 1; } }
    class Dog : Animal { I16 Speak() { ret 2; } }
    I16 main() {
        Array<Animal> xs = Init<Array<Animal>>(2);
        xs.Push(Init<Animal>());
        ret xs.At(0).Speak() * 10 + xs.Get(0).Speak();
    }
}
"""

# A copyable class destroys nothing through `p[i]`, even when a subclass has
# OnFree: `Push` fills reused `Malloc` memory, where no object lives yet.
COPYABLE_ELEMENTS_IN_MALLOC_MEMORY = """
module app {
    import stdlib::types::array::{Array};
    I16 log = 0;
    class Animal { I16 a; I16 Speak() { ret 1; } }
    class Dog : Animal { OnFree { log = log + 1; } I16 Speak() { ret 2; } }
    I16 main() {
        Ptr<I16> junk = Cast<Ptr<I16>>(Malloc(8));
        junk[0] = 12345;
        junk[1] = 4321;
        Free<U0>(Cast<Ptr<U0>>(junk));
        Array<Animal> xs = Init<Array<Animal>>(2);
        xs.Push(Init<Animal>());
        ret xs.Get(0).Speak() * 10 + log;
    }
}
"""


@pytest.mark.parametrize(("source", "expected"), [
    pytest.param(SINGLE_AND_MULTI_CALL, 2211, id="single-and-multi-call"),
    pytest.param(ASSIGNMENT_DESTROYS_THE_DYNAMIC_CLASS, 2111, id="assignment-destroys-the-dynamic-class"),
    pytest.param(EXACT_PLACES_AND_SLICING, 1142, id="exact-places-and-slicing"),
    pytest.param(GENERIC_ELEMENTS, 11, id="generic-elements"),
    pytest.param(COPYABLE_ELEMENTS_IN_MALLOC_MEMORY, 10, id="copyable-elements-in-malloc-memory"),
])
def test_an_element_reached_through_a_pointer_dispatches_on_its_dynamic_class(source, expected):
    assert result(source) == expected


ALLOWED_TEMPORARY_ADDRESSES = """
module app {
    class Cell { I16 v; OnAlloc(I16 x) { v = x; } }
    Cell Make() { ret Init<Cell>(7); }
    Ptr<Cell> heap = null;
    Ptr<Cell> Heap() { ret heap; }
    I16 Get(Ptr<Cell> c) { ret c.v; }
    I16 main() {
        heap = Init<Ptr<Cell>>(3);
        Ptr<Cell> h = Heap().Pointer();
        ret Get(Init<Cell>(5).Pointer()) * 100 + Make().Pointer().v * 10 + h.v;
    }
}
"""


def test_the_address_of_a_temporary_is_usable_within_its_statement():
    assert result(ALLOWED_TEMPORARY_ADDRESSES) == 573


USE_AFTER_FREE = """
module app {
    import stdlib::types::array::{Array};
    I16 main() {
        Ref<Array<I16>> r = Init<Array<I16>>(4).Reference();
        Array<I16> other = Init<Array<I16>>(4);
        other.Push(9);
        r.Push(1);
        ret other.Get(0);
    }
}
"""


def test_storing_the_address_of_a_temporary_is_rejected():
    with pytest.raises(SemanticError) as caught:
        compile_program(USE_AFTER_FREE)
    assert caught.value.message == (
        "stores the address of a temporary Array<I16>, which is destroyed at the end of the statement")
    assert caught.value.location is not None and caught.value.location.line == 5
