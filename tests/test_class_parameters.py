"""Class types stay nominal: an object is a value, a Ptr or Ref is an explicit address level."""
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


def _error(body: str, *, root: Path | None = None) -> SemanticError:
    with pytest.raises(SemanticError) as caught:
        _check(body, root=root)
    return caught.value


def _r0(body: str) -> int:
    assembly = compile_source(f"module app {{ {body} }}", project_root=ROOT)
    return run_program(assembly)["registers"]["R0"]["dec"]


@pytest.mark.parametrize("spelling, argument, expected", [
    # A by-value parameter and return copy the object: `a` keeps its value.
    ("Box", "a", 42),
    # A Ptr parameter and return pass the address: the write reaches `a`.
    ("Ptr<Box>", "a.Pointer()", 4242),
])
def test_class_argument_return_assignment_copy_values_and_share_pointers(spelling, argument, expected):
    assert _r0(f"""
        class Box {{ I16 value; }}
        {spelling} Echo({spelling} p) {{ ret p; }}
        I16 main() {{
            Box a = Init<Box>();
            {spelling} b = Echo({argument});
            b.value = 42;
            b = Echo(b);
            ret a.value * 100 + Echo(b).value;
        }}
    """) == expected


@pytest.mark.parametrize("context", [
    "Read(node.next);",
    "node.Echo(node.next);",
    "Ptr<Node> copy = node.next;",
    "node.next = node.Pointer();",
    "node.SetNext(node.next);",
    "Node other = Init<Node>(tail: node.next);",
    "{node, node}.Accept(node.next);",
    "node.next.next.value = 7;",
])
def test_self_references_work_in_every_value_context(context):
    _check(f"""
        class Node {{
            [[get, set]] Ptr<Node> next;
            I16 value;
            OnAlloc(Ptr<Node> tail) {{ next = tail; }}
            Ptr<Node> Echo(Ptr<Node> p) {{ ret p; }}
            Ptr<Node> Next() {{ ret self.next; }}
            U0 Accept(Ptr<Node> p) {{}}
        }}
        I16 Read(Ptr<Node> p) {{ ret p.value; }}
        I16 main() {{ Node node = Init<Node>(tail: null); {context} ret 0; }}
    """)


def test_a_class_cannot_hold_itself_by_value():
    error = _error("class Node { Node next; I16 value; } I16 main() { Node node = Init<Node>(); ret 0; }")
    assert error.message == "class Node contains itself; use Ptr<Node>"
    assert error.location is not None and error.location.line == 1


@pytest.mark.parametrize("field_type, value", [
    ("Box", "box"), ("Ptr<Box>", "box.Pointer()"), ("BoxAlias", "box"),
])
@pytest.mark.parametrize("context", [
    "holder.item = {value};",
    "{field_type} copy = holder.item;",
    "Read(holder.item);",
    "holder.item.value = 9;",
])
def test_forward_class_field_metadata_is_canonical(field_type, value, context):
    statement = context.format(value=value, field_type=field_type)
    _check(f"""
        alias BoxAlias <- Box;
        class Holder {{ {field_type} item; {field_type} Get() {{ ret item; }} }}
        class Box {{ I16 value; }}
        I16 Read({field_type} p) {{ ret p.value; }}
        I16 main() {{ Holder holder = Init<Holder>(); Box box = Init<Box>(); {statement} ret 0; }}
    """)


def test_mutually_recursive_class_fields_and_late_parent_have_complete_metadata():
    _check("""
        class Child : Parent { I16 extra; }
        class Parent { Ptr<Other> other; I16 value; }
        class Other { Ptr<Parent> back; }
        I16 main() {
            Child child = Init<Child>();
            Ref<Parent> parent = child.Reference();
            ret parent.other.back.other.back.value + child.value;
        }
    """)
    error = _error("""
        class Parent { Other other; }
        class Other { Parent back; }
        I16 main() { Parent parent = Init<Parent>(); ret 0; }
    """)
    assert error.message == "class Parent contains itself; use Ptr<Parent>"


