"""The acceptance programs of the base type model (PROMPT §3.1-§3.7), executed on the CPU."""
from __future__ import annotations

from pathlib import Path

import pytest

from tests.codegen_helpers import Compilation, compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def compile_program(source: str) -> Compilation:
    return compile_with_symbols(source, str(ROOT / "acceptance.vl"), project_root=ROOT)


def last_print(assembly: Compilation, snapshot) -> tuple[int, int]:
    """The (syscall id, payload) word pair the last `Print` left in the runtime mailbox."""
    memory = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}

    def word(name: str) -> int:
        resolved = assembly.symbols.resolve(name)
        assert resolved is not None, f"{name} is not emitted"
        address = snapshot["labels"][resolved[1]]
        return memory[address] | memory[address + 1] << 8

    return word("__syscall_id"), word("__syscall_param")


PRELUDE_WITHOUT_IMPORTS = """
module app {
    I16 main() {
        Ptr<I16> p = Malloc(4);
        p[0] = 7;
        Print(p[0]);
        I16 r = p[0];
        Free(p);
        ret r;
    }
}
"""

INLINE_OBJECT_ARRAY = """
module app {
    class P { I16 x; OnAlloc(I16 v) { x = v; } }
    I16 main() {
        Ptr<P> slots = Malloc(3 * SizeOf<P>());
        I16 i = 0;
        while (i < 3) { slots[i] = Init<P>(i + 1); i++; }
        I16 sum = slots[0].x + slots[1].x * 10 + slots[2].x * 100 + SizeOf<P>() * 1000;
        Free<U0>(slots);
        ret sum;
    }
}
"""

REF_PTR_SELF_POLYMORPHISM = """
module app {
    class Base { I16 Who() { ret 1; } }
    class Derived : Base { I16 Who() { ret 2; } }
    I16 Twice(Ref<Base> b) { ret b.Who() * 2; }
    I16 Read(Ptr<Base> p) { ret p.Who(); }
    I16 main() {
        Derived d = Init<Derived>();
        Ref<Derived> r = d.Reference();
        Ptr<Base> p = d.Pointer();
        I16 result = Twice(r) * 10 + Read(p);
        if (p == r.Pointer()) { result = result + 100; }
        ret result;
    }
}
"""

COPY_MOVE_DESTROY_HEAP = """
module app {
    I16 log = 0;
    class Res {
        I16 id;
        OnAlloc(I16 v) { id = v; }
        OnFree { log = log * 10 + id; }
    }
    class Pt { I16 x; I16 y; OnAlloc(I16 a, I16 b) { x = a; y = b; } }
    Res Make(I16 v) {
        Res r = Init<Res>(v);
        ret r;
    }
    I16 Sum(Pt p) {
        p.x = 100;
        ret p.x + p.y;
    }
    U0 Scope() {
        Res a = Init<Res>(1);
        Res b = Make(2);
        if (true) {
            Res c = Init<Res>(3);
        }
    }
    I16 main() {
        Pt q = Init<Pt>(1, 2);
        Pt copy = q;
        copy.x = 7;
        I16 s = Sum(q);
        Scope();
        Ptr<Res> h = Init<Ptr<Res>>(4);
        Free(h);
        if (q.x != 1 || copy.x != 7 || s != 102) { ret 0; }
        ret log;
    }
}
"""

STATIC_MEMBERS_SINGLETON = """
module app {
    class Counter {
        I16 value;
        [[static]] I16 created = 0;
        [[static]] Counter instance = Init<Counter>();
        OnAlloc() { created++; }
        [[visible, static]] Ref<Counter> GetInstance() { ret instance.Reference(); }
        [[visible]] I16 Next() { value++; ret value; }
    }
    I16 main() {
        I16 a = Counter::GetInstance().Next();
        I16 b = Counter::GetInstance().Next();
        ret Counter::created * 100 + b * 10 + a;
    }
}
"""

CONFIGURATION_CONSTANTS = """
module app {
    import stdlib::types::string::{String};
    class Config {
        [[visible, static]] String URL = "mongodb://db";
        [[visible, static]] I16 PORT = 27017;
    }
    I16 main() {
        if (Config::PORT != 27017 || !Config::URL.StartsWith("mongodb")) { ret 0; }
        ret Config::URL.GetLen() * 100 + Cast<I16>(Config::URL.CharAt(0));
    }
}
"""

GENERIC_CLASSES_AND_FUNCTIONS = """
module app {
    import stdlib::types::array::{Array};
    class P { I16 x; OnAlloc(I16 v) { x = v; } }
    class Pair<A, B> {
        A left;
        B right;
        OnAlloc(A l, B r) { left = l; right = r; }
        B Right() { ret right; }
    }
    T Pick<T>(B8 first, T a, T b) { if (first) { ret a; } ret b; }
    I16 main() {
        Array<P> items = Init<Array<P>>(cap: 4);
        items.Push(Init<P>(5));
        items.Push(Init<P>(6));
        Pair<U8, P> pair = Init<Pair<U8, P>>(3, items.Get(1));
        I16 r = Pick(true, items.Get(0), pair.Right()).x * 100
              + Pick<I16>(false, 1, pair.left) * 10
              + items.GetLength();
        items.At(0).x = 9;
        ret r + items.Get(0).x * 1000;
    }
}
"""

