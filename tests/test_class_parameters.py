"""Source class references stay nominal without losing explicit pointer depth."""
from pathlib import Path

import pytest

from src.errors import SemanticError
from src.lexer.lexer import Lexer
from src.main import compile_source
from src.parser.parser import Parser
from src.semantic.module_resolver import ModuleResolver
from src.semantic.type_checker import TypeChecker
from src.semantic.types import ClassType, I16, PtrType_, types_compatible
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def _check(body: str, *, root: Path | None = None) -> TypeChecker:
    filename = str((root or ROOT) / "class_parameters.vl")
    program = Parser(Lexer(f"module app {{ {body} }}", filename).tokenize(), filename).parse()
    checker = TypeChecker(ModuleResolver(root) if root else None)
    checker.check(program)
    return checker


@pytest.mark.parametrize("spelling", ["Box", "Ptr<Box>"])
def test_class_argument_return_assignment_preserve_object_reference(spelling):
    _check(f"""
        class Box {{ I16 value; }}
        {spelling} Echo({spelling} p) {{ ret p; }}
        I16 main() {{
            Box a = Init<Box>();
            Ptr<Box> b = Echo(a);
            a = b;
            ret Echo(b).value;
        }}
    """)


@pytest.mark.parametrize("context", [
    "Read(node.next);",
    "node.Echo(node.next);",
    "Node copy = node.next;",
    "node.next = node;",
    "node.SetNext(node.next);",
    "Node other = Init<Node>(tail: node.next);",
    "{node, node}.Accept(node.next);",
    "node.next.next.value = 7;",
])
def test_self_references_work_in_every_value_context(context):
    _check(f"""
        class Node {{
            [[get, set]] Node next;
            I16 value;
            OnAlloc(Node tail) {{ next = tail; }}
            Node Echo(Node p) {{ ret p; }}
            Node Next() {{ ret self.next; }}
            U0 Accept(Node p) {{}}
        }}
        I16 Read(Node p) {{ ret p.value; }}
        I16 main() {{ Node node = Init<Node>(tail: null); {context} ret 0; }}
    """)


@pytest.mark.parametrize("field_type", ["Box", "Ptr<Box>", "Ref"])
@pytest.mark.parametrize("context", [
    "holder.item = box;",
    "Box copy = holder.item;",
    "Read(holder.item);",
    "holder.item.value = 9;",
])
def test_forward_class_field_metadata_is_canonical(field_type, context):
    _check(f"""
        alias Ref <- Box;
        class Holder {{ {field_type} item; Box Get() {{ ret item; }} }}
        class Box {{ I16 value; }}
        I16 Read(Box p) {{ ret p.value; }}
        I16 main() {{ Holder holder = Init<Holder>(); Box box = Init<Box>(); {context} ret 0; }}
    """)


def test_mutually_recursive_class_fields_and_late_parent_have_complete_metadata():
    _check("""
        class Child : Parent { I16 extra; }
        class Parent { Other other; I16 value; }
        class Other { Parent back; }
        I16 main() {
            Child child = Init<Child>();
            Parent parent = Cast<Parent>(child);
            ret parent.other.back.other.back.value + child.value;
        }
    """)


def test_class_identity_is_nominal_not_layout_snapshot():
    placeholder = ClassType(name="Box")
    complete = ClassType(name="Box", fields=(("value", I16),), total_size=4)
    assert placeholder == complete
    assert hash(placeholder) == hash(complete)
    assert types_compatible(PtrType_(placeholder), PtrType_(complete))
    assert not types_compatible(PtrType_(complete), PtrType_(ClassType(name="Other")))


