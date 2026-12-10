"""Modules are namespaces; imports are path trees; identities are full paths (3.7)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import ParseError, SemanticError, VelaError
from src.main import compile_source
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]

GEO = """
module geo {
    [[visible]] I16 count = 5;
    [[visible]] I16 Area() { ret 3; }
    [[visible]] class Point {
        [[visible]] I16 x;
        OnAlloc(I16 x0) { x = x0; }
        [[visible]] I16 Scale() { ret x * 2; }
    }
    [[visible]] class Base {
        [[visible]] I16 b;
        OnAlloc() { b = 4; }
    }
}
"""

OTHER = """
module other {
    [[visible]] I16 Area() { ret 40; }
    [[visible]] class Point {
        [[visible]] I16 y;
        OnAlloc(I16 y0) { y = y0; }
        [[visible]] I16 Scale() { ret y * 3; }
    }
}
"""

ROUND = """
module round {
    [[visible]] I16 Circle() { ret 100; }
    [[visible]] I16 Ellipse() { ret 200; }
}
"""


def _project(tmp_path: Path, extra: dict[str, str] | None = None) -> Path:
    files = {"pkg/geo.vl": GEO, "pkg/other.vl": OTHER, "pkg/shapes/round.vl": ROUND}
    files.update(extra or {})
    for relative, text in files.items():
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return tmp_path


def _compile(root: Path, source: str) -> str:
    return compile_source(source, str(root / "app.vl"), project_root=root)


def _run(root: Path, source: str) -> int:
    snapshot = run_program(_compile(root, source), max_cycles=400_000, timeout=60)
    return snapshot["registers"]["R0"]["dec"]


def _error(root: Path, source: str, kind: type[VelaError] = SemanticError) -> VelaError:
    with pytest.raises(kind) as caught:
        _compile(root, source)
    return caught.value


def _line(error: VelaError) -> int:
    assert error.location is not None
    return error.location.line


def _line_of(source: str, needle: str) -> int:
    return next(index for index, line in enumerate(source.splitlines(), start=1) if needle in line)


# --- import forms ----------------------------------------------------------------

def test_import_of_module_brings_only_the_module_name(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::{geo};
        I16 main() { ret geo::Area() + geo::count; }
    }
    """) == 8
    error = _error(root, """
    module app {
        import pkg::{geo};
        I16 main() { ret Area(); }
    }
    """)
    assert "undefined function 'Area'" in error.message


def test_import_of_elements(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::geo::{Area, count, Point};
        I16 main() { Point p = Init<Point>(x0: 2); ret Area() * 100 + count * 10 + p.x; }
    }
    """) == 352


@pytest.mark.parametrize("spelling", ["pkg::geo::*", "pkg::geo::{*}"])
def test_glob_import_of_module_elements(tmp_path, spelling):
    root = _project(tmp_path)
    assert _run(root, f"""
    module app {{
        import {spelling};
        I16 main() {{ ret Area() + count; }}
    }}
    """) == 8


@pytest.mark.parametrize("spelling", ["pkg::*", "pkg::{*}"])
def test_glob_import_of_folder_brings_its_modules(tmp_path, spelling):
    root = _project(tmp_path)
    assert _run(root, f"""
    module app {{
        import {spelling};
        I16 main() {{ ret geo::Area() + other::Area(); }}
    }}
    """) == 43


def test_nested_import_tree_with_trailing_comma(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::{
            geo::{Area, Point},
            other,
            shapes::round::{Circle, Ellipse},
        };
        I16 main() {
            Point p = Init<Point>(x0: 1);
            ret Area() + other::Area() + Circle() + Ellipse() + p.x;
        }
    }
    """) == 344


def test_path_from_a_root_works_without_import():
    source = """
    module app {
        I16 main() { ret stdlib::math::Abs(-5); }
    }
    """
    snapshot = run_program(compile_source(source, str(ROOT / "app.vl"), project_root=ROOT))
    assert snapshot["registers"]["R0"]["dec"] == 5


# --- qualified paths in every name position ---------------------------------------

