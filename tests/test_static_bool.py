"""`true` and `false` are B8 literals; Bool is an ordinary class; object globals are ordinary objects (§3.6, §3.0)."""
import shutil
from pathlib import Path

import pytest

from src.errors import ParseError, SemanticError
from src.ir.builder import IRBuilder
from src.ir.instructions import IROp
from src.lexer.lexer import Lexer
from src.lexer.tokens import TokenKind
from src.parser.ast_nodes import BoolLiteral
from src.parser.parser import Parser
from src.semantic.module_resolver import ModuleResolver
from src.semantic.type_checker import TypeChecker
from src.semantic.types import B8
from tests.codegen_helpers import compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]
BOOL = "import stdlib::types::bool::{Bool}; "


def checked(body, *, root=ROOT, stdlib_root=None):
    path = str(root / "static_bool.vl")
    ast = Parser(Lexer(f"module app {{ {body} }}", path).tokenize(), path).parse()
    checker = TypeChecker(ModuleResolver(root, stdlib_root=stdlib_root))
    checker.check(ast)
    return ast, checker


def error(body, **kwargs) -> SemanticError:
    with pytest.raises(SemanticError) as caught:
        checked(body, **kwargs)
    return caught.value


def execute(body, **kwargs):
    assembly = compile_with_symbols(f"module app {{ {body} }}", project_root=kwargs.pop("project_root", ROOT), **kwargs)
    snapshot = run_program(assembly)
    return assembly, snapshot


def memory(snapshot):
    return {item["addr"]: item["dec"] for item in snapshot["memory"]}


def core_only_stdlib(tmp_path):
    """A stdlib with its core (prelude, Storeable) and nothing else."""
    shutil.copytree(ROOT / "stdlib/core", tmp_path / "stdlib/core")


def test_true_and_false_are_b8_literals_not_symbols():
    assert [token.kind for token in Lexer("true false").tokenize()[:2]] == [
        TokenKind.TRUE_LITERAL, TokenKind.FALSE_LITERAL,
    ]
    ast, checker = checked("I16 main() { B8 flag = true; ret Cast<I16>(flag); }")
    init = ast.modules[0].body[0].body[0].initializer
    assert isinstance(init, BoolLiteral) and init.value is True and init.inferred_type == B8
    ir = IRBuilder(checker).build(ast)["main"]
    assert not any(i.op == IROp.LOAD_GLOBAL_ADDR for i in ir)
    assert not any(i.op == IROp.CALL and i.label == "__malloc" for i in ir)
    _, snapshot = execute("I16 main() { B8 flag = true; ret Cast<I16>(flag) * 40 + Cast<I16>(!false) * 2; }")
    assert snapshot["registers"]["R0"]["dec"] == 42


@pytest.mark.parametrize("body, message, column", [
    ("I16 true() { ret 42; }", "expected identifier, got TRUE_LITERAL ('true')", 18),
    ("I16 main() { I16 true = 42; ret 0; }", "expected ';', got TRUE_LITERAL ('true')", 31),
])
def test_boolean_literals_cannot_be_declared_as_names(body, message, column):
    path = str(ROOT / "static_bool.vl")
    with pytest.raises(ParseError) as caught:
        Parser(Lexer(f"module app {{ {body} }}", path).tokenize(), path).parse()
    assert caught.value.message == message
    assert caught.value.location is not None and caught.value.location.column == column