@pytest.mark.parametrize("spelling, depth", [
    ("Box", 1), ("Ptr<Box>", 1), ("Ptr<Ptr<Box>>", 2),
    ("Ptr<Ptr<Ptr<Box>>>", 3), ("C", 1), ("Ptr<C>", 1),
    ("Ptr<Ptr<C>>", 2), ("P", 1), ("Ptr<P>", 2), ("Ptr<Ptr<P>>", 3),
])
def test_pointer_depth_preserves_alias_provenance(spelling, depth):
    checker = _check(f"""
        class Box {{ I16 value; }}
        alias C <- Box;
        alias P <- Ptr<Box>;
        {spelling} global = null;
    """)
    actual = checker.globals[0][1]
    assert str(actual) == spelling
    for _ in range(depth):
        assert isinstance(actual, PtrType_)
        actual = actual.inner
    assert isinstance(actual, ClassType)
    assert actual.name == "app::Box"


@pytest.mark.parametrize("expected, actual", [
    ("Ptr<Ptr<Box>>", "Box"), ("Box", "Ptr<Ptr<Box>>"),
    ("Ptr<P>", "P"), ("Ptr<Ptr<Ptr<Box>>>", "Ptr<Ptr<Box>>"),
    ("Box", "Other"), ("Ptr<Ptr<Box>>", "Ptr<Ptr<Other>>"),
    ("Box", "I16"), ("Ptr<Box>", "I16"), ("Ptr<Ptr<Box>>", "Ptr<I16>"),
])
def test_invalid_class_argument_keeps_declared_type_in_diagnostic(expected, actual):
    initializer = "0" if actual == "I16" else "null"
    with pytest.raises(SemanticError) as caught:
        _check(f"""
            class Box {{ I16 value; }} class Other {{ I16 value; }}
            alias P <- Ptr<Box>;
            U0 Take({expected} p) {{}}
            I16 main() {{ {actual} value = {initializer}; Take(value); ret 0; }}
        """)
    assert f"argument 1 of Take expects {expected}, got {actual}" in str(caught.value)


@pytest.mark.parametrize("context, diagnostic", [
    ("Box value = 7;", "cannot initialise Box from I16"),
    ("Box value = null; value = 7;", "cannot assign I16 to Box"),
    ("Box value = Init<Box>(p: 7);", "argument 'p' of Init<Box> expects Box, got I16"),
    ("Box value = null; value.Take(7);", "argument 1 of Box.Take expects Box, got I16"),
    ("Box value = null; {value, value}.Take(7);", "argument 1 of Box.Take expects Box, got I16"),
])
def test_analogous_class_contexts_report_source_spelling(context, diagnostic):
    with pytest.raises(SemanticError) as caught:
        _check(f"""
            class Box {{ OnAlloc(Box p) {{}} U0 Take(Box p) {{}} }}
            I16 main() {{ {context} ret 0; }}
        """)
    assert diagnostic in str(caught.value)


@pytest.mark.parametrize("declaration, diagnostic", [
    ("Box Bad() { ret 7; }", "returns Box, got I16"),
    ("Ptr<Box> Bad() { ret 7; }", "returns Ptr<Box>, got I16"),
    ("Box Bad() { ret; }", "must return Box"),
    ("Box Bad() {}", "must return Box on all paths"),
])
def test_class_return_diagnostics_use_declaration(declaration, diagnostic):
    with pytest.raises(SemanticError) as caught:
        _check(f"class Box {{}} {declaration}")
    assert diagnostic in str(caught.value)


@pytest.mark.parametrize("child_parameter", ["Other", "Ptr<Ptr<Box>>"])
def test_override_rejects_wrong_nominal_class_or_pointer_depth(child_parameter):
    with pytest.raises(SemanticError, match="must match inherited signature Box\\(Box\\)"):
        _check(f"""
            class Box {{}} class Other {{}}
            class Base {{ Box Echo(Box p) {{ ret p; }} }}
            class Child : Base {{ Box Echo({child_parameter} p) {{ ret null; }} }}
        """)


def test_override_and_skeleton_accept_documented_class_reference_shorthand():
    _check("""
        class Box {}
        type Contract { skeleton Box Echo(Box p); }
        class Base : Contract { Ptr<Box> Echo(Ptr<Box> p) { ret p; } }
        class Child : Base { Box Echo(Box p) { ret p; } }
    """)