def test_qualified_paths_in_every_position(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::{geo};
        alias P <- geo::Point;
        class Child : geo::Base { I16 c; }
        I16 Read(Ptr<geo::Point> q) { ret q.x; }
        I16 main() {
            geo::Point p = Init<geo::Point>(x0: 6);
            P same = p;
            Ptr<U0> raw = Cast<Ptr<U0>>(p.Pointer());
            Ptr<geo::Point> back = Cast<Ptr<geo::Point>>(raw);
            Child child = Init<Child>();
            I16 size = SizeOf<geo::Point>();
            ret Read(back) * 1000 + same.Scale() * 10 + child.b + size + geo::count;
        }
    }
    """) == 6133


def test_module_member_access_with_dot_suggests_path(tmp_path):
    root = _project(tmp_path)
    source = """
    module app {
        import pkg::{geo};
        I16 main() { ret geo.Area(); }
    }
    """
    error = _error(root, source)
    assert "'geo' is a module" in error.message
    assert "geo::Area()" in (error.diagnostic.hint or "")
    assert _line(error) == _line_of(source, "geo.Area()")


@pytest.mark.parametrize("expression, message", [
    ("Point::x", "'x' is an instance field of Point; use an object, as in p.x"),
    ("Point::Scale()", "'Scale' is an instance method of Point; use an object, as in p.Scale()"),
])
def test_classes_are_not_namespaces(tmp_path, expression, message):
    root = _project(tmp_path)
    source = f"""
    module app {{
        import pkg::geo::{{Point}};
        I16 main() {{ ret {expression}; }}
    }}
    """
    error = _error(root, source)
    assert message in error.message
    assert _line(error) == _line_of(source, expression)


# --- nested modules ---------------------------------------------------------------

def test_three_level_nesting_with_lookup_and_shadowing(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::geo::{Area};
        I16 depth = 1;
        I16 Hidden() { ret 7; }
        module middle {
            I16 Hidden() { ret 20; }
            [[visible]] module inner {
                [[visible]] I16 Value() { ret Area() * 100 + depth * 10 + Hidden(); }
            }
        }
        I16 main() { ret middle::inner::Value() + Hidden(); }
    }
    """) == 337


def test_modules_in_the_same_file_see_each_other(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module a {
        [[visible]] I16 F() { ret 11; }
    }
    module app {
        import a::{F};
        I16 main() { ret F() + a::F(); }
    }
    """) == 22


def test_module_and_class_with_same_name_conflict(tmp_path):
    root = _project(tmp_path)
    source = """
    module app {
        module thing { I16 F() { ret 1; } }
        class thing { }
        I16 main() { ret 0; }
    }
    """
    error = _error(root, source)
    assert "'thing'" in error.message and "module" in error.message
    assert _line(error) == _line_of(source, "class thing")


def test_same_names_in_different_modules_are_independent(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::{geo, other};
        I16 Area() { ret 500; }
        I16 main() {
            geo::Point g = Init<geo::Point>(x0: 1);
            other::Point o = Init<other::Point>(y0: 2);
            ret Area() + geo::Area() + other::Area() + g.Scale() * 10 + o.Scale();
        }
    }
    """) == 569


# --- precedence and ambiguity (rule 6) --------------------------------------------

def test_declaration_beats_glob_import(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::geo::*;
        I16 Area() { ret 9; }
        I16 main() { ret Area(); }
    }
    """) == 9


def test_explicit_import_beats_glob_import(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::geo::*;
        import pkg::other::{Area};
        I16 main() { ret Area(); }
    }
    """) == 40


def test_two_explicit_imports_of_one_name_fail_on_the_import(tmp_path):
    root = _project(tmp_path)
    source = """
    module app {
        import pkg::geo::{Area};
        import pkg::other::{Area};
        I16 main() { ret 0; }
    }
    """
    error = _error(root, source)
    assert "'Area' is imported from two different modules: pkg::geo and pkg::other" in error.message
    assert _line(error) == _line_of(source, "pkg::other::{Area}")


