"""Visibility (`[[visible]]`) and the tag table (3.6)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from src.main import compile_source
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]

LIB = """
module lib {
    {hidden_tag}I16 hidden = 4;
    {class_tag}class P {
        {field_tag}I16 secret;
        OnAlloc() { secret = 7; }
        {method_tag}I16 Internal() { ret 3; }
    }
}
"""

APP = """
module app {
    import pkg::{lib};
    I16 main() {
        lib::P p = Init<lib::P>();
        BODY
    }
}
"""


def _lib(root: Path, source: str, name: str = "lib") -> None:
    package = root / "pkg"
    package.mkdir(exist_ok=True)
    (package / f"{name}.vl").write_text(source, encoding="utf-8")


def _compile(root: Path, source: str) -> str:
    return compile_source(source, str(root / "app.vl"), project_root=root)


def _run(root: Path, source: str) -> int:
    return run_program(_compile(root, source), max_cycles=400_000, timeout=60)["registers"]["R0"]["dec"]


def _error(root: Path, source: str) -> SemanticError:
    with pytest.raises(SemanticError) as caught:
        _compile(root, source)
    return caught.value


def _p_lib(root: Path, *, hidden="", cls="", field="", method="") -> None:
    _lib(root, LIB.replace("{hidden_tag}", hidden).replace("{class_tag}", cls)
         .replace("{field_tag}", field).replace("{method_tag}", method))


# ------------------------------------------------------------ rule 1 and 8

def test_untagged_class_is_private_to_its_module(tmp_path):
    _p_lib(tmp_path)
    error = _error(tmp_path, APP.replace("BODY", "ret 0;"))
    assert "'lib::P' is private to module 'pkg::lib'" in error.message
    assert error.diagnostic.hint == "mark it [[visible]] in module pkg::lib"


@pytest.mark.parametrize("body, subject", [
    ("p.secret = 9; ret 0;", "field 'secret' of class P is private to module 'pkg::lib'"),
    ("ret p.Internal();", "method 'Internal' of class P is private to module 'pkg::lib'"),
    ("ret lib::hidden;", "'lib::hidden' is private to module 'pkg::lib'"),
])
def test_each_private_member_of_a_visible_class_is_its_own_error(tmp_path, body, subject):
    _p_lib(tmp_path, cls="[[visible]] ")
    assert subject in _error(tmp_path, APP.replace("BODY", body)).message


def test_marking_every_member_visible_compiles_and_runs(tmp_path):
    _p_lib(tmp_path, hidden="[[visible]] ", cls="[[visible]] ", field="[[visible]] ", method="[[visible]] ")
    body = "p.secret = 9; ret p.secret + p.Internal() + lib::hidden;"
    assert _run(tmp_path, APP.replace("BODY", body)) == 16


def test_private_element_cannot_be_imported_and_the_error_is_on_the_import_line(tmp_path):
    _p_lib(tmp_path, cls="[[visible]] ")
    error = _error(tmp_path, "module app {\n    import pkg::lib::{P, hidden};\n    I16 main() { ret 0; }\n}\n")
    assert "'pkg::lib::hidden' is private to module 'pkg::lib'" in error.message
    assert error.location.line == 2


def test_glob_import_brings_only_visible_elements(tmp_path):
    _p_lib(tmp_path, cls="[[visible]] ", method="[[visible]] ")
    source = "module app { import pkg::lib::*; I16 main() { P p = Init<P>(); ret p.Internal(); } }"
    assert _run(tmp_path, source) == 3
    error = _error(tmp_path, "module app { import pkg::lib::*; I16 main() { ret hidden; } }")
    assert "undefined identifier 'hidden'" in error.message


def test_child_module_sees_the_private_declarations_of_its_ancestors(tmp_path):
    source = """
    module app {
        I16 secret = 5;
        class Box { I16 value; }
        module inner {
            module deeper {
                [[visible]] I16 Get() { Box b = Init<Box>(); b.value = 2; ret secret + app::secret + b.value; }
            }
        }
        I16 main() { ret inner::deeper::Get(); }
    }
    """
    error = _error(tmp_path, source)
    assert "'inner::deeper' is private to module 'app::inner'" in error.message
    assert _run(tmp_path, source.replace("module deeper", "[[visible]] module deeper")) == 12


def test_parent_module_does_not_see_the_private_declarations_of_a_child(tmp_path):
    error = _error(tmp_path, """
    module app {
        module inner { I16 hidden = 1; }
        I16 main() { ret inner::hidden; }
    }
    """)
    assert "'inner::hidden' is private to module 'app::inner'" in error.message


def test_nested_module_of_an_imported_file_is_private_unless_visible(tmp_path):
    _lib(tmp_path, "module lib { module inner { [[visible]] I16 F() { ret 8; } } }")
    source = "module app { I16 main() { ret pkg::lib::inner::F(); } }"
    assert "'pkg::lib::inner' is private to module 'pkg::lib'" in _error(tmp_path, source).message
    _lib(tmp_path, "module lib { [[visible]] module inner { [[visible]] I16 F() { ret 8; } } }")
    assert _run(tmp_path, source) == 8


def test_a_module_reads_private_fields_of_any_of_its_classes(tmp_path):
    assert _run(tmp_path, """
    module app {
        class A { I16 x; OnAlloc() { x = 6; } }
        class B { I16 Read(A a) { ret a.x; } }
        I16 main() { ret Init<B>().Read(Init<A>()); }
    }
    """) == 6


# ----------------------------------------------------------------- rule 3

ACCESSORS = """
module lib {
    [[visible]] class Holder {
        TAGS I16 x;
        OnAlloc() { x = 4; }
    }
}
"""


def _holder(root: Path, tags: str) -> None:
    _lib(root, ACCESSORS.replace("TAGS", tags))


def _holder_app(body: str) -> str:
    return f"module app {{ import pkg::lib::{{Holder}}; I16 main() {{ Holder h = Init<Holder>(); {body} }} }}"


def test_get_alone_makes_a_private_getter_and_a_private_field(tmp_path):
    _holder(tmp_path, "[[get]]")
    assert "method 'GetX' of class Holder is private" in _error(tmp_path, _holder_app("ret h.GetX();")).message
    assert "field 'x' of class Holder is private" in _error(tmp_path, _holder_app("ret h.x;")).message


def test_visible_get_publishes_the_getter_but_not_the_field(tmp_path):
    _holder(tmp_path, "[[visible, get]]")
    assert _run(tmp_path, _holder_app("ret h.GetX();")) == 4
    assert "field 'x' of class Holder is private" in _error(tmp_path, _holder_app("ret h.x;")).message


def test_visible_set_publishes_the_setter_but_not_the_field(tmp_path):
    _holder(tmp_path, "[[visible, set]]")
    assert _compile(tmp_path, _holder_app("h.SetX(3); ret 0;"))
    assert "field 'x' of class Holder is private" in _error(tmp_path, _holder_app("h.x = 3; ret 0;")).message


def test_visible_get_set_publishes_both_accessors_only(tmp_path):
    _holder(tmp_path, "[[visible, get, set]]")
    assert _run(tmp_path, _holder_app("h.SetX(9); ret h.GetX();")) == 9
    assert "field 'x' of class Holder is private" in _error(tmp_path, _holder_app("ret h.x;")).message


def test_visible_alone_makes_the_field_public(tmp_path):
    _holder(tmp_path, "[[visible]]")
    assert _run(tmp_path, _holder_app("h.x = h.x + 1; ret h.x;")) == 5
    assert "has no method 'GetX'" in _error(tmp_path, _holder_app("ret h.GetX();")).message


def test_stdlib_value_getters_are_public_and_the_fields_private(tmp_path):
    imports = "import stdlib::types::int::{Int};"
    assert _run(tmp_path, f"module app {{ {imports} I16 main() {{ Int n = 5; ret n.GetValue(); }} }}") == 5
    error = _error(tmp_path, f"module app {{ {imports} I16 main() {{ Int n = 5; ret n.value; }} }}")
    assert "field 'value' of class Int is private to module 'stdlib::types::int'" in error.message


# ----------------------------------------------------------------- rule 4

BASE = """
module lib {
    [[visible]] class Base {
        I16 secret;
        [[visible]] I16 shared;
        OnAlloc() { secret = 1; shared = 2; }
        I16 Internal() { ret 3; }
        [[visible]] I16 Public() { ret Internal() + secret; }
    }
}
"""

BASE_FIX = BASE.replace("ret Internal() + secret;", "ret self.Internal() + secret;")


def test_subclass_in_another_module_does_not_see_private_parent_fields(tmp_path):
    _lib(tmp_path, BASE_FIX)
    bare = "module app { import pkg::lib::{Base}; class Sub : Base { I16 Read() { ret secret; } } I16 main() { ret 0; } }"
    assert "field 'secret' of class Base is private to module 'pkg::lib'" in _error(tmp_path, bare).message
    dotted = bare.replace("ret secret;", "ret self.secret;")
    assert "field 'secret' of class Base is private to module 'pkg::lib'" in _error(tmp_path, dotted).message
    public = bare.replace("ret secret;", "ret shared + self.Public();")
    assert _compile(tmp_path, public)


def test_subclass_in_another_module_does_not_see_private_parent_methods(tmp_path):
    _lib(tmp_path, BASE_FIX)
    source = "module app { import pkg::lib::{Base}; class Sub : Base { I16 Read() { ret self.Internal(); } } I16 main() { ret 0; } }"
    assert "method 'Internal' of class Base is private to module 'pkg::lib'" in _error(tmp_path, source).message


def test_redeclaring_an_unseen_private_parent_method_is_an_error(tmp_path):
    _lib(tmp_path, BASE_FIX)
    source = "module app { import pkg::lib::{Base}; class Sub : Base { I16 Internal() { ret 9; } } I16 main() { ret 0; } }"
    error = _error(tmp_path, source)
    assert "method 'Internal' of class 'Sub' has the name of the private method 'Internal' of class Base" in error.message


def test_subclass_in_the_same_module_overrides_a_private_method(tmp_path):
    assert _run(tmp_path, """
    module app {
        class Base { I16 Internal() { ret 3; } }
        class Sub : Base { I16 Internal() { ret 9; } }
        I16 main() { Sub s = Init<Sub>(); Ref<Base> b = s.Reference(); ret b.Internal(); }
    }
    """) == 9


# ----------------------------------------------------------------- rule 5

def test_init_of_a_class_from_another_module_requires_it_visible(tmp_path):
    _lib(tmp_path, "module lib { class Hidden {} [[visible]] class Shown {} }")
    assert _compile(tmp_path, "module app { import pkg::lib; I16 main() { lib::Shown s = Init<lib::Shown>(); ret 0; } }")
    error = _error(tmp_path, "module app { import pkg::lib; I16 main() { Ptr<U0> h = Init<lib::Hidden>(); ret 0; } }")
    assert "'lib::Hidden' is private to module 'pkg::lib'" in error.message


# ----------------------------------------------------------------- rule 6

SHAPES = """
module lib {
    [[visible]] type Shape { skeleton I16 Area(); }
    type Secret { skeleton I16 Code(); }
    [[visible]] class Sq : Shape { I16 Area() { ret 9; } }
    [[visible]] class Locked : Secret { I16 Code() { ret 1; } }
}
"""


def test_method_implementing_a_visible_skeleton_is_public(tmp_path):
    _lib(tmp_path, SHAPES)
    source = """
    module app {
        import pkg::lib::{Shape, Sq};
        I16 main() { Sq q = Init<Sq>(); Ref<Shape> s = q.Reference(); ret q.Area() + s.Area(); }
    }
    """
    assert _run(tmp_path, source) == 18


def test_method_implementing_a_private_skeleton_stays_private(tmp_path):
    _lib(tmp_path, SHAPES)
    source = "module app { import pkg::lib::{Locked}; I16 main() { Locked l = Init<Locked>(); ret l.Code(); } }"
    assert "method 'Code' of class Locked is private to module 'pkg::lib'" in _error(tmp_path, source).message


# ----------------------------------------------------------------- rule 7

def test_public_signature_may_use_private_types(tmp_path):
    _lib(tmp_path, """
    module lib {
        class Item { I16 v; }
        alias Private <- Item;
        [[visible]] Private Make() { Item i = Init<Item>(); i.v = 11; ret i; }
        [[visible]] I16 Read(Private p) { ret p.v; }
    }
    """)
    assert _run(tmp_path, "module app { import pkg::lib; I16 main() { ret lib::Read(lib::Make()); } }") == 11
    error = _error(tmp_path, "module app { import pkg::lib; I16 main() { lib::Item i = lib::Make(); ret 0; } }")
    assert "'lib::Item' is private to module 'pkg::lib'" in error.message


# -------------------------------------------------------------- tag table

def _check_tags(tmp_path, body: str) -> None:
    _compile(tmp_path, f"module app {{\n{body}\nI16 main() {{ ret 0; }}\n}}\n")


@pytest.mark.parametrize("body", [
    "class C { [[get, set, visible]] I16 x; }",
    "class C { [[static, visible]] I16 flag = 1; }",
    "[[visible]] I16 g = 1;",
    "[[visible]] I16 F() { ret 1; }",
    "class C { [[visible]] I16 M() { ret 1; } }",
    "[[visible]] class C {}",
    "[[visible]] type T { skeleton I16 M(); }",
    "[[visible]] alias A <- I16;",
    "[[visible]] module inner {}",
    "I16 F(I16 v) { I16 r = 0; ASM([[in]] R0 = v; [[out]] R0 = r;) { ADD R0, R0, V1 } ret r; }",
])
def test_each_position_accepts_its_tags(tmp_path, body):
    _check_tags(tmp_path, body)


@pytest.mark.parametrize("body, message", [
    ("class C { [[in]] I16 x; }", "tag 'in' is not allowed on field 'x'"),
    ("[[get]] I16 g = 1;", "tag 'get' is not allowed on global 'g'"),
    ("[[static]] I16 F() { ret 1; }", "tag 'static' is not allowed on function 'F'"),
    ("class C { [[get]] I16 M() { ret 1; } }", "tag 'get' is not allowed on method 'M'"),
    ("[[set]] class C {}", "tag 'set' is not allowed on class 'C'"),
    ("[[static]] type T { skeleton I16 M(); }", "tag 'static' is not allowed on type 'T'"),
    ("[[get]] alias A <- I16;", "tag 'get' is not allowed on alias 'A'"),
    ("[[static]] module inner {}", "tag 'static' is not allowed on nested module 'inner'"),
    ("class C { [[visible]] OnAlloc() {} }", "tag 'visible' is not allowed on OnAlloc of class 'C'"),
    ("class C { [[visible]] OnFree {} }", "tag 'visible' is not allowed on OnFree of class 'C'"),
    ("type T { [[visible]] skeleton I16 M(); }", "tag 'visible' is not allowed on skeleton method 'M'"),
])
def test_each_position_rejects_other_tags(tmp_path, body, message):
    with pytest.raises(SemanticError, match=message.replace("(", r"\(").replace(")", r"\)")):
        _check_tags(tmp_path, body)


def test_top_level_module_accepts_no_tags(tmp_path):
    error = _error(tmp_path, "[[visible]] module app { I16 main() { ret 0; } }")
    assert "tag 'visible' is not allowed on top-level module 'app'" in error.message


def test_unknown_tag_suggests_the_spelling(tmp_path):
    with pytest.raises(SemanticError, match="unknown tag 'gett' on field 'x'") as caught:
        _check_tags(tmp_path, "class C { [[gett]] I16 x; }")
    assert caught.value.diagnostic.hint == "did you mean 'get'?"


def test_repeated_tag_is_named(tmp_path):
    with pytest.raises(SemanticError, match="duplicate tag 'get' on field 'x'"):
        _check_tags(tmp_path, "class C { [[get, get]] I16 x; }")