TYPE_BOUND_OBJECTS_AND_POINTERS = """
module app {
    type Shape { skeleton I16 Area(); }
    class Square : Shape {
        I16 side;
        OnAlloc(I16 s) { side = s; }
        I16 Area() { ret side * side; }
    }
    class Rect : Shape {
        I16 w;
        I16 h;
        OnAlloc(I16 a, I16 b) { w = a; h = b; }
        I16 Area() { ret w * h; }
    }
    class Shelf<T : Shape> {
        Ptr<T> items;
        I16 count;
        OnAlloc(I16 cap) { items = Malloc(cap * SizeOf<T>()); }
        U0 Add(T item) { items[count] = item; count++; }
        I16 Total() {
            I16 sum = 0;
            I16 i = 0;
            while (i < count) { sum = sum + items[i].Area(); i++; }
            ret sum;
        }
        OnFree { Free<U0>(items); }
    }
    I16 main() {
        Ptr<Square> sq = Init<Ptr<Square>>(3);
        Ptr<Rect> rc = Init<Ptr<Rect>>(2, 5);
        Shelf<Ptr<Shape>> mixed = Init<Shelf<Ptr<Shape>>>(2);
        mixed.Add(sq);
        mixed.Add(rc);
        Shelf<Square> squares = Init<Shelf<Square>>(1);
        squares.Add(Init<Square>(4));
        I16 r = mixed.Total() * 100 + squares.Total();
        Free(sq);
        Free(rc);
        ret r;
    }
}
"""

ONE_CALL_FORM = """
module app {
    class Point { I16 x; I16 y; OnAlloc(I16 x0, I16 y0) { x = x0; y = y0; } }
    I16 counter = 0;
    I16 Tick(I16 d) { counter = counter * 10 + d; ret d; }
    I16 Diff(I16 a, I16 b) { ret a - b; }
    I16 main() {
        Point p = Init<Point>(3, y0: 4);
        Point q = Init<Point>(y0: 1, x0: 2);
        I16 r = Diff(b: 1, a: 9) * 1000 + Diff(p.x, b: q.x) * 100 + q.y * 10;
        if (Diff(b: Tick(2), a: Tick(5)) != 3) { r = 0; }
        ret r + counter;
    }
}
"""

B8_AND_BOOL = """
module app {
    import stdlib::types::bool::{Bool};
    B8 IsSmall(I16 v) { ret v < 10; }
    I16 main() {
        B8 a = IsSmall(3);
        B8 b = !a || IsSmall(20);
        Bool boxed = a;
        I16 r = 0;
        if (a && !b) { r = r + 1; }
        if (boxed.GetValue() == true) { r = r + 10; }
        if (boxed.Not() == false) { r = r + 100; }
        Print(a);
        ret r;
    }
}
"""

AUTOBOXING = """
module app {
    import stdlib::types::int::{Int};
    Int Make(I16 v) { ret v; }
    I16 Read(Int n) { ret n.GetValue(); }
    I16 main() {
        Int a = 5;
        Int b = a;
        b = 6;
        Int m = Make(7);
        ret a.GetValue() * 1000 + b.GetValue() * 100 + m.GetValue() * 10 + Read(8);
    }
}
"""

MATRIX_PRODUCT = """
module app {
    import stdlib::types::matrix::{Matrix};
    I16 main() {
        Matrix a = Init<Matrix>(2, 2);
        Matrix b = Init<Matrix>(2, 2);
        a.Set(0, 0, 1); a.Set(0, 1, 2); a.Set(1, 0, 3); a.Set(1, 1, 4);
        b.Set(0, 0, 5); b.Set(0, 1, 6); b.Set(1, 0, 7); b.Set(1, 1, 8);
        Matrix c = a.MulWith(b.Reference());
        ret c.Get(0, 0) * 100 + c.Get(1, 1);
    }
}
"""