def test_explicit_import_conflicting_with_declaration_fails_on_the_import(tmp_path):
    root = _project(tmp_path)
    source = """
    module app {
        import pkg::geo::{Area};
        I16 Area() { ret 1; }
        I16 main() { ret 0; }
    }
    """
    error = _error(root, source)
    assert "import of 'Area' conflicts with the function 'Area' declared in module 'app'" in error.message
    assert _line(error) == _line_of(source, "pkg::geo::{Area}")


def test_two_globs_with_one_name_fail_only_when_the_name_is_used(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::geo::*;
        import pkg::other::*;
        I16 main() { ret count; }
    }
    """) == 5
    source = """
    module app {
        import pkg::geo::*;
        import pkg::other::*;
        I16 main() { ret Area(); }
    }
    """
    error = _error(root, source)
    assert "'Area' is ambiguous" in error.message
    assert _line(error) == _line_of(source, "ret Area()")


def test_glob_ambiguity_is_not_reached_when_an_inner_level_has_the_name(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::geo::*;
        import pkg::other::*;
        module inner {
            I16 Area() { ret 77; }
            [[visible]] I16 Value() { ret Area(); }
        }
        I16 main() { ret inner::Value(); }
    }
    """) == 77


# --- imported files ----------------------------------------------------------------

def test_imported_file_must_declare_one_module(tmp_path):
    root = _project(tmp_path, {"pkg/two.vl": "module two { I16 A() { ret 1; } }\nmodule extra { }\n"})
    error = _error(root, "module app { import pkg::{two}; I16 main() { ret 0; } }", VelaError)
    assert "must declare exactly one top-level module" in error.message


def test_imported_file_module_must_match_file_name(tmp_path):
    root = _project(tmp_path, {"pkg/named.vl": "module other_name { I16 A() { ret 1; } }\n"})
    error = _error(root, "module app { import pkg::{named}; I16 main() { ret 0; } }", VelaError)
    assert "declares module 'other_name'" in error.message and "'named'" in error.message


# --- internal identities ------------------------------------------------------------

def test_mangling_lookalikes_and_space_are_distinct_entities(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        class P { I16 M() { ret 1; } }
        I16 P_M() { ret 10; }
        class A { I16 B_C() { ret 100; } }
        class A_B { I16 C() { ret 1000; } }
        I16 space = 3;
        I16 space2() { ret space; }
        I16 main() {
            P p = Init<P>();
            A a = Init<A>();
            A_B ab = Init<A_B>();
            ret p.M() + P_M() + a.B_C() + ab.C() + space2();
        }
    }
    """) == 1114


def test_function_named_space_compiles_and_runs(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        I16 space() { ret 12; }
        I16 main() { ret space(); }
    }
    """) == 12