def test_class_identity_is_nominal_not_layout_snapshot():
    placeholder = ClassType(name="Box")
    complete = ClassType(name="Box", fields=(("value", I16),), total_size=4)
    assert placeholder == complete
    assert hash(placeholder) == hash(complete)
    assert types_compatible(PtrType_(placeholder), PtrType_(complete))
    assert not types_compatible(PtrType_(complete), PtrType_(ClassType(name="Other")))


def test_alias_spelling_shares_the_layout_completed_later():
    placeholder = ClassType(name="app::Box", display="Box")
    alias = placeholder.spelled("BoxAlias")
    placeholder.complete(fields=(("value", I16),), total_size=4, laid_out=True)
    assert alias == placeholder and str(alias) == "BoxAlias" and str(placeholder) == "Box"
    assert alias.total_size == 4 and alias.laid_out and alias.fields == (("value", I16),)
    assert alias.canonical is placeholder


@pytest.mark.parametrize("spelling, depth", [
    ("Box", 0), ("Ptr<Box>", 1), ("Ptr<Ptr<Box>>", 2),
    ("Ptr<Ptr<Ptr<Box>>>", 3), ("C", 0), ("Ptr<C>", 1),
    ("Ptr<Ptr<C>>", 2), ("P", 1), ("Ptr<P>", 2), ("Ptr<Ptr<P>>", 3),
])
def test_pointer_depth_preserves_alias_provenance(spelling, depth):
    initializer = "Init<Box>()" if depth == 0 else "null"
    checker = _check(f"""
        class Box {{ I16 value; }}
        alias C <- Box;
        alias P <- Ptr<Box>;
        {spelling} global = {initializer};
    """)
    actual = checker.globals[0][1]
    assert str(actual) == spelling
    for _ in range(depth):
        assert isinstance(actual, PtrType_)
        actual = actual.inner
    assert isinstance(actual, ClassType)
    assert actual.name == "app::Box"


_INITIALIZERS = {"Box": "Init<Box>()", "Other": "Init<Other>()", "P": "null", "I16": "0"}


@pytest.mark.parametrize("expected, actual", [
    ("Ptr<Ptr<Box>>", "Box"), ("Box", "Ptr<Ptr<Box>>"),
    ("Box", "Ptr<Box>"), ("Ptr<Box>", "Box"),
    ("Ptr<P>", "P"), ("Ptr<Ptr<Ptr<Box>>>", "Ptr<Ptr<Box>>"),
    ("Box", "Other"), ("Ptr<Ptr<Box>>", "Ptr<Ptr<Other>>"),
    ("Box", "I16"), ("Ptr<Box>", "I16"), ("Ptr<Ptr<Box>>", "Ptr<I16>"),
])
def test_invalid_class_argument_keeps_declared_type_in_diagnostic(expected, actual):
    error = _error(f"""
        class Box {{ I16 value; }} class Other {{ I16 value; }}
        alias P <- Ptr<Box>;
        U0 Take({expected} p) {{}}
        I16 main() {{ {actual} value = {_INITIALIZERS.get(actual, "null")}; Take(value); ret 0; }}
    """)
    assert error.message.startswith(f"argument 1 of Take expects {expected}, got {actual}")


@pytest.mark.parametrize("context, diagnostic", [
    ("Box value = 7;", "cannot initialise Box from I16"),
    ("Box value = Init<Box>(); value = 7;", "cannot assign I16 to Box"),
    ("Wrap value = Init<Wrap>(p: 7);", "argument 'p' of Init<Wrap> expects Box, got I16"),
    ("Box value = Init<Box>(); value.Take(7);", "argument 1 of Box.Take expects Box, got I16"),
    ("Box value = Init<Box>(); {value, value}.Take(7);", "argument 1 of Box.Take expects Box, got I16"),
])
def test_analogous_class_contexts_report_source_spelling(context, diagnostic):
    error = _error(f"""
        class Box {{ I16 v; U0 Take(Box p) {{}} }}
        class Wrap {{ OnAlloc(Box p) {{}} }}
        I16 main() {{ {context} ret 0; }}
    """)
    assert error.message == diagnostic


