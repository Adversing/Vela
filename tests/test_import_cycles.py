"""Imports may form any cycle, as in Rust; only cycles between declarations are errors (3.3)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from src.main import compile_source
from tests.cpu_helpers import run_program


def _project(tmp_path: Path, files: dict[str, str]) -> Path:
    for relative, text in files.items():
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return tmp_path


def _compile(root: Path, source: str) -> str:
    return compile_source(source, str(root / "app.vl"), project_root=root)


def _run(root: Path, source: str) -> int:
    return run_program(_compile(root, source), max_cycles=400_000, timeout=60)["registers"]["R0"]["dec"]


def _error(root: Path, source: str) -> SemanticError:
    with pytest.raises(SemanticError) as caught:
        _compile(root, source)
    return caught.value


def _line_of(source: str, needle: str) -> int:
    return next(index for index, line in enumerate(source.splitlines(), start=1) if needle in line)


CROSS_TYPES = {
    "pkg/a.vl": """
module a {
    import pkg::{b};
    [[visible]] class A {
        [[visible]] Ptr<b::B> other;
        [[visible]] I16 v;
        OnAlloc(I16 v0) { v = v0; }
    }
    [[visible]] Ptr<A> Make(I16 v0) { ret Init<Ptr<A>>(v0: v0); }
    [[visible]] Ptr<b::B> Partner(Ptr<A> x) { ret x.other; }
}
""",
    "pkg/b.vl": """
module b {
    import pkg::{a};
    [[visible]] class B {
        [[visible]] Ptr<a::A> other;
        [[visible]] I16 w;
        OnAlloc(I16 w0) { w = w0; }
    }
    [[visible]] Ptr<B> Make(I16 w0) { ret Init<Ptr<B>>(w0: w0); }
    [[visible]] Ptr<a::A> Partner(Ptr<B> y) { ret y.other; }
}
""",
}


def test_modules_importing_each_other_use_each_others_types(tmp_path):
    root = _project(tmp_path, CROSS_TYPES)
    assert _run(root, """
    module app {
        import pkg::{a, b};
        I16 main() {
            Ptr<a::A> x = a::Make(3);
            Ptr<b::B> y = b::Make(4);
            x.other = y;
            y.other = x;
            I16 r = a::Partner(x).w * 10 + b::Partner(y).v;
            Free(x);
            Free(y);
            ret r;
        }
    }
    """) == 43


MUTUAL = {
    "pkg/a.vl": """
module a {
    import pkg::b::{Odd};
    [[visible]] I16 Even(I16 n) { if (n == 0) { ret 1; } ret Odd(n - 1); }
}
""",
    "pkg/b.vl": """
module b {
    import pkg::a::{Even};
    [[visible]] I16 Odd(I16 n) { if (n == 0) { ret 0; } ret Even(n - 1); }
}
""",
}


@pytest.mark.parametrize("imports", [
    "import pkg::a::{Even}; import pkg::b::{Odd};",
    "import pkg::b::{Odd}; import pkg::a::{Even};",
    "import pkg::{b::{Odd}, a::{Even}};",
])
def test_mutual_recursion_between_modules_in_any_import_order(tmp_path, imports):
    root = _project(tmp_path, MUTUAL)
    assert _run(root, f"module app {{ {imports} I16 main() {{ ret Even(8) * 10 + Odd(8) + Odd(5) * 100; }} }}") == 110


@pytest.mark.parametrize("entry", ["a::Even(4)", "b::Odd(5)"])
def test_the_same_cycle_entered_from_either_module(tmp_path, entry):
    root = _project(tmp_path, MUTUAL)
    assert _run(root, f"module app {{ import pkg::{{a, b}}; I16 main() {{ ret {entry}; }} }}") == 1


def test_glob_cycle_through_a_nested_module(tmp_path):
    root = _project(tmp_path, {
        "pkg/c.vl": """
module c {
    [[visible]] module inner {
        import pkg::d::*;
        [[visible]] I16 C(I16 n) { if (n == 0) { ret 1; } ret D(n - 1) + 1; }
    }
}
""",
        "pkg/d.vl": """