def test_loop_initializer_and_condition_use_b8_values():
    _, snapshot = execute("""
        U0 Step() {}
        I16 main() {
            for (B8 go = true; go; Step()) { ret 42; }
            ret 0;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_bool_values_calls_returns_aliases_fields_logical_and_comparison_execute():
    _, snapshot = execute(BOOL + """
        class Holder { Bool flag; OnAlloc(Bool p) { flag = p; } }
        alias Flag <- Bool;
        Flag Echo(Flag p) { ret p; }
        Bool Pick() { ret 2 < 3; }
        I16 main() {
            Bool flag = false; flag = Echo(true);
            Holder h = Init<Holder>(p: Pick());
            h.flag = !false && flag.GetValue() || false;
            I16 value = h.flag.ToInt() + Echo(3 == 3).ToInt();
            if (false == false && h.flag.GetValue() != false) { value += 40; }
            ret value;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_each_bool_is_a_separate_object_without_heap_or_shared_storage():
    assembly, snapshot = execute(BOOL + """
        I16 main() {
            Bool flag = true;
            Bool other = flag;
            other = false;
            I16 index = 0;
            I16 count = 0;
            while (index < 60) {
                Bool step = index >= 0;
                Bool result = step.And(flag);
                count += result.ToInt();
                index += 1;
            }
            ret flag.GetSize() + flag.ToInt() + other.ToInt() + count;
        }
    """)
    # SizeOf<Bool>() is 3 (vtable and B8), flag 1, other 0, 60 iterations.
    assert snapshot["registers"]["R0"]["dec"] == 64
    # Every Bool lives in its own frame slot: nothing is allocated on the heap.
    assert f"BL {assembly.symbols.runtime('__malloc')}\n" not in assembly


@pytest.mark.parametrize("write", [
    "Ptr<I8> payload = Cast<Ptr<I8>>(p); payload[2] = 0;",
    "Ptr<I8> payload = Cast<Ptr<I8>>(Cast<I16>(p) + 2); *payload = 0;",
    "Ptr<B8> payload = Cast<Ptr<B8>>(Cast<I16>(p) + 2); payload[0] = false;",
])
def test_writes_through_a_pointer_to_a_bool_reach_it(write):
    _, snapshot = execute(BOOL + f"""
        U0 Mutate(Ptr<Bool> p) {{ {write} }}
        Bool flag = true;
        I16 main() {{ Mutate(flag.Pointer()); ret 42 + flag.ToInt(); }}
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


@pytest.mark.parametrize("statement, message", [
    ("true = false;", "assignment '=' requires an assignable target"),
    ("*true = *false;", "dereference requires a pointer, got B8"),
    ("Ptr<B8> slot = &true;", "address-of requires an addressable expression"),
])
def test_literals_are_not_places(statement, message):
    assert error(f"I16 main() {{ {statement} ret 0; }}").message == message


def test_heap_bool_boxes_are_mutable_and_owned():
    _, snapshot = execute(BOOL + """
        I16 main() {
            Ptr<Bool> owned = Init<Ptr<Bool>>(val: false);
            Ptr<I8> payload = Cast<Ptr<I8>>(owned);
            payload[2] = 1;
            I16 result = owned.ToInt() + 41;
            Free(owned);
            ret result;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_object_globals_are_constructed_once_at_startup_and_never_freed():
    assembly, snapshot = execute("""
        I16 constructed = 0; I16 destroyed = 0;
        class Cell {
            I16 value;
            OnAlloc(I16 v) { value = v; constructed += 1; }
            OnFree { destroyed += 1; }
        }
        Cell stable = Init<Cell>(v: 40);
        I16 main() {
            Ptr<Cell> reference = stable.Pointer();
            ret reference.value + constructed + destroyed + 1;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42
    assert memory(snapshot)[snapshot["labels"][assembly.symbols.data("app::destroyed")]] == 0


CLEAR_READY = (
    "class Clear { OnAlloc() { "
    "Ptr<B8> payload = Cast<Ptr<B8>>(Cast<I16>(ready.Pointer()) + 2); payload[0] = false; } } "
)


def test_object_globals_of_an_imported_module_are_built_first_and_stay_writable(tmp_path):
    # `clear`'s constructor writes `ready`: it must find `ready` already built.
    (tmp_path / "lib").mkdir()
    (tmp_path / "lib" / "flags.vl").write_text(
        "module flags { import stdlib::types::bool::{Bool}; [[visible]] Bool ready = true; }",
        encoding="utf-8",
    )
    assembly, snapshot = execute(
        "import lib::flags::{ready}; " + CLEAR_READY
        + "Clear clear = Init<Clear>(); I16 main() { ret 42 + ready.ToInt(); }",
        project_root=tmp_path,
    )
    assert snapshot["registers"]["R0"]["dec"] == 42
    assert memory(snapshot)[snapshot["labels"][assembly.symbols.data("lib::flags::ready")] + 2] == 0


def test_object_globals_of_one_module_are_built_in_declaration_order():
    _, snapshot = execute(BOOL + "Bool ready = true; " + CLEAR_READY
                          + "Clear clear = Init<Clear>(); I16 main() { ret 42 + ready.ToInt(); }")
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_comparison_and_logical_results_are_materialised_as_zero_or_one():
    _, snapshot = execute("""
        B8 Echo(B8 p) { ret p; }
        I16 main() {
            B8 compared = 1 < 2; B8 logical = !false && true; B8 off = 3 == 4;
            ret Cast<I16>(true) * 100 + Cast<I16>(compared) * 10
                + Cast<I16>(Echo(logical)) + Cast<I16>(off) * 1000;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 111


def test_b8_literals_need_no_bool_module(tmp_path):
    core_only_stdlib(tmp_path)
    _, snapshot = execute(
        "I16 main() { B8 flag = true; if (flag && !false) { ret 42; } ret 0; }",
        stdlib_root=tmp_path, project_root=tmp_path,
    )
    assert snapshot["registers"]["R0"]["dec"] == 42
    failure = error("I16 main() { Bool flag = true; ret 0; }", root=tmp_path, stdlib_root=tmp_path)
    assert failure.message == "unknown type 'Bool'"


@pytest.mark.parametrize("declaration", [
    "[[static]] I16 value = 1;",
    "[[static]] Cell value = Init<Cell>(v: 1);",
])
def test_static_tag_is_rejected_on_module_globals(declaration):
    failure = error("class Cell {OnAlloc(I16 v){}} " + declaration + " I16 main(){ret 0;}")
    assert failure.message == "tag 'static' is not allowed on global 'value'"


def test_same_named_class_has_no_boolean_semantics():
    failure = error("class Bool {I8 value;} I16 main(){Bool p=true;ret 0;}")
    assert failure.message == "cannot initialise Bool from B8"
    failure = error(BOOL + "I16 main(){ Bool flag = true; if (flag) { ret 1; } ret 0; }")
    assert failure.message == "condition must be B8, got Bool"


@pytest.mark.parametrize("body, proven", [
    ("I16 f(){while(true){ret 1;}}", True),
    ("I16 f(){while(false){ret 1;}}", False),
    ("I16 f(){while(1 < 2){ret 1;}}", False),
    ("I16 f(){B8 go = true; while(go){ret 1;}}", False),
])
def test_loop_completion_proof_uses_only_the_true_literal(body, proven):
    if proven:
        checked(body)
    else:
        assert error(body).message == "function 'f' must return I16 on all paths"


def test_compiler_generated_values_execute_in_conditions():
    _, snapshot = execute("""
        I16 main() {
            B8 compared = 1 < 2; B8 negated = !false;
            if (compared && negated && true) { ret 42; }
            ret 0;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_object_global_literal_arguments_execute():
    _, snapshot = execute("""
        class Holder {
            F16 positive; F16 negative; U8 letter; Ptr<U8> text; Ptr<I16> absent; B8 flag;
            OnAlloc(F16 p, F16 n, U8 c, Ptr<U8> s, Ptr<I16> empty, B8 b) {
                positive=p; negative=n; letter=c; text=s; absent=empty; flag=b;
            }
        }
        Holder holder = Init<Holder>(p: 1.5, n: -0.5, c: 'A', s: "ok", empty: null, b: true);
        I16 main() {
            if (holder.positive + holder.negative != 1.0) { ret 0; }
            if (holder.text[0] != 'o' || holder.letter != 'A' || holder.absent != null) { ret 0; }
            ret Cast<I16>(holder.flag) + 41;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_runtime_deallocator_reuses_a_freed_bool_box():
    _, snapshot = execute(BOOL + """
        I16 main() {
            Ptr<Bool> first = Init<Ptr<Bool>>(val: true);
            I16 before = Cast<I16>(first);
            ASM([[in]] R0 = first;) { BL __free }
            Ptr<Bool> second = Init<Ptr<Bool>>(val: false);
            I16 after = Cast<I16>(second);
            I16 result = 42 + second.ToInt();
            Free(second);
            if (before != after) { ret 0; }
            ret result;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_b8_literals_are_not_pointers():
    assert error("I16 main(){if (*false) {ret 1;} ret 0;}").message == "dereference requires a pointer, got B8"


def diagnostics(checker):
    return [(d.message, d.location.line, d.location.column) for d in checker.diagnostics.diagnostics]


@pytest.mark.parametrize("body", [
    BOOL + "I16 main() { Bool owned = Init<Bool>(val: true); ret owned.ToInt(); }",
    BOOL + "Bool ready = Init<Bool>(val: true); I16 main() { if (ready.GetValue()) { ret 1; } ret 0; }",
    BOOL + "I16 main() { Ptr<Bool> owned = Init<Ptr<Bool>>(val: false); Free(owned); ret 0; }",
])
def test_explicit_bool_init_is_an_ordinary_construction_without_warning(body):
    _, checker = checked(body)
    assert diagnostics(checker) == []


def test_bool_values_and_same_named_classes_do_not_warn():
    _, checker = checked(BOOL + "I16 main() { Bool flag = true; I16 x = 1; if (flag.GetValue() && x < 2) { ret 1; } ret 0; }")
    assert diagnostics(checker) == []
    _, checker = checked("class Bool { I8 v; } I16 main() { Bool b = Init<Bool>(); ret b.v; }")
    assert diagnostics(checker) == []
