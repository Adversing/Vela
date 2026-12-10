"""Generic classes and functions (PROMPT §3.3): positive programs on the CPU, parsing of `<`, emission."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.lexer.lexer import Lexer
from src.parser.ast_nodes import BinaryExpr, CallExpr, FunctionDecl, ReturnStmt
from src.parser.parser import Parser
from tests.codegen_helpers import compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def run(source: str, project_root: Path = ROOT) -> int:
    assembly = compile_with_symbols(source, str(project_root / "generics.vl"), project_root=project_root)
    return run_program(assembly)["registers"]["R0"]["dec"]


def project(tmp_path: Path, files: dict[str, str]) -> Path:
    """A project root holding the given module files; the standard library is the repository's."""
    for relative, text in files.items():
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return tmp_path


@pytest.mark.parametrize(("element", "values", "expected"), [
    ("U8", ("200", "'A'", "7"), 200 + 65 * 10 + 7 * 100),
    ("B8", ("true", "false", "true"), 1 + 0 * 10 + 1 * 100),
    ("I16", ("-3", "300", "9"), -3 + 3000 + 900),
])
def test_array_of_primitives_indexes_with_the_element_size(element, values, expected):
    first, second, third = values
    result = run(f"""
        module app {{
            import stdlib::types::array::{{Array}};
            I16 main() {{
                Array<{element}> items = Init<Array<{element}>>(3);
                items.Push({first}); items.Push({second}); items.Push({third});
                ret Cast<I16>(items.Get(0)) + Cast<I16>(items.Get(1)) * 10 + Cast<I16>(items.Get(2)) * 100;
            }}
        }}
    """)
    assert result == expected & 0xFFFF


def test_at_points_to_the_stored_element_of_primitives_and_objects():
    assert run("""
        module app {
            import stdlib::types::array::{Array};
            class P { I16 x; OnAlloc(I16 v) { x = v; } }
            I16 main() {
                Array<U8> bytes = Init<Array<U8>>(2);
                bytes.Push(1);
                bytes.Push(2);
                Ptr<U8> second = bytes.At(1);
                *second = 7;
                Array<P> items = Init<Array<P>>(2);
                items.Push(Init<P>(5));
                items.At(0).x = 9;
                ret Cast<I16>(bytes.Get(1)) * 10 + items.Get(0).x;
            }
        }
    """) == 79


def test_array_of_f16_keeps_two_byte_elements():
    assert run("""
        module app {
            import stdlib::types::array::{Array};
            I16 main() {
                Array<F16> items = Init<Array<F16>>(2);
                items.Push(1.5);
                items.Push(2.25);
                if (items.Get(0) + items.Get(1) != 3.75) { ret 0; }
                ret items.GetLength() * 21;
            }
        }
    """) == 42


def test_array_of_pointers_shares_non_copyable_heap_objects():
    assert run("""
        module app {
            import stdlib::types::array::{Array};
            I16 log = 0;
            class Res { I16 id; OnAlloc(I16 v) { id = v; } OnFree { log = log * 10 + id; } }
            I16 main() {
                Array<Ptr<Res>> items = Init<Array<Ptr<Res>>>(2);
                items.Push(Init<Ptr<Res>>(4));
                items.Push(Init<Ptr<Res>>(2));
                I16 sum = items.Get(0).id * 10 + items.Get(1).id;
                Free(items.Get(1));
                Free(items.Get(0));
                ret sum * 100 + log;
            }
        }
    """) == 4224


def test_one_instance_is_shared_by_two_modules_through_ref(tmp_path):
    root = project(tmp_path, {
        "lib/stats.vl": """
            module stats {
                import stdlib::types::array::{Array};
                [[visible]] I16 Total(Ref<Array<I16>> values) {
                    I16 sum = 0; I16 i = 0;
                    while (i < values.GetLength()) { sum = sum + values.Get(i); i++; }
                    ret sum;
                }
            }
        """,
    })
    assembly = compile_with_symbols("""
        module app {
            import stdlib::types::array::{Array};
            import lib::stats::{Total};
            I16 main() {
                Array<I16> values = Init<Array<I16>>(3);
                values.Push(20); values.Push(22);
                ret Total(values.Reference());
            }
        }
    """, str(root / "app.vl"), project_root=root)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42
    # One instance, one vtable, whichever module names it.
    assert assembly.count("Array<I16>") == 0
    assert assembly.symbols.resolve("__vtable_stdlib::types::array::Array<I16>") is not None


def test_generic_and_plain_classes_extend_instances():
    assert run("""
        module app {
            import stdlib::types::array::{Array};
            class Stack<T> : Array<T> {
                OnAlloc(I16 cap) : Array<T>(cap) {}
                T Peek() { ret self.Last(); }
            }
            class Numbers : Array<I16> {
                OnAlloc() : Array<I16>(4) {}
                I16 Twice(I16 i) { ret self.Get(i) * 2; }
            }
            I16 main() {
                Stack<I16> stack = Init<Stack<I16>>(2);
                stack.Push(3); stack.Push(4);
                Numbers numbers = Init<Numbers>();
                numbers.Push(17);
                ret stack.Peek() + numbers.Twice(0) * 1 + stack.GetLength();
            }
        }
    """) == 4 + 34 + 2