module d {
    import pkg::c::inner::*;
    [[visible]] I16 D(I16 n) { if (n == 0) { ret 100; } ret C(n - 1) + 10; }
}
""",
    })
    # D(3) = C(2) + 10 = D(1) + 11 = C(0) + 21
    assert _run(root, "module app { import pkg::d::*; I16 main() { ret D(3); } }") == 22


def test_folder_glob_cycle(tmp_path):
    root = _project(tmp_path, {
        "pkg/e.vl": "module e { import pkg::*; [[visible]] I16 E() { ret f::F() + 1; } }",
        "pkg/f.vl": "module f { import pkg::*; [[visible]] I16 F() { ret 5; } [[visible]] I16 G() { ret e::E() * 2; } }",
    })
    assert _run(root, "module app { import pkg::*; I16 main() { ret f::G(); } }") == 12


def test_cycle_between_modules_of_the_entry_file():
    source = """
    module x { import y::{Y}; [[visible]] I16 X(I16 n) { if (n == 0) { ret 2; } ret Y(n - 1); } }
    module y { import x::{X}; [[visible]] I16 Y(I16 n) { ret X(n) * 3; } }
    module app { import x::{X}; I16 main() { ret X(2); } }
    """
    assembly = compile_source(source, "entry.vl")
    assert run_program(assembly, max_cycles=400_000, timeout=60)["registers"]["R0"]["dec"] == 18


INHERITANCE = {
    "pkg/a.vl": """
module a {
    import pkg::{b};
    [[visible]] class A : b::B {
        [[visible]] I16 Value() { ret 7; }
    }
}
""",
    "pkg/b.vl": """
module b {
    import pkg::{a};
    [[visible]] class B {
        [[visible]] I16 Value() { ret 1; }
    }
    [[visible]] I16 Read(Ref<a::A> x) { Ref<B> up = x; ret up.Value(); }
    [[visible]] I16 Twice(Ref<B> y) { ret y.Value() * 2; }
}
""",
}


def test_inheritance_across_a_module_cycle_without_a_class_cycle(tmp_path):
    root = _project(tmp_path, INHERITANCE)
    assert _run(root, """
    module app {
        import pkg::{a, b};
        I16 main() {
            a::A x = Init<a::A>();
            ret b::Read(x.Reference()) * 10 + b::Twice(x.Reference());
        }
    }
    """) == 84


INHERITANCE_CYCLE = {
    "pkg/a.vl": """
module a {
    import pkg::{b};
    [[visible]] class A : b::B { }
}
""",
    "pkg/b.vl": """
module b {
    import pkg::{a};
    [[visible]] class B : a::A { }
}
""",
}


@pytest.mark.parametrize("imports", ["import pkg::{a, b};", "import pkg::{b, a};", "import pkg::{b};"])
def test_inheritance_cycle_across_two_files_names_both_classes(tmp_path, imports):
    root = _project(tmp_path, INHERITANCE_CYCLE)
    error = _error(root, f"module app {{ {imports} I16 main() {{ ret 0; }} }}")
    assert error.message == "inheritance cycle detected involving 'A' and 'B'"
    assert Path(error.location.file).name == "a.vl"
    assert error.location.line == _line_of(INHERITANCE_CYCLE["pkg/a.vl"], "class A")


ALIAS_CYCLE = {
    "pkg/a.vl": "module a {\n    import pkg::{b};\n    [[visible]] alias X <- b::Y;\n}\n",
    "pkg/b.vl": "module b {\n    import pkg::{a};\n    [[visible]] alias Y <- a::X;\n}\n",
}


@pytest.mark.parametrize("use", ["a::X", "b::Y"])
def test_alias_cycle_across_two_files_is_an_alias_cycle(tmp_path, use):
    root = _project(tmp_path, ALIAS_CYCLE)
    error = _error(root, f"module app {{ import pkg::{{a, b}}; I16 main() {{ {use} v = 1; ret v; }} }}")
    assert error.message == "cyclic alias involving 'X' and 'Y'"
    assert Path(error.location.file).name == "a.vl"
    assert error.location.line == 3


def test_type_parent_cycle_across_two_files(tmp_path):
    root = _project(tmp_path, {
        "pkg/a.vl": "module a {\n    import pkg::{b};\n    [[visible]] type S : b::T { }\n}\n",
        "pkg/b.vl": "module b {\n    import pkg::{a};\n    [[visible]] type T : a::S { }\n}\n",
    })
    error = _error(root, "module app { import pkg::{b}; I16 main() { ret 0; } }")
    assert error.message == "inheritance cycle detected involving type 'S' and type 'T'"
    assert Path(error.location.file).name == "a.vl"
    assert error.location.line == 3