def test_inheritance_upcasts_implicitly_and_still_requires_cast_to_downcast():
    _check("""
        class Base {} class Child : Base {}
        U0 Take(Base p) {}
        I16 main() { Child value = null; Take(value); ret 0; }
    """)
    with pytest.raises(SemanticError, match="expects Child, got Base"):
        _check("""
            class Base {} class Child : Base {}
            U0 Take(Child p) {}
            I16 main() { Base value = null; Take(value); ret 0; }
        """)


def test_raw_class_layout_is_not_an_object_reference_argument():
    with pytest.raises(SemanticError, match="a Box object cannot be used as a value; objects are used by reference"):
        _check("""
            class Box { I16 value; }
            I16 Read(Box p) { ret p.value; }
            I16 main() { Box value = null; ret Read(*value); }
        """)
    _check("""
        class Box { I16 value; }
        Box global = null;
        I16 Read(Box p) { ret p.value; }
        I16 main() { Ptr<Ptr<Box>> address = &global; ret Read(*address); }
    """)


@pytest.mark.parametrize("spelling", ["Box", "Ref", "Ptr<Box>"])
def test_inferred_address_diagnostic_does_not_hide_pointer_depth(spelling):
    with pytest.raises(SemanticError, match="expects Box, got Ptr<Ptr<Box>>"):
        _check(f"""
            class Box {{}} alias Ref <- Box;
            {spelling} global = null;
            U0 Take(Box p) {{}}
            I16 main() {{ Take(&global); ret 0; }}
        """)


def _private_modules(root: Path) -> None:
    package = root / "lib"
    package.mkdir()
    (package / "hidden.vl").write_text("""
        module hidden {
            [[visible]] class Item { [[visible]] I16 value; OnAlloc(I16 v) { value = v; } }
            [[visible]] alias Private <- Item;
        }
    """, encoding="utf-8")
    (package / "api.vl").write_text("""
        module api {
            import lib::hidden::{Item, Private};
            [[visible]] type Mirror { skeleton Private Echo(Private value); }
            [[visible]] class Api {
                [[visible]] Private item;
                OnAlloc(Private value) { item = value; }
                [[visible]] Private Echo(Private value) { ret value; }
                [[visible]] U0 Store(Private value) { item = value; }
                [[visible]] Private Get() { ret item; }
                [[visible]] I16 Read() { ret item.value; }
            }
            [[visible]] Api Make() { ret Init<Api>(value: Init<Item>(v: 41)); }
        }
    """, encoding="utf-8")


@pytest.mark.parametrize("context", [
    "Api api = Init<Api>(value: null);",
    "Api api = Make(); api.Echo(api.Get());",
    "Api api = Make(); api.item = api.Get();",
    "Api api = Make(); {api, api}.Store(api.Get());",
    "Api api = Make(); api.item.value = 9;",
])
def test_imported_member_types_resolve_in_declaring_module(tmp_path, context):
    _private_modules(tmp_path)
    _check(f"import lib::api::{{Api, Make}}; I16 main() {{ {context} ret 0; }}", root=tmp_path)


def test_imported_private_type_is_not_leaked_to_consumer(tmp_path):
    _private_modules(tmp_path)
    with pytest.raises(SemanticError, match="unknown type 'Private'"):
        _check("import lib::{api}; Private leaked = null;", root=tmp_path)


def test_imported_override_reuses_private_parent_signature(tmp_path):
    _private_modules(tmp_path)
    _check("""
        import lib::api::{Api};
        class Child : Api { I16 Read() { ret item.value; } }
        I16 main() { Child value = Init<Child>(value: null); ret 0; }
    """, root=tmp_path)


def test_imported_class_and_skeleton_overrides_use_nominal_declaration_types(tmp_path):
    _private_modules(tmp_path)
    _check("""
        import lib::{api::{Api, Mirror}, hidden::{Item}};
        class Child : Api { Item Echo(Item value) { ret value; } }
        class Implementation : Mirror { Item Echo(Item value) { ret value; } }
        I16 main() { Child child = Init<Child>(value: null); child.Echo(null); ret 0; }
    """, root=tmp_path)