@pytest.mark.parametrize("declaration, diagnostic", [
    ("Box Bad() { ret 7; }", "function 'Bad' returns Box, got I16"),
    ("Ptr<Box> Bad() { ret 7; }", "function 'Bad' returns Ptr<Box>, got I16"),
    ("Box Bad() { ret; }", "function 'Bad' must return Box"),
    ("Box Bad() {}", "function 'Bad' must return Box on all paths"),
])
def test_class_return_diagnostics_use_declaration(declaration, diagnostic):
    assert _error(f"class Box {{}} {declaration}").message == diagnostic


@pytest.mark.parametrize("child_parameter", ["Other", "Ptr<Box>", "Ptr<Ptr<Box>>"])
def test_override_rejects_wrong_nominal_class_or_address_level(child_parameter):
    error = _error(f"""
        class Box {{}} class Other {{}}
        class Base {{ Box Echo(Box p) {{ ret p; }} }}
        class Child : Base {{ Box Echo({child_parameter} p) {{ ret Init<Box>(); }} }}
    """)
    assert error.message == "class 'Child' method 'Echo' must match inherited signature Box(Box)"


def test_override_and_skeleton_require_the_same_value_or_pointer_level():
    _check("""
        class Box {}
        alias Same <- Box;
        type Contract { skeleton Box Echo(Box p); }
        class Base : Contract { Same Echo(Same p) { ret p; } }
        class Child : Base { Box Echo(Box p) { ret p; } }
    """)
    error = _error("""
        class Box {}
        type Contract { skeleton Box Echo(Box p); }
        class Base : Contract { Ptr<Box> Echo(Ptr<Box> p) { ret p; } }
    """)
    assert error.message == "class 'Base' method 'Echo' must match skeleton signature Box(Box) from type 'Contract'"


def test_inheritance_upcasts_pointers_implicitly_and_still_requires_cast_to_downcast():
    _check("""
        class Base {} class Child : Base {}
        U0 Take(Ptr<Base> p) {}
        U0 Look(Ref<Base> p) {}
        I16 main() { Child value = Init<Child>(); Take(value.Pointer()); Look(value.Reference()); ret 0; }
    """)
    error = _error("""
        class Base {} class Child : Base {}
        U0 Take(Ptr<Child> p) {}
        I16 main() { Ptr<Base> value = null; Take(value); ret 0; }
    """)
    assert error.message == "argument 1 of Take expects Ptr<Child>, got Ptr<Base>"


def test_object_pointers_are_not_dereferenced_with_star():
    error = _error("""
        class Box { I16 value; }
        I16 Read(Box p) { ret p.value; }
        I16 main() { Ptr<Box> value = null; ret Read(*value); }
    """)
    assert error.message == "cannot dereference a pointer to an object with *; use value.x or value[0]"
    assert _r0("""
        class Box { I16 value; }
        Box global = Init<Box>();
        Ptr<Box> current = null;
        I16 Read(Ptr<Box> p) { ret p.value; }
        I16 main() {
            global.value = 42;
            current = global.Pointer();
            Ptr<Ptr<Box>> address = &current;
            ret Read(*address);
        }
    """) == 42


@pytest.mark.parametrize("spelling", ["Ptr<Box>", "Ptr<BoxAlias>", "P"])
def test_inferred_address_diagnostic_does_not_hide_pointer_depth(spelling):
    error = _error(f"""
        class Box {{}} alias BoxAlias <- Box; alias P <- Ptr<Box>;
        {spelling} global = null;
        U0 Take(Box p) {{}}
        I16 main() {{ Take(&global); ret 0; }}
    """)
    assert error.message == "argument 1 of Take expects Box, got Ptr<Ptr<Box>>"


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
    "Api api = Init<Api>(value: 5);",
    "Api api = Make(); I16 echoed = api.Echo(api.Get()).value;",
    "Api api = Make(); api.item = api.Get();",
    "Api api = Make(); {api, api}.Store(api.Get());",
    "Api api = Make(); api.item.value = 9;",
])
def test_imported_member_types_resolve_in_declaring_module(tmp_path, context):
    _private_modules(tmp_path)
    _check(f"import lib::api::{{Api, Make}}; I16 main() {{ {context} ret 0; }}", root=tmp_path)