def test_alias_names_an_instance():
    assert run("""
        module app {
            import stdlib::types::array::{Array};
            alias Numbers <- Array<I16>;
            I16 First(Ref<Numbers> values) { ret values.Get(0); }
            I16 main() {
                Numbers values = Init<Numbers>(1);
                values.Push(42);
                ret First(values.Reference());
            }
        }
    """) == 42


def test_generics_in_an_import_cycle(tmp_path):
    root = project(tmp_path, {
        "lib/left.vl": """
            module left {
                import lib::right::{Unwrap};
                [[visible]] class Box<T> { [[visible]] T value; OnAlloc(T v) { value = v; } }
                [[visible]] I16 Twice(I16 v) { Box<I16> box = Init<Box<I16>>(v); ret Unwrap(box.Reference()) * 2; }
            }
        """,
        "lib/right.vl": """
            module right {
                import lib::left::{Box};
                [[visible]] T Unwrap<T>(Ref<Box<T>> box) { ret box.value; }
            }
        """,
    })
    assert run("""
        module app {
            import lib::left::{Twice};
            I16 main() { ret Twice(21); }
        }
    """, root) == 42


def test_global_array_instance():
    assert run("""
        module app {
            import stdlib::types::array::{Array};
            Array<I16> history = Init<Array<I16>>(4);
            U0 Record(I16 v) { history.Push(v); }
            I16 main() {
                Record(40); Record(2);
                ret history.Get(0) + history.Get(1) + history.GetLength() * 100;
            }
        }
    """) == 242


def test_generic_calls_through_paths(tmp_path):
    root = project(tmp_path, {
        "util.vl": """
            module util {
                [[visible]] T Pick<T>(B8 first, T a, T b) { if (first) { ret a; } ret b; }
            }
        """,
    })
    assert run("""
        module app {
            import stdlib::types::{array};
            import util;
            I16 main() {
                array::Array<I16> values = Init<stdlib::types::array::Array<I16>>(1);
                values.Push(40);
                ret util::Pick<I16>(false, 0, values.Get(0)) + util::Pick(true, 2, 9);
            }
        }
    """, root) == 42


def _return_expr(source: str):
    program = Parser(Lexer(source, "lt.vl").tokenize(), "lt.vl").parse()
    function = program.modules[0].body[-1]
    assert isinstance(function, FunctionDecl)
    statement = function.body[-1]
    assert isinstance(statement, ReturnStmt)
    return statement.value


@pytest.mark.parametrize(("expression", "generic_call"), [
    ("F<I16>(3)", True),
    ("a < b && c > (d)", False),
    ("a < b > (c)", True),
])
def test_less_than_opens_type_arguments_only_before_a_closed_list_and_a_parenthesis(expression, generic_call):
    expr = _return_expr(f"module app {{ I16 main() {{ ret {expression}; }} }}")
    assert isinstance(expr, CallExpr) is generic_call
    if not generic_call:
        assert isinstance(expr, BinaryExpr) and expr.op == "&&"


def test_less_than_readings_execute():
    assert run("""
        module app {
            T F<T>(T v) { ret v; }
            I16 main() {
                I16 a = 1; I16 b = 2; I16 c = 3; I16 d = 2;
                I16 r = F<I16>(3);
                if (a < b && c > (d)) { r = r + 10; }
                ret r;
            }
        }
    """) == 13


def test_nested_type_arguments_close_with_adjacent_brackets():
    assert run("""
        module app {
            import stdlib::types::array::{Array};
            class P { I16 x; OnAlloc(I16 v) { x = v; } }
            I16 main() {
                I16 n = 42;
                Array<Ptr<I16>> slots = Init<Array<Ptr<I16>>>(1);
                slots.Push(Cast<Ptr<I16>>(Malloc(2)));
                slots.Get(0)[0] = n;
                Ptr<Array<P>> one = Init<Ptr<Array<P>>>(1);
                one.Push(Init<P>(1));
                Ptr<Ptr<Array<P>>> two = Cast<Ptr<Ptr<Array<P>>>>(Malloc(2));
                two[0] = one;
                I16 r = slots.Get(0)[0] + two[0].Get(0).x - 1;
                Free(slots.Get(0));
                Free(one);
                Free(two);
                ret r;
            }
        }
    """) == 42


def test_only_reachable_instances_are_emitted():
    assembly = compile_with_symbols("""
        module app {
            class Box<T> { T value; OnAlloc(T v) { value = v; } T Get() { ret value; } }
            I16 Unused() { Box<U8> b = Init<Box<U8>>(1); ret Cast<I16>(b.Get()); }
            Ptr<Box<I16>> kept = null;
            I16 main() { kept = Init<Ptr<Box<I16>>>(42); ret kept.Get(); }
        }
    """, str(ROOT / "generics.vl"), project_root=ROOT)
    assert assembly.symbols.resolve("__vtable_app::Box<I16>") is not None
    assert assembly.symbols.resolve("__vtable_app::Box<U8>") is None
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42