def test_imported_alias_diagnostic_preserves_declaration_spelling(tmp_path):
    _private_modules(tmp_path)
    with pytest.raises(SemanticError, match="expects Private, got I16"):
        _check("import lib::api::{Api}; I16 main() { Api api = null; api.Echo(7); ret 0; }", root=tmp_path)


def test_duplicate_class_names_remain_errors_with_nominal_identity():
    with pytest.raises(SemanticError, match="duplicate top-level declaration 'Box'"):
        _check("class Box {} class Box {}")
    # Same names in different modules are distinct entities (full path identity).
    program = Parser(Lexer("module one { class Box {} } module two { class Box {} }").tokenize()).parse()
    checker = TypeChecker()
    checker.check(program)
    assert {"one::Box", "two::Box"} <= set(checker.class_types)


@pytest.mark.parametrize("body, missing", [
    ("alias A <- Missing; class Box { A value; }", "Missing"),
    ("class Box { Missing value; }", "Missing"),
    ("class Box { OnAlloc(Missing value) {} }", "Missing"),
])
def test_unknown_alias_and_member_types_remain_diagnostics(body, missing):
    with pytest.raises(SemanticError, match=f"unknown type '{missing}'"):
        _check(body)


@pytest.mark.parametrize("body", [
    "alias A <- A;",
    "alias A <- B; alias B <- A;",
    "alias A <- Ptr<B>; alias B <- Ptr<C>; alias C <- A;",
])
def test_alias_cycles_are_bounded_semantic_errors(body):
    with pytest.raises(SemanticError, match="cyclic alias involving 'A'"):
        _check(body)


def test_forward_alias_chains_and_later_field_aliases_resolve_in_module():
    _check("""
        alias A <- B;
        class Holder { A item; }
        alias B <- Box;
        class Box { I16 value; }
        U0 Take(A p) {}
        I16 main() { B box = null; Holder holder = null; Take(box); Take(holder.item); ret 0; }
    """)


def test_type_resolution_cache_is_owned_by_the_checker():
    source = "module app { class Box { Box next; } Box global = null; }"
    program = Parser(Lexer(source).tokenize()).parse()
    first, second = TypeChecker(), TypeChecker()
    first.check(program)
    second.check(program)
    assert first.class_types["app::Box"] is not second.class_types["app::Box"]
    assert first.globals[0][1].inner is first.class_types["app::Box"]
    assert second.globals[0][1].inner is second.class_types["app::Box"]


def test_constructor_argument_names_and_order_stay_checked():
    with pytest.raises(SemanticError, match="is named 'right', expected 'left'"):
        _check("""
            class Box {}
            class Pair { OnAlloc(Box left, Box right) {} }
            I16 main() { Pair p = Init<Pair>(right: null, left: null); ret 0; }
        """)


def test_existing_declaration_autobox_and_boolean_safety_are_preserved():
    _check("""
        class Int { I16 value; OnAlloc(I16 v) { value = v; } }
        I16 main() { Int value = 7; Bool flag = true; ret 0; }
    """)
    with pytest.raises(SemanticError, match="cannot initialise Bool from I16"):
        _check("""
            import stdlib::types::{bool};
            I16 main() { Bool flag = 1; ret 0; }
        """, root=ROOT)
    with pytest.raises(SemanticError, match="cannot initialise I16 from Bool"):
        _check("I16 main() { I16 value = true; ret 0; }")