def test_imported_private_type_is_not_leaked_to_consumer(tmp_path):
    _private_modules(tmp_path)
    error = _error("import lib::{api}; Ptr<Private> leaked = null;", root=tmp_path)
    assert error.message == "unknown type 'Private'"


def test_imported_override_reuses_private_parent_signature(tmp_path):
    _private_modules(tmp_path)
    _check("""
        import lib::api::{Api};
        class Child : Api { I16 Read() { ret item.value; } }
        I16 main() { Child value = Init<Child>(value: 1); ret value.Read(); }
    """, root=tmp_path)


def test_imported_class_and_skeleton_overrides_use_nominal_declaration_types(tmp_path):
    _private_modules(tmp_path)
    _check("""
        import lib::{api::{Api, Mirror}, hidden::{Item}};
        class Child : Api { Item Echo(Item value) { ret value; } }
        class Implementation : Mirror { Item Echo(Item value) { ret value; } }
        I16 main() { Child child = Init<Child>(value: 1); ret child.Echo(Init<Item>(v: 2)).value; }
    """, root=tmp_path)


def test_imported_alias_diagnostic_preserves_declaration_spelling(tmp_path):
    _private_modules(tmp_path)
    error = _error(
        "import lib::api::{Api}; I16 main() { Api api = Init<Api>(value: 1); api.Echo(true); ret 0; }",
        root=tmp_path,
    )
    assert error.message == "argument 1 of Api.Echo expects Private, got B8"


def test_duplicate_class_names_remain_errors_with_nominal_identity():
    assert _error("class Box {} class Box {}").message == "duplicate top-level declaration 'Box'"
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
    assert _error(body).message == f"unknown type '{missing}'"


@pytest.mark.parametrize("body", [
    "alias A <- A;",
    "alias A <- B; alias B <- A;",
    "alias A <- Ptr<B>; alias B <- Ptr<C>; alias C <- A;",
])
def test_alias_cycles_are_bounded_semantic_errors(body):
    assert _error(body).message.startswith("cyclic alias involving 'A'")


def test_forward_alias_chains_and_later_field_aliases_resolve_in_module():
    assert _r0("""
        alias A <- B;
        class Holder { A item; }
        alias B <- Box;
        class Box { I16 value; }
        I16 Take(A p) { ret p.value; }
        I16 main() {
            B box = Init<Box>();
            box.value = 40;
            Holder holder = Init<Holder>();
            holder.item.value = 2;
            ret Take(box) + Take(holder.item);
        }
    """) == 42


def test_type_resolution_cache_is_owned_by_the_checker():
    source = "module app { class Box { Ptr<Box> next; } Ptr<Box> global = null; }"
    program = Parser(Lexer(source).tokenize()).parse()
    first, second = TypeChecker(), TypeChecker()
    first.check(program)
    second.check(program)
    assert first.class_types["app::Box"] is not second.class_types["app::Box"]
    assert first.globals[0][1].inner is first.class_types["app::Box"]
    assert second.globals[0][1].inner is second.class_types["app::Box"]


def test_constructor_arguments_bind_by_name_in_any_order():
    assert _r0("""
        class Box { I16 value; OnAlloc(I16 v) { value = v; } }
        class Pair {
            I16 digits;
            OnAlloc(Box left, Box right) { digits = left.value * 10 + right.value; }
        }
        I16 main() { Pair p = Init<Pair>(right: Init<Box>(v: 2), left: Init<Box>(v: 4)); ret p.digits; }
    """) == 42
    error = _error("""
        class Box {}
        class Pair { OnAlloc(Box left, Box right) {} }
        I16 main() { Pair p = Init<Pair>(right: Init<Box>(), middle: Init<Box>()); ret 0; }
    """)
    assert error.message == "Init<Pair> has no parameter named 'middle'"