@pytest.mark.parametrize(("source", "expected"), [
    pytest.param(PRELUDE_WITHOUT_IMPORTS, 7, id="3.1-prelude-without-imports"),
    pytest.param(INLINE_OBJECT_ARRAY, 4321, id="3.2-1-inline-object-array"),
    pytest.param(REF_PTR_SELF_POLYMORPHISM, 142, id="3.2-2-ref-ptr-self-polymorphism"),
    pytest.param(COPY_MOVE_DESTROY_HEAP, 3214, id="3.2-3-copy-move-destroy-heap"),
    pytest.param(STATIC_MEMBERS_SINGLETON, 121, id="3.2-7-static-members-singleton"),
    pytest.param(CONFIGURATION_CONSTANTS, 1309, id="3.2-8-configuration-constants"),
    pytest.param(GENERIC_CLASSES_AND_FUNCTIONS, 9532, id="3.3-1-generic-classes-and-functions"),
    pytest.param(TYPE_BOUND_OBJECTS_AND_POINTERS, 1916, id="3.3-2-type-bound-objects-and-pointers"),
    pytest.param(ONE_CALL_FORM, 8135, id="3.5-one-call-form"),
    pytest.param(B8_AND_BOOL, 111, id="3.6-b8-and-bool"),
    pytest.param(AUTOBOXING, 5678, id="3.7-autoboxing"),
    pytest.param(MATRIX_PRODUCT, 1950, id="3.9-matrix-mulwith-ref"),
])
def test_acceptance_program_runs_on_the_cpu(source, expected):
    assert run_program(compile_program(source))["registers"]["R0"]["dec"] == expected


@pytest.mark.parametrize(("source", "printed"), [
    pytest.param(PRELUDE_WITHOUT_IMPORTS, 7, id="3.1-print-records-7"),
    pytest.param(B8_AND_BOOL, 1, id="3.6-print-records-1"),
])
def test_acceptance_program_print_records_its_value(source, printed):
    assembly = compile_program(source)
    syscall_id, payload = last_print(assembly, run_program(assembly))
    assert (syscall_id, payload) == (1, printed)


def text_at(snapshot, address: int) -> str:
    """The zero-terminated text at `address` in the final memory."""
    memory = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}
    text = bytearray()
    while memory.get(address, 0):
        text.append(memory[address])
        address += 1
    return text.decode("ascii")


def test_print_takes_its_argument_by_name():
    assembly = compile_program("module app {\n I16 main() { Print(value: 3);\n ret 0; }\n}")
    assert last_print(assembly, run_program(assembly)) == (1, 3)


def test_free_is_an_expression_usable_as_a_for_increment():
    assembly = compile_program("""
        module app {
            I16 main() {
                Ptr<I16> p = Malloc(2);
                I16 n = 0;
                for (p[0] = 5; n < 1; Free(p)) {
                    n = p[0];
                }
                ret n;
            }
        }
    """)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 5


@pytest.mark.parametrize(("printed", "expected"), [
    pytest.param('Print("Vela");', "Vela", id="literal"),
    pytest.param("P p = Init<P>(7);\n Print(p.Describe());", "seven", id="method-result"),
])
def test_print_of_a_string_records_its_text_with_syscall_2(printed, expected):
    assembly = compile_program(f"""
        module app {{
            import stdlib::types::string::{{String}};

            class P {{
                I16 n;
                OnAlloc(I16 v) {{ n = v; }}
                String Describe() {{
                    if (n == 7) {{ ret "seven"; }}
                    ret "other";
                }}
            }}

            I16 main() {{
                {printed}
                ret 0;
            }}
        }}
    """)
    snapshot = run_program(assembly)
    syscall_id, address = last_print(assembly, snapshot)
    assert syscall_id == 2
    assert text_at(snapshot, address) == expected


def test_comparisons_and_ifs_have_no_hidden_costs():
    # §3.6: no static initialisation, no write checks, no allocator.
    assembly = compile_program("""
        module app {
            I16 main() {
                I16 a = 3; I16 b = 7; I16 r = 0;
                if (a < b && !(a == b)) { r = 1; }
                if (a >= b || b != 7) { r = 2; }
                ret r;
            }
        }
    """)
    assert assembly.symbols.resolve("__init_globals") is None or "__init_globals" not in assembly
    for runtime in ("__malloc", "__free", "__vdispatch"):
        assert f"{assembly.symbols.runtime(runtime)}:" not in assembly
    body = assembly.split(f"{assembly.symbols.function('main')}:", 1)[1]
    assert "BL " not in body
    assert run_program(assembly)["registers"]["R0"]["dec"] == 1


def test_field_destruction_order_and_virtual_free():
    # §3.2 item 4: container, then field, then parent; Free of a Ptr<Base> destroys the Derived.
    assembly = compile_program("""
        module app {
            I16 log = 0;
            class Res { I16 id; OnAlloc(I16 v) { id = v; } OnFree { log = log * 10 + id; } }
            class Parent { OnFree { log = log * 10 + 3; } }
            class Holder : Parent { Res part; OnAlloc() { part = Init<Res>(2); } OnFree { log = log * 10 + 1; } }
            class Base { OnFree { log = log * 10 + 5; } }
            class Derived : Base { OnFree { log = log * 10 + 4; } }
            U0 Scope() { Holder h = Init<Holder>(); }
            I16 main() {
                Scope();
                Ptr<Base> b = Init<Ptr<Derived>>();
                Free(b);
                ret log;
            }
        }
    """)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 12345