@pytest.mark.parametrize("body", [
    "U0 Take(Bool p) {} I16 main() { Take(true); ret 0; }",
    "U0 Take(Ptr<Bool> p) {} I16 main() { Take(1 < 2); ret 0; }",
    "alias Flag <- Bool; U0 Take(Flag p) {} I16 main() { Take(false); ret 0; }",
    "Bool Get() { ret true; }",
    "I16 main() { Bool flag = true; flag = false; ret 0; }",
    "I16 main() { Bool flag = true; flag.And(1 < 2); ret 0; }",
    "class Sink { U0 Take(Bool p) {} } I16 main() { Sink s = Init<Sink>(); {s, s}.Take(true); ret 0; }",
    "class Holder { OnAlloc(Bool flag) {} } I16 main() { Holder holder = Init<Holder>(flag: true); ret 0; }",
])
def test_source_static_bool_objects_cross_every_reference_boundary(body):
    checker = _check(body)
    assert set(checker.boolean_declarations) == {"true", "false"}


def test_static_bool_references_work_for_all_reference_contexts():
    _check("""
        Bool Echo(Bool p) { ret p; }
        class Holder { Bool flag; OnAlloc(Bool p) { flag = p; } }
        Bool Result() { Bool result = true; ret result; }
        I16 main() {
            Bool first = true;
            Bool second = 1 < 2;
            Holder holder = Init<Holder>(p: first);
            holder.flag = second;
            Bool same = Echo(second);
            Bool owned = Result();
            Free(owned); Free(holder); Free(second); Free(first);
            ret 0;
        }
    """)


@pytest.mark.parametrize("body, expected", [
    ("""
        class Node {
            [[get, set]] Node next;
            I16 value;
            OnAlloc(Node tail, I16 v) { next = tail; value = v; }
            Node Echo(Node p) { ret p; }
            U0 Bump(Node p) { p.value += 1; }
        }
        I16 Read(Node p) { ret p.value; }
        I16 main() {
            Node a = Init<Node>(tail: null, v: 20);
            Node b = Init<Node>(tail: a, v: 30);
            Node same = b.Echo(b.GetNext());
            b.SetNext(a);
            b.Bump(same);
            I16 result = Read(b.next) + Read(a);
            Free(b); Free(a);
            ret result;
        }
    """, 42),
    ("""
        class Box { I16 value; OnAlloc(I16 v) { value = v; } }
        Box global = null;
        alias Pointer <- Ptr<Box>;
        I16 Read(Box p) { ret p.value; }
        I16 main() {
            Box first = Init<Box>(v: 17);
            Box second = Init<Box>(v: 25);
            Ptr<Pointer> slots = Cast<Ptr<Pointer>>(Malloc(4));
            slots[0] = first; slots[1] = second;
            Ptr<Ptr<Box>> address = &global;
            *address = slots[1];
            I16 result = Read(slots[0]) + (*address).value;
            Free(slots); Free(second); Free(first);
            ret result;
        }
    """, 42),
    ("""
        class Holder { Box item; }
        class Box { I16 value; OnAlloc(I16 v) { value = v; } }
        Box Read(Holder holder) { ret holder.item; }
        I16 main() {
            Holder holder = Init<Holder>();
            Box box = Init<Box>(v: 41);
            holder.item = box;
            Box same = Read(holder);
            same.value += 1;
            I16 result = holder.item.value;
            Free(holder); Free(box);
            ret result;
        }
    """, 42),
    ("""
        class Item { I16 value; OnAlloc(I16 v) { value = v; } }
        class Pair {
            Item left; Item right;
            OnAlloc(Item a, Item b) { left = a; right = b; }
        }
        I16 order = 0;
        I16 Next(I16 value, I16 marker) { order = order * 10 + marker; ret value + 1; }
        I16 main() {
            Pair pair = Init<Pair>(a: Init<Item>(v: Next(19, 1)), b: Init<Item>(v: Next(21, 2)));
            I16 result = pair.left.value + pair.right.value;
            Free(pair.left); Free(pair.right); Free(pair);
            if (order != 12) { ret 0; }
            ret result;
        }
    """, 42),
])
def test_class_reference_and_nested_pointer_programs_execute_on_cpu_rtl(body, expected):
    assembly = compile_source(f"module app {{ {body} }}", project_root=ROOT)
    snapshot = run_program(assembly)
    assert snapshot["registers"]["R0"]["dec"] == expected, snapshot