def test_autobox_and_b8_safety_are_preserved():
    assert _r0("""
        class Int { I16 value; OnAlloc(I16 v) { value = v; } }
        I16 main() { Int value = 7; B8 flag = true; if (flag) { ret value.value; } ret 0; }
    """) == 7
    assert _error("""
        import stdlib::types::bool::{Bool};
        I16 main() { Bool flag = 1; ret 0; }
    """, root=ROOT).message == "cannot initialise Bool from I16"
    assert _error("I16 main() { I16 value = true; ret 0; }").message == "cannot initialise I16 from B8"


@pytest.mark.parametrize("body", [
    "U0 Take(Bool p) {} I16 main() { Take(true); ret 0; }",
    "U0 Take(B8 p) {} I16 main() { Take(1 < 2); ret 0; }",
    "alias Flag <- Bool; U0 Take(Flag p) {} I16 main() { Take(false); ret 0; }",
    "Bool Get() { ret true; }",
    "I16 main() { Bool flag = true; flag = false; ret 0; }",
    "I16 main() { Bool flag = true; B8 both = flag.And(1 < 2); ret 0; }",
    "class Sink { U0 Take(Bool p) {} } I16 main() { Sink s = Init<Sink>(); {s, s}.Take(true); ret 0; }",
    "class Holder { OnAlloc(Bool flag) {} } I16 main() { Holder holder = Init<Holder>(flag: true); ret 0; }",
])
def test_b8_values_autobox_into_bool_at_every_boundary(body):
    _check("import stdlib::types::bool::{Bool}; " + body, root=ROOT)


def test_bool_objects_are_copied_through_every_value_context():
    assert _r0("""
        import stdlib::types::bool::{Bool};
        Bool Echo(Bool p) { ret p; }
        class Holder { Bool flag; OnAlloc(Bool p) { flag = p; } }
        Bool Result() { Bool result = true; ret result; }
        I16 main() {
            Bool first = false;
            Bool second = 1 < 2;
            Holder holder = Init<Holder>(p: first);
            holder.flag = second;
            Bool same = Echo(second);
            Bool owned = Result();
            first = owned;
            ret holder.flag.ToInt() * 1000 + same.ToInt() * 100 + owned.ToInt() * 10 + first.ToInt();
        }
    """) == 1111


@pytest.mark.parametrize("body, expected", [
    ("""
        class Node {
            [[get, set]] Ptr<Node> next;
            I16 value;
            OnAlloc(Ptr<Node> tail, I16 v) { next = tail; value = v; }
            Ptr<Node> Echo(Ptr<Node> p) { ret p; }
            U0 Bump(Ptr<Node> p) { p.value += 1; }
        }
        I16 Read(Ptr<Node> p) { ret p.value; }
        I16 main() {
            Node a = Init<Node>(tail: null, v: 20);
            Node b = Init<Node>(tail: a.Pointer(), v: 30);
            Ptr<Node> same = b.Echo(b.GetNext());
            b.SetNext(a.Pointer());
            b.Bump(same);
            ret Read(b.next) + Read(a.Pointer());
        }
    """, 42),
    ("""
        class Box { I16 value; OnAlloc(I16 v) { value = v; } }
        Ptr<Box> global = null;
        alias Pointer <- Ptr<Box>;
        Box first = Init<Box>(v: 17);
        Box second = Init<Box>(v: 25);
        I16 Read(Ptr<Box> p) { ret p.value; }
        I16 main() {
            Ptr<Pointer> slots = Malloc(SizeOf<Pointer>() * 2);
            slots[0] = first.Pointer(); slots[1] = second.Pointer();
            Ptr<Ptr<Box>> address = &global;
            *address = slots[1];
            I16 result = Read(slots[0]) + global.value;
            Free(slots);
            ret result;
        }
    """, 42),
    ("""
        class Holder { Box item; }
        class Box { I16 value; OnAlloc(I16 v) { value = v; } }
        Ptr<Box> Read(Ref<Holder> holder) { ret holder.item.Pointer(); }
        I16 main() {
            Holder holder = Init<Holder>();
            holder.item = Init<Box>(v: 41);
            Ptr<Box> same = Read(holder.Reference());
            same.value += 1;
            Box copy = holder.item;
            copy.value = 0;
            ret holder.item.value;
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
            if (order != 12) { ret 0; }
            ret result;
        }
    """, 42),
])
def test_class_value_and_nested_pointer_programs_execute_on_cpu_rtl(body, expected):
    assert _r0(body) == expected


