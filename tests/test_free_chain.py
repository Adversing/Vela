"""Free dispatches OnFree through the vtable and runs the OnFree chain (3.2)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.lexer.lexer import Lexer
from src.main import compile_source
from src.parser.ast_nodes import ClassDecl
from src.parser.parser import Parser
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]

LOGGED = """
    I16 log = 0;
    class Base { OnFree { log = log + 1; } }
    class Derived : Base { OnFree { log = log + 10; } }
"""


def _r0(source: str) -> int:
    assembly = compile_source(source, "free_chain.vl", project_root=ROOT)
    snapshot = run_program(assembly, max_cycles=400_000, timeout=60)
    return snapshot["registers"]["R0"]["dec"]


def _app(body: str) -> str:
    return f"module app {{\n{body}\n}}\n"


def test_free_runs_child_then_parent_onfree():
    assert _r0(_app(LOGGED + """
    I16 main() {
        Derived x = Init<Derived>();
        Free(x);
        ret log;
    }
    """)) == 11


def test_free_uses_dynamic_onfree_from_vtable():
    assert _r0(_app(LOGGED + """
    I16 main() {
        Base x = Cast<Base>(Init<Derived>());
        Free(x);
        ret log;
    }
    """)) == 11


def test_three_level_chain_runs_most_derived_first():
    assert _r0(_app("""
    I16 log = 0;
    class A { OnFree { log = log * 10 + 1; } }
    class B : A { OnFree { log = log * 10 + 2; } }
    class C : B { OnFree { log = log * 10 + 3; } }
    I16 main() {
        C c = Init<C>();
        Free(c);
        ret log;
    }
    """)) == 321


@pytest.mark.parametrize("flag, expected", [(1, 6), (0, 101)])
def test_early_return_still_runs_parent_onfree(flag, expected):
    assert _r0(_app(f"""
    I16 log = 0;
    I16 early = {flag};
    class A {{ OnFree {{ log = log + 1; }} }}
    class B : A {{
        OnFree {{
            if (early != 0) {{
                log = log + 5;
                ret;
            }}
            log = log + 100;
        }}
    }}
    I16 main() {{
        B b = Init<B>();
        Free(b);
        ret log;
    }}
    """)) == expected


def test_empty_onfree_in_the_middle_keeps_the_chain():
    assert _r0(_app("""
    I16 log = 0;
    class A { OnFree { log = log * 10 + 1; } }
    class B : A { OnFree {} }
    class C : B { OnFree { log = log * 10 + 3; } }
    I16 main() {
        C c = Init<C>();
        Free(c);
        ret log;
    }
    """)) == 31


@pytest.mark.parametrize("on_free", ["", "OnFree {}", "OnFree { log = log + 1; }"])
def test_free_releases_memory_for_every_onfree_shape(on_free):
    assert _r0(_app(f"""
    I16 log = 0;
    class Cell {{ I16 v; {on_free} }}
    I16 main() {{
        Cell first = Init<Cell>();
        I16 before = first.Pointer();
        Free(first);
        Cell second = Init<Cell>();
        I16 after = second.Pointer();
        Free(second);
        ret before - after;
    }}
    """)) == 0


def test_free_of_null_and_static_objects_does_nothing():
    assert _r0(_app(LOGGED + """
    I16 main() {
        Derived none = null;
        Free(none);
        Free(true);
        Bool other = false;
        Free(other);
        if (true == other) { ret 99; }
        ret log;
    }
    """)) == 0


def test_free_of_raw_pointer_skips_onfree():
    assert _r0(_app(LOGGED + """
    I16 main() {
        Derived x = Init<Derived>();
        Ptr<U0> raw = Cast<Ptr<U0>>(x);
        Free(raw);
        Ptr<I16> words = Cast<Ptr<I16>>(Malloc(4));
        Free(words);
        ret log;
    }
    """)) == 0


def test_storeable_onfree_does_not_deallocate():
    path = ROOT / "stdlib/core/storeable.vl"
    tokens = Lexer(path.read_text(encoding="utf-8"), str(path)).tokenize()
    module = Parser(tokens, str(path)).parse().modules[0]
    storeable = next(node for node in module.body if isinstance(node, ClassDecl))
    assert storeable.on_free is not None and storeable.on_free.body == []