def test_imported_private_member_program_executes_on_cpu_rtl(tmp_path):
    _private_modules(tmp_path)
    assembly = compile_source("""
        module app {
            import lib::api::{Api, Make};
            I16 main() {
                Api api = Make();
                api.Echo(api.Get()).value += 1;
                I16 result = api.Read();
                Free(api.item); Free(api);
                ret result;
            }
        }
    """, str(tmp_path / "app.vl"), project_root=tmp_path)
    snapshot = run_program(assembly)
    assert snapshot["registers"]["R0"]["dec"] == 42, snapshot


@pytest.mark.parametrize("body", [
    """
        class Box {
            I16 value;
            OnAlloc() { value = 42; }
            I16 Value() { ret value; }
        }
        I16 main() {
            Box box = Init<Box>();
            I16 result = (*box).Value();
            Free(box);
            ret result;
        }
    """,
    """
        class Box {
            I16 value;
            OnAlloc() { value = 41; }
            I16 Add(I16 delta) { value += delta; ret value; }
        }
        Box global = null;
        I16 order = 0;
        Box Receiver() { order = order * 10 + 1; ret global; }
        I16 Argument() { order = order * 10 + 2; ret 1; }
        I16 main() {
            global = Init<Box>();
            I16 result = (*Receiver()).Add(Argument());
            Free(global);
            if (order != 12) { ret 0; }
            ret result;
        }
    """,
    """
        class Box {
            I16 value;
            OnAlloc() { value = 20; }
            U0 Bump(I16 delta) { value += delta; }
            I16 Value() { ret value; }
        }
        Box first = null; Box second = null;
        I16 order = 0;
        Box First() { order = order * 10 + 1; ret first; }
        Box Second() { order = order * 10 + 2; ret second; }
        I16 Delta() { order = order * 10 + 3; ret 1; }
        I16 main() {
            first = Init<Box>(); second = Init<Box>();
            {*First(), Second()[0]}.Bump(Delta());
            I16 result = first.Value() + second.Value();
            Free(second); Free(first);
            if (order != 312) { ret 0; }
            ret result;
        }
    """,
    """
        alias Ref <- Box;
        class Box {
            I16 value;
            OnAlloc() { value = 42; }
            I16 Value() { ret value; }
        }
        Ref global = null;
        I16 main() {
            global = Init<Box>();
            Ptr<Ptr<Box>> reference = &global;
            Box same = &*global;
            I16 first = (*reference).Value();
            I16 second = reference[0].Value();
            I16 result = same[0].Value();
            Free(global);
            if (first != 42 || second != 42) { ret 0; }
            ret result;
        }
    """,
    """
        alias Ref <- Box;
        class Box { I16 value; I16 Value() { ret value; } }
        I16 indexCalls = 0;
        I16 Index() { indexCalls += 1; ret 1; }
        I16 main() {
            Box template = Init<Box>();
            Ptr<I16> layout = Cast<Ptr<I16>>(template);
            Ptr<I16> words = Cast<Ptr<I16>>(Malloc(8));
            words[0] = layout[0]; words[1] = 11;
            words[2] = layout[0]; words[3] = 42;
            Ref objects = Cast<Ref>(words);
            I16 result = objects[Index()].Value();
            Ptr<I16> last = &words[3];
            I16 primitive = *last;
            Box same = &objects[1];
            I16 roundTrip = same.Value();
            Free(words); Free(template);
            if (indexCalls != 1 || primitive != 42 || roundTrip != 42) { ret 0; }
            ret result;
        }
    """,
])
def test_raw_class_receivers_preserve_addresses_and_evaluation_order_on_cpu_rtl(body):
    assembly = compile_source(f"module app {{ {body} }}", project_root=ROOT)
    snapshot = run_program(assembly)
    assert snapshot["registers"]["R0"]["dec"] == 42, snapshot
