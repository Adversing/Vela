"""Source-owned immortal objects, real object values, and alias-safe lifetime."""
from pathlib import Path

import pytest

from src.errors import SemanticError
from src.ir.builder import IRBuilder
from src.ir.instructions import IROp
from src.lexer.lexer import Lexer
from src.lexer.tokens import TokenKind
from src.main import compile_source
from src.parser.ast_nodes import ClassDecl, IdentifierExpr, InitExpr, VarDecl
from src.parser.parser import Parser
from src.semantic.module_resolver import ModuleResolver
from src.semantic.type_checker import TypeChecker
from src.semantic.types import PtrType_, is_bool_like
from tests.codegen_helpers import compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def checked(body, *, root=ROOT, stdlib_root=None):
    path = str(root / "static_bool.vl")
    ast = Parser(Lexer(f"module app {{ {body} }}", path).tokenize(), path).parse()
    checker = TypeChecker(ModuleResolver(root, stdlib_root=stdlib_root))
    checker.check(ast)
    return ast, checker


def execute(body, **kwargs):
    assembly = compile_with_symbols(f"module app {{ {body} }}", project_root=kwargs.pop("project_root", ROOT), **kwargs)
    snapshot = run_program(assembly)
    return assembly, snapshot


def memory(snapshot):
    return {item["addr"]: item["dec"] for item in snapshot["memory"]}


def word(snapshot, address):
    data = memory(snapshot)
    return data[address] | data[address + 1] << 8


def vendored_bool(tmp_path, source=None):
    directory = tmp_path / "stdlib" / "types"
    directory.mkdir(parents=True)
    original = (ROOT / "stdlib/types/bool.vl").read_text(encoding="utf-8")
    (directory / "bool.vl").write_text(source or original, encoding="utf-8")
    # Storeable roots every class, so a vendored stdlib carries it too.
    core = tmp_path / "stdlib" / "core"
    core.mkdir()
    storeable = (ROOT / "stdlib/core/storeable.vl").read_text(encoding="utf-8")
    (core / "storeable.vl").write_text(storeable, encoding="utf-8")
    return original


def test_source_definitions_are_actual_symbols_and_literal_syntax_is_identifier():
    assert Lexer("true false").tokenize()[0].kind == TokenKind.IDENTIFIER
    ast, checker = checked("I16 main() { Bool flag = true; ret flag.ToInt(); }")
    assert set(checker.boolean_declarations) == {"true", "false"}
    for name, declaration in checker.boolean_declarations.items():
        assert isinstance(declaration, VarDecl) and "static" in declaration.tags
        assert isinstance(declaration.initializer, InitExpr)
        assert Path(declaration.location.file).resolve() == ROOT / "stdlib/types/bool.vl"
        assert checker.static_objects[f"stdlib::types::bool::{name}"] is declaration
    init = ast.modules[0].body[0].body[0].initializer
    assert isinstance(init, IdentifierExpr)
    assert isinstance(init.inferred_type, PtrType_) and is_bool_like(init.inferred_type)
    ir = IRBuilder(checker).build(ast)["main"]
    assert any(i.op == IROp.LOAD_GLOBAL_ADDR and i.label == "stdlib::types::bool::true" for i in ir)
    assert not any(i.op == IROp.CALL and i.label == "__malloc" for i in ir)


def test_function_callee_named_true_is_not_a_boolean_value_reference():
    _, checker = checked("I16 true() { ret 42; } I16 main() { ret true(); }")
    assert not checker.boolean_declarations