def test_imported_private_member_program_executes_on_cpu_rtl(tmp_path):
    _private_modules(tmp_path)
    assembly = compile_source("""
        module app {
            import lib::api::{Api, Make};
            I16 main() {
                Api api = Make();
                api.item.value += 1;
                ret api.Read() * 100 + api.Echo(api.Get()).value;
            }
        }
    """, str(tmp_path / "app.vl"), project_root=tmp_path)
    snapshot = run_program(assembly)
    assert snapshot["registers"]["R0"]["dec"] == 4242, snapshot


def test_a_field_of_a_temporary_object_is_not_assignable(tmp_path):
    _private_modules(tmp_path)
    source = "import lib::api::{Api, Make}; I16 main() { Api api = Make(); api.Echo(api.Get()).value += 1; ret 0; }"
    error = _error(source, root=tmp_path)
    assert error.message == "cannot assign to a field of a temporary object"


@pytest.mark.parametrize("body", [
    """
        class Box {
            I16 value;
            OnAlloc() { value = 42; }
            I16 Value() { ret value; }
        }
        I16 main() {
            Ptr<Box> box = Init<Ptr<Box>>();
            I16 result = box[0].Value();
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
        Ptr<Box> global = null;
        I16 order = 0;
        Ptr<Box> Receiver() { order = order * 10 + 1; ret global; }
        I16 Argument() { order = order * 10 + 2; ret 1; }
        I16 main() {
            global = Init<Ptr<Box>>();
            I16 result = Receiver()[0].Add(Argument());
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
        Ptr<Box> first = null; Ptr<Box> second = null;
        I16 order = 0;
        Ptr<Box> First() { order = order * 10 + 1; ret first; }
        Ptr<Box> Second() { order = order * 10 + 2; ret second; }
        I16 Delta() { order = order * 10 + 3; ret 1; }
        I16 main() {
            first = Init<Ptr<Box>>(); second = Init<Ptr<Box>>();
            {First(), Second()[0]}.Bump(Delta());
            I16 result = first.Value() + second.Value();
            Free(second); Free(first);
            if (order != 312) { ret 0; }
            ret result;
        }
    """,
    """
        alias BoxAlias <- Box;
        class Box {
            I16 value;
            OnAlloc() { value = 42; }
            I16 Value() { ret value; }
        }
        Ptr<BoxAlias> global = null;
        I16 main() {
            global = Init<Ptr<Box>>();
            Ptr<Ptr<Box>> reference = &global;
            Ptr<Box> same = global[0].Pointer();
            I16 first = (*reference).Value();
            I16 second = reference[0].Value();
            I16 result = same[0].Value();
            Free(global);
            if (first != 42 || second != 42) { ret 0; }
            ret result;
        }
    """,
    """
        alias BoxAlias <- Box;
        class Box { I16 value; I16 Value() { ret value; } }
        I16 indexCalls = 0;
        I16 Index() { indexCalls += 1; ret 1; }
        I16 main() {
            Box template = Init<Box>();
            Ptr<I16> layout = Cast<Ptr<I16>>(template.Pointer());
            Ptr<I16> words = Malloc(SizeOf<Box>() * 2);
            words[0] = layout[0]; words[1] = 11;
            words[2] = layout[0]; words[3] = 42;
            Ptr<BoxAlias> objects = Cast<Ptr<BoxAlias>>(words);
            I16 result = objects[Index()].Value();
            Ptr<I16> last = &words[3];
            I16 word = *last;
            Ptr<Box> same = objects[1].Pointer();
            I16 roundTrip = same.Value();
            Free(words);
            if (indexCalls != 1 || word != 42 || roundTrip != 42) { ret 0; }
            ret result;
        }
    """,
])
def test_pointer_receivers_preserve_addresses_and_evaluation_order_on_cpu_rtl(body):
    assert _r0(body) == 42