def test_inline_asm_calls_an_imported_function(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        import pkg::other::{Area};
        I16 main() {
            I16 result = 0;
            ASM([[out]] R0 = result;) {
                BL Area
            }
            ret result;
        }
    }
    """) == 40


def test_inline_asm_cannot_call_a_function_that_is_not_imported(tmp_path):
    root = _project(tmp_path)
    source = """
    module app {
        import pkg::{other};
        I16 main() {
            I16 result = 0;
            ASM([[out]] R0 = result;) {
                BL Area
            }
            ret result;
        }
    }
    """
    error = _error(root, source)
    assert "'Area'" in error.message and "ASM" in error.message


def test_user_class_named_bool_does_not_replace_canonical_bool(tmp_path):
    root = _project(tmp_path)
    assert _run(root, """
    module app {
        class Bool { I16 v; OnAlloc() { v = 30; } }
        I16 main() {
            Bool mine = Init<Bool>();
            if (2 > 1) { ret mine.v + 1; }
            ret 0;
        }
    }
    """) == 31


STOREABLE_SHADOW = """
module app {
    class Storeable { I16 x; OnAlloc() { x = 4; } I16 Get() { ret x; } }
    class Child : Storeable { I16 y; }
    I16 main() {
        Child c = Init<Child>();
        ret c.Get() * 10 + c.GetSize();
    }
}
"""


def test_user_class_named_storeable_is_extended_under_the_real_root(tmp_path):
    # GetSize comes from the real root: Child is vtable + x + y = 6 bytes.
    assert _run(_project(tmp_path), STOREABLE_SHADOW) == 46


def test_user_class_named_storeable_in_a_nested_module(tmp_path):
    assert _run(_project(tmp_path), """
    module app {
        module inner {
            [[visible]] class Storeable { [[visible]] I16 x; OnAlloc() { x = 7; } }
            [[visible]] class Leaf : Storeable { }
        }
        I16 main() {
            inner::Leaf leaf = Init<inner::Leaf>();
            ret leaf.x * 10 + leaf.GetSize();
        }
    }
    """) == 74


@pytest.mark.parametrize("declaration", [
    "type Storeable { skeleton U0 Hit(); }",
    "alias Storeable <- I16;",
    "I16 Storeable() { ret 1; }",
    "I16 Storeable = 3;",
    "module Storeable { }",
])
def test_other_user_declarations_named_storeable_compile(tmp_path, declaration):
    _compile(_project(tmp_path), f"module app {{ {declaration} I16 main() {{ ret 0; }} }}")


def test_explicitly_extending_the_real_root_by_path_is_still_an_error(tmp_path):
    source = """
    module app {
        class Storeable { I16 x; }
        class Bad : stdlib::core::storeable::Storeable { }
        I16 main() { ret 0; }
    }
    """
    error = _error(_project(tmp_path), source)
    assert "must not explicitly extend Storeable" in error.message
    assert _line(error) == _line_of(source, "class Bad")


def test_user_storeable_is_not_a_common_ancestor_for_multi_dispatch(tmp_path):
    error = _error(_project(tmp_path), """
    module app {
        class Storeable { U0 Hit() { } }
        class A { U0 Hit() { } }
        class B { U0 Hit() { } }
        I16 main() { A x = Init<A>(); B y = Init<B>(); {x, y}.Hit(); ret 0; }
    }
    """)
    assert "multi-dispatch targets A and B have no common ancestor other than Storeable" in error.message


def test_program_without_prelude_keeps_its_assembly_size():
    source = """module app {
    I16 total = 3;
    Ptr<I16> slot = null;
    I16 Add(I16 a, I16 b) { ret a + b; }
    I16 main() {
        Ptr<U0> raw = Malloc(4);
        Ptr<I16> words = Cast<Ptr<I16>>(raw);
        words[0] = Add(total, 4);
        I16 result = words[0] * 2;
        Free(raw);
        ret result;
    }
}
"""
    assembly = compile_source(source, "baseline.vl")
    # Commit e1bc1fb measured 332 lines and 4801 characters. The prelude adds nothing;
    # the optimizer since then (inlined linear ASM, constant MOV, no null test before
    # __free) shrinks it to exactly this size.
    assert len(assembly.splitlines()) == 329
    assert len(assembly) == 4752


def test_exactly_one_entry_point(tmp_path):
    root = _project(tmp_path)
    error = _error(root, """
    module a { I16 main() { ret 1; } }
    module b { I16 main() { ret 2; } }
    """)
    assert "more than one entry point 'main'" in error.message


def test_nested_module_main_is_not_an_entry_point(tmp_path):
    root = _project(tmp_path)
    error = _error(root, """
    module app { module inner { I16 main() { ret 1; } } }
    """)
    assert "entry point 'main' is not defined" in error.message


def test_nested_module_syntax_parses(tmp_path):
    root = _project(tmp_path)
    assert _run(root, "module app { module inner { [[visible]] I16 F() { ret 4; } } I16 main() { ret inner::F(); } }") == 4


def test_unknown_path_segment_is_reported(tmp_path):
    root = _project(tmp_path)
    source = "module app { import pkg::{missing}; I16 main() { ret 0; } }"
    error = _error(root, source, VelaError)
    assert "missing" in error.message


def test_import_tree_syntax_errors_are_parse_errors(tmp_path):
    root = _project(tmp_path)
    with pytest.raises(ParseError):
        _compile(root, "module app { import pkg::{geo::}; I16 main() { ret 0; } }")