def test_loop_initializer_resolves_true_before_declaring_its_local_shadow():
    _, snapshot = execute("""
        U0 Step() {}
        I16 main() {
            for (Bool true = true; true; Step()) { ret 42; }
            ret 0;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_values_calls_returns_aliases_fields_logical_and_comparison_execute():
    _, snapshot = execute("""
        class Holder { Bool flag; OnAlloc(Bool p) { flag = p; } }
        alias Flag <- Bool;
        Flag Echo(Flag p) { ret p; }
        Bool Pick() { ret 2 < 3; }
        I16 main() {
            Bool flag = false; flag = Echo(true);
            Holder h = Init<Holder>(p: Pick());
            h.flag = !false && flag || false;
            I16 value = h.flag.ToInt() + Echo(3 == 3).ToInt();
            if (false == false && h.flag != false) { value += 40; }
            Free(h.flag); Free(h); Free(flag);
            ret value;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_shared_objects_have_real_headers_payloads_and_survive_repeated_free():
    assembly, snapshot = execute("""
        I16 main() {
            Bool flag = true;
            I16 index = 0;
            while (index < 60) {
                Bool result = (index >= 0).And(flag);
                Free(result); Free(flag); Free(true); Free(false);
                index += 1;
            }
            ret true.GetSize() + Cast<I16>(false.GetValue()) + true.ToInt();
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 4
    labels = snapshot["labels"]
    true_address = labels[assembly.symbols.data("stdlib::types::bool::true")]
    false_address = labels[assembly.symbols.data("stdlib::types::bool::false")]
    vtable = labels[assembly.symbols.data("__vtable_stdlib::types::bool::Bool")]
    assert word(snapshot, true_address) == word(snapshot, false_address) == vtable
    assert memory(snapshot)[true_address + 2] == 1
    assert memory(snapshot)[false_address + 2] == 0
    assert word(snapshot, vtable) == 3
    assert word(snapshot, labels[assembly.symbols.data("__free_list_head")]) == 0
    assert word(snapshot, labels[assembly.symbols.data("__heap_start")]) == labels[assembly.symbols.end()] + 4


@pytest.mark.parametrize("write", [
    "Ptr<I8> payload = Cast<Ptr<I8>>(p); payload[2] = 0;",
    "Ptr<I8> payload = Cast<Ptr<I8>>(Cast<I16>(p) + 2); *payload = 0;",
    "Ptr<I16> header = Cast<Ptr<I16>>(p); *header = 0;",
    "Ptr<I16> overlap = Cast<Ptr<I16>>(Cast<I16>(p) - 1); *overlap = 0;",
    "Ptr<I16> guard = Cast<Ptr<I16>>(Cast<I16>(p) - 4); *guard = 0;",
])
def test_alias_and_overlapping_word_mutation_traps_without_corruption(write):
    assembly, snapshot = execute(f"""
        U0 Mutate(Bool p) {{ {write} }}
        I16 main() {{ Mutate(true); ret 42; }}
    """)
    assert snapshot["registers"]["R0"]["dec"] == 65535
    address = snapshot["labels"][assembly.symbols.data("stdlib::types::bool::true")]
    assert memory(snapshot)[address + 2] == 1
    assert word(snapshot, address) == snapshot["labels"][assembly.symbols.data("__vtable_stdlib::types::bool::Bool")]


@pytest.mark.parametrize("statement", ["true = false;", "*true = *false;", "Ptr<Bool> slot = &true;"])
def test_direct_static_binding_and_payload_mutation_is_diagnosed(statement):
    with pytest.raises(SemanticError, match="static object 'true' is immutable"):
        checked(f"I16 main() {{ {statement} ret 0; }}")


def test_heap_bool_boxes_remain_mutable_and_owned_and_raw_static_free_is_safe():
    _, snapshot = execute("""
        I16 main() {
            Bool owned = Init<Bool>(val: 7); Ptr<I8> payload = Cast<Ptr<I8>>(owned); payload[2] = 42;
            I16 result = Cast<I16>(owned.GetValue());
            Free(Cast<Ptr<U0>>(true)); Free(Cast<Ptr<U0>>(Cast<I16>(true) + 2));
            Free(owned);
            ret result;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_generic_static_constructor_runs_once_and_free_skips_destructor():
    assembly, snapshot = execute("""
        I16 constructed = 0; I16 destroyed = 0;
        class Cell {
            I16 value;
            OnAlloc(I16 v) { value = v; constructed += 1; }
            OnFree { destroyed += 1; }
        }
        [[static]] Cell stable = Init<Cell>(v: 40);
        Cell reference = stable;
        I16 main() { Free(reference); Free(stable); ret reference.value + constructed + destroyed + 1; }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42
    assert memory(snapshot)[snapshot["labels"][assembly.symbols.data("app::destroyed")]] == 0


def test_later_static_constructor_cannot_poison_canonical_objects():
    assembly, snapshot = execute("""
        class Poison { OnAlloc(Bool p) { Ptr<I8> payload = Cast<Ptr<I8>>(p); payload[2] = 0; } }
        [[static]] Poison poison = Init<Poison>(p: true);
        I16 main() { ret 42; }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 65535
    assert memory(snapshot)[snapshot["labels"][assembly.symbols.data("stdlib::types::bool::true")] + 2] == 1


def test_source_payload_change_is_observed_by_literals_and_generated_results(tmp_path):
    source = vendored_bool(tmp_path)
    path = tmp_path / "stdlib/types/bool.vl"
    path.write_text(source.replace("Bool true = Init<Bool>(val: 1)", "Bool true = Init<Bool>(val: 7)"), encoding="utf-8")
    _, snapshot = execute("""
        Bool Echo(Bool p) { ret p; }
        I16 main() {
            Bool compared = 1 < 2; Bool logical = !false && true;
            ret Cast<I16>(true.GetValue()) + Cast<I16>(compared.GetValue())
                + Cast<I16>(Echo(logical).GetValue());
        }
    """, stdlib_root=tmp_path, project_root=tmp_path)
    assert snapshot["registers"]["R0"]["dec"] == 21


def test_missing_and_malformed_canonical_source_are_errors(tmp_path):
    with pytest.raises(SemanticError, match="require stdlib::types::bool"):
        checked("I16 main(){ret true.ToInt();}", root=tmp_path, stdlib_root=tmp_path)
    vendored_bool(tmp_path, "module bool { class Bool { I8 value; } }")
    with pytest.raises(SemanticError, match="must declare"):
        checked("I16 main(){ret true.ToInt();}", root=tmp_path, stdlib_root=tmp_path)


@pytest.mark.parametrize("declaration", [
    "[[static]] I16 value = 1;",
    "[[static]] Cell value = null;",
    "[[static]] Cell value = Init<Cell>(v: 1 + 2);",
    "I16 dynamic = 1; [[static]] Cell value = Init<Cell>(v: dynamic);",
])
def test_generic_static_initializer_rejects_dynamic_or_nonobject_storage(declaration):
    with pytest.raises(SemanticError, match="static object"):
        checked("class Cell {OnAlloc(I16 v){}} " + declaration + " I16 main(){ret 0;}")


def test_same_named_class_cannot_spoof_boolean_semantics():
    _, checker = checked("class Bool {I8 value;} I16 main(){ret 0;}")
    assert not is_bool_like(PtrType_(inner=checker.class_types["app::Bool"]))
    with pytest.raises(SemanticError, match=r"cannot initialise Bool from Bool \(stdlib::types::bool::Bool\)"):
        checked("class Bool {I8 value;} I16 main(){Bool p=true;ret 0;}")


def test_scoped_boolean_names_do_not_trigger_dependency_or_constant_flow():
    ast, checker = checked("I16 main(){I16 true=42;ret true;}")
    assert not checker.boolean_declarations
    with pytest.raises(SemanticError, match="must return"):
        checked("I16 f(){Bool true=false;while(true){ret 1;}}")
    checked("I16 f(){while(true){ret 1;}}")


def test_compiler_generated_values_ignore_same_named_local_bindings():
    _, snapshot = execute("""
        I16 main() {
            Bool true = false; Bool false = !true;
            Bool compared = 1 < 2; Bool negated = !true;
            if (compared && negated && false) { ret 42; }
            ret 0;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_generic_static_literal_arguments_and_reference_dependency_execute():
    _, snapshot = execute("""
        class Holder {
            F16 positive; F16 negative; U8 letter; Ptr<U8> text; Ptr<I16> absent; Bool flag;
            OnAlloc(F16 p, F16 n, U8 c, Ptr<U8> s, Ptr<I16> empty, Bool b) {
                positive=p; negative=n; letter=c; text=s; absent=empty; flag=b;
            }
        }
        [[static]] Holder holder = Init<Holder>(p: 1.5, n: -0.5, c: 'A', s: "ok", empty: null, b: true);
        I16 main() {
            if (holder.positive + holder.negative != 1.0) { ret 0; }
            if (holder.text[0] != 'o' || holder.letter != 'A' || holder.absent != null) { ret 0; }
            ret holder.flag.ToInt() + 41;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


def test_direct_runtime_deallocator_also_protects_static_addresses():
    _, snapshot = execute("""
        I16 main() {
            ASM([[in]] R0 = true;) { BL __free }
            ret true.ToInt() + 41;
        }
    """)
    assert snapshot["registers"]["R0"]["dec"] == 42


@pytest.mark.parametrize("change, proven", [
    (("Bool true = Init<Bool>(val: 1)", "Bool true = Init<Bool>(val: 7)"), True),
    (("Bool true = Init<Bool>(val: 1)", "Bool true = Init<Bool>(val: 0)"), False),
    (("value = val;", "value = 0;"), False),
])
def test_loop_completion_proof_uses_actual_source_initializer_and_constructor(tmp_path, change, proven):
    source = vendored_bool(tmp_path)
    (tmp_path / "stdlib/types/bool.vl").write_text(source.replace(*change), encoding="utf-8")
    if proven:
        checked("I16 f(){while(true){ret 1;}}", root=tmp_path, stdlib_root=tmp_path)
    else:
        with pytest.raises(SemanticError, match="must return"):
            checked("I16 f(){while(true){ret 1;}}", root=tmp_path, stdlib_root=tmp_path)


def test_raw_class_layout_is_not_a_boolean_value():
    with pytest.raises(SemanticError, match="objects are used by reference"):
        checked("I16 main(){if (*false) {ret 1;} ret 0;}")


def bool_init_warnings(checker):
    return [(d.message, d.location.line, d.location.column) for d in checker.diagnostics.diagnostics]


@pytest.mark.parametrize("body", [
    "import stdlib::types::{bool}; I16 main() { Bool owned = Init<Bool>(val: 2); Free(owned); ret 0; }",
    "import stdlib::types::{bool}; [[static]] Bool ready = Init<Bool>(val: 1); I16 main() { if (ready) { ret 1; } ret 0; }",
])
def test_explicit_bool_init_in_a_program_warns_once_at_the_init(body):
    _, checker = checked(body)
    column = len("module app { ") + body.index("Init<Bool>") + 1
    assert bool_init_warnings(checker) == [
        ("explicit Init<Bool> creates a separate mutable Bool; use true or false", 1, column),
    ]


def test_canonical_bool_values_and_same_named_classes_do_not_warn():
    # bool.vl's own Init<Bool> declarations are checked here too and must stay silent.
    _, checker = checked("I16 main() { Bool flag = true; I16 x = 1; if (flag && x < 2) { ret 1; } ret 0; }")
    assert bool_init_warnings(checker) == []
    _, checker = checked("class Bool { I8 v; } I16 main() { Bool b = Init<Bool>(); Free(b); ret 0; }")
    assert bool_init_warnings(checker) == []
